import { json, jsonError } from "./http.ts";
import { discordWebhookBase, githubApiBase } from "./hosts.ts";
import { affectedRows, type Db } from "./d1.ts";
import type { Env } from "./env.ts";
import type { Member } from "./sync.ts";
import type { RouteContext } from "./routes.ts";
import { DecryptFailedError, openForMember, sealForMember } from "./crypto.ts";
import { BudgetExhaustedError, createGithubClient, GithubRateLimitedError, newBudget } from "./github.ts";
import { readMemberToken } from "./oauth.ts";
import { agoLabel, daysBetween, n, nDate } from "./format.ts";

/**
 * Alerts (M5): the rules in docs/tech-spec.md "Alerts (M5)", the page's read models, the
 * member's opt-in settings, and the optional Discord delivery.
 *
 * Four rules govern everything here.
 *
 *  - **An alert is a row, never a promise.** Every rule writes one row into `alerts` whether
 *    or not the member has opted in to Discord, so the history on the page is complete for a
 *    member who never turns Discord on (A6). Delivery is a separate, later step that reads
 *    those rows.
 *  - **Dedup is the table's job.** `alerts.dedup_key` is UNIQUE and the insert is
 *    `INSERT OR IGNORE`, so a review read twice, a sweep run every night, and a retried chunk
 *    all produce the same single row. The key is built exactly as the spec's table says
 *    (user + pull request + the event's own id, or the head sha, or the ISO week).
 *  - **The member's own actions are not news.** A review, a comment or a close by the
 *    author, and anything from a bot, raises nothing (the spec's "Excludes" column).
 *  - **The webhook is a secret.** It is sealed with the member's id as additional data, never
 *    returned by any route, and never written into an error message, a log line or an alert's
 *    `delivery_error`. A stored webhook that fails to decrypt is treated as absent.
 */

/* --------------------------------------------------------------------------- */
/* Types, wording and the read model's vocabulary                              */
/* --------------------------------------------------------------------------- */

export type AlertType =
  | "review_received"
  | "ci_failed"
  | "pr_closed"
  | "stale"
  | "maintainer_commented"
  | "reconnect_github"
  | "claim_expiring"
  | "claim_released"
  // feature lane 2 (FEAT-2): the requester's own review request, taken and finished. Both go to
  // the member who asked and to nobody else (F2-R11). They share the "Pod review" filter.
  | "review_taken"
  | "review_done"
  // lane A / M4c: the pod owner's starvation guard (D23). It lives in this table so it reaches
  // the Alerts page and Discord like every other alert.
  | "rotation_starved"
  // FEAT-PDC (D26): the pod's Discord channel stopped working (Discord answered 401 or 404).
  | "pod_channel_broken";

/**
 * The filter's vocabulary. A member thinks in "reviews, checks, closed", not in the rule
 * names the table uses; the mapping lives here so the page never invents one.
 */
export type AlertKind = "review" | "checks" | "commented" | "closed" | "stale" | "claim" | "pod_review" | "reconnect" | "channel";

const ALERT_KINDS: { key: AlertKind; label: string; types: AlertType[] }[] = [
  { key: "review", label: "Review", types: ["review_received"] },
  { key: "checks", label: "Checks", types: ["ci_failed"] },
  { key: "commented", label: "Comment", types: ["maintainer_commented"] },
  { key: "closed", label: "Closed", types: ["pr_closed"] },
  { key: "stale", label: "Stale", types: ["stale"] },
  { key: "claim", label: "Claim", types: ["claim_expiring", "claim_released", "rotation_starved"] },
  // FEAT-2: both halves of a member's own review request, under one filter (F2-R11).
  { key: "pod_review", label: "Pod review", types: ["review_taken", "review_done"] },
  { key: "reconnect", label: "Reconnect", types: ["reconnect_github"] },
  // FEAT-PDC (D26): the owner is told when the pod's Discord channel stops working.
  { key: "channel", label: "Pod channel", types: ["pod_channel_broken"] },
];

/** The kind a stored alert type belongs to. Unknown types are shown as themselves. */
export function kindOf(type: string): AlertKind | "other" {
  for (const entry of ALERT_KINDS) {
    if ((entry.types as string[]).includes(type)) return entry.key;
  }
  return "other";
}

/** The label for a kind, for the filter and each row's chip. */
export function kindLabel(kind: AlertKind | "other"): string {
  return ALERT_KINDS.find((entry) => entry.key === kind)?.label ?? "Alert";
}

/* --------------------------------------------------------------------------- */
/* Raising an alert                                                            */
/* --------------------------------------------------------------------------- */

export interface RaiseInput {
  userId: string;
  type: AlertType;
  /** Null for the account-level alerts (reconnect, claims are not pull requests). */
  prId: string | null;
  dedupKey: string;
  message: string;
  now: string;
}

export interface RaiseResult {
  /** False when this exact alert already existed: the dedup key is the whole answer. */
  raised: boolean;
  id: string;
}

/**
 * Write one alert, once, and say whether it was new.
 *
 * `INSERT OR IGNORE` against the UNIQUE `dedup_key` is what makes every sweep idempotent; a
 * second run over the same review, week or head commit adds nothing.
 * @param {Db} db
 * @param {RaiseInput} input
 * @returns {Promise<RaiseResult>}
 */
export async function raiseAlert(db: Db, input: RaiseInput): Promise<RaiseResult> {
  const id = crypto.randomUUID();
  const result = await db
    .prepare(
      "INSERT OR IGNORE INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at, delivery_status) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 'not_requested')",
    )
    .bind(id, input.userId, input.type, input.prId, input.dedupKey, input.message, input.now)
    .run();
  const changed = affectedRows(result);
  if (changed === 0) return { raised: false, id: "" };
  return { raised: true, id };
}

/**
 * One "reconnect GitHub" alert, deduplicated on the token's creation time, so a member whose
 * token stays dead gets one alert rather than one per tick (A14). Moved here from the sync
 * route in M5 so there is one implementation of the rule and the nightly sweep can use it too.
 * @param {Env} env
 * @param {Member} member
 * @param {string} now
 * @param {string} [reason]
 * @returns {Promise<RaiseResult>}
 */
export async function raiseReconnectAlert(
  env: Env,
  member: Member,
  now: string,
  reason = "GitHub stopped accepting your token. Sign in again to keep your synced data up to date.",
): Promise<RaiseResult> {
  const token = await env.DB.prepare("SELECT created_at FROM tokens WHERE user_id = ?")
    .bind(member.id)
    .first<{ created_at: string }>();
  return raiseAlert(env.DB, {
    userId: member.id,
    type: "reconnect_github",
    prId: null,
    dedupKey: `reconnect_github:${member.id}:${token?.created_at ?? "none"}`,
    message: reason,
    now,
  });
}

/* --------------------------------------------------------------------------- */
/* The event rules: review, comment, close                                     */
/* --------------------------------------------------------------------------- */

interface PrRow {
  id: string;
  number: number;
  state: string;
  is_draft: number;
  opened_at: string;
  repo_owner: string;
  repo_name: string;
}

interface StoredEventRow {
  github_event_id: string;
  type: string;
  actor_login: string;
  actor_is_bot: number;
  actor_association: string | null;
  at: string;
  review_state: string | null;
}

/** The repository and number an alert's sentence names, as `owner/name#12`. */
function prLabel(owner: string, name: string, number: number): string {
  return `${owner}/${name}#${number}`;
}

/**
 * A maintainer is a commenter or reviewer whose `author_association` on that repo is OWNER,
 * MEMBER or COLLABORATOR (tech-spec "Operational definitions").
 * @param {string | null} association
 * @returns {boolean}
 */
function isMaintainer(association: string | null): boolean {
  return association !== null && ["OWNER", "MEMBER", "COLLABORATOR"].includes(association.toUpperCase());
}

/**
 * The three rules that fire off the timeline. Called after the detail phase has written a
 * pull request's events, and safe to call on every pass: the dedup key carries the event's own
 * id, so an event already alerted on raises nothing.
 *
 * `author` is the member's login, because every pull request in the ledger is theirs.
 * @param {Db} db
 * @param {{ id: string, login: string }} member
 * @param {string} prId
 * @param {string} now
 * @returns {Promise<number>} how many new alerts this pass raised
 */
export async function raiseEventAlerts(
  db: Db,
  member: { id: string; login: string },
  prId: string,
  now: string,
): Promise<number> {
  const pr = await db
    .prepare(
      "SELECT p.id AS id, p.number AS number, p.state AS state, p.is_draft AS is_draft, " +
        "p.opened_at AS opened_at, r.owner AS repo_owner, r.name AS repo_name " +
        "FROM pull_requests p JOIN repos r ON r.id = p.repo_id WHERE p.id = ? AND p.user_id = ?",
    )
    .bind(prId, member.id)
    .first<PrRow>();
  // Not the caller's row: nothing to raise, and nothing to learn about it either.
  if (pr === null) return 0;

  const events = (
    await db
      .prepare(
        "SELECT github_event_id, type, actor_login, actor_is_bot, actor_association, at, review_state " +
          "FROM pr_events WHERE pr_id = ? ORDER BY at ASC",
      )
      .bind(prId)
      .all<StoredEventRow>()
  ).results;

  const label = prLabel(pr.repo_owner, pr.repo_name, pr.number);
  const author = member.login.toLowerCase();
  let raised = 0;

  for (const event of events) {
    const actor = (event.actor_login ?? "").toLowerCase();
    const byAuthor = actor !== "" && actor === author;
    const byBot = Number(event.actor_is_bot) === 1;

    // review_received: a review submitted on the member's open pull request, excluding their
    // own and a bot's. "Open" is checked at raise time - a review that arrives with the same
    // read that sees the PR merged still happened, so the state is not a reason to drop it.
    if (event.type === "reviewed" && !byAuthor && !byBot) {
      const result = await raiseAlert(db, {
        userId: member.id,
        type: "review_received",
        prId,
        dedupKey: `review_received:${member.id}:${prId}:${event.github_event_id}`,
        message: `A review arrived on ${label}.`,
        now,
      });
      if (result.raised) raised += 1;
    }

    // maintainer_commented: a comment by a maintainer, excluding the author's own and bots.
    if (event.type === "commented" && !byAuthor && !byBot && isMaintainer(event.actor_association)) {
      const result = await raiseAlert(db, {
        userId: member.id,
        type: "maintainer_commented",
        prId,
        dedupKey: `maintainer_commented:${member.id}:${prId}:${event.github_event_id}`,
        message: `A maintainer commented on ${label}.`,
        now,
      });
      if (result.raised) raised += 1;
    }

    // pr_closed: closed without merging, and not by the author. A merge is not this alert,
    // and an author closing their own pull request is them tidying up, not news.
    if (event.type === "closed" && !byAuthor) {
      const result = await raiseAlert(db, {
        userId: member.id,
        type: "pr_closed",
        prId,
        dedupKey: `pr_closed:${member.id}:${prId}:${event.github_event_id}`,
        message: `${label} was closed without merging.`,
        now,
      });
      if (result.raised) raised += 1;
    }
  }

  return raised;
}

/* --------------------------------------------------------------------------- */
/* The stale sweep (nightly, database only)                                    */
/* --------------------------------------------------------------------------- */

const STALE_DAYS = 14;

/** ISO week key for an instant: the same rule the leaderboard uses, kept local and small. */
export function isoWeekKey(at: string): string {
  const date = new Date(at);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const weekday = (new Date(midnight).getUTCDay() + 6) % 7;
  const start = midnight - weekday * 86_400_000;
  const thursday = new Date(start + 3 * 86_400_000);
  const year = thursday.getUTCFullYear();
  const firstThursday = Date.UTC(year, 0, 4);
  const firstWeekday = (new Date(firstThursday).getUTCDay() + 6) % 7;
  const week1 = firstThursday - firstWeekday * 86_400_000;
  const week = Math.floor((start + 3 * 86_400_000 - week1) / (7 * 86_400_000)) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/**
 * The stale rule: an open pull request with no timeline event for 14 days, drafts excluded,
 * at most one alert per pull request per ISO week.
 *
 * "No timeline event" is measured from the newest `pr_events.at`, falling back to `opened_at`
 * when the timeline has nothing yet, which is exactly what the dashboard's own "waited"
 * figure does - two different answers to the same question would be a bug in one of them.
 * @param {Db} db
 * @param {string} now
 * @returns {Promise<number>}
 */
export async function sweepStale(db: Db, now: string): Promise<number> {
  const rows = (
    await db
      .prepare(
        "SELECT p.id AS id, p.user_id AS user_id, p.number AS number, p.is_draft AS is_draft, " +
          "p.opened_at AS opened_at, r.owner AS repo_owner, r.name AS repo_name, " +
          "COALESCE((SELECT MAX(e.at) FROM pr_events e WHERE e.pr_id = p.id), p.opened_at) AS last_at " +
          "FROM pull_requests p JOIN repos r ON r.id = p.repo_id WHERE p.state = 'open' AND p.confirmed = 1",
      )
      .all<PrRow & { user_id: string; last_at: string }>()
  ).results;

  const week = isoWeekKey(now);
  let raised = 0;
  for (const row of rows) {
    if (Number(row.is_draft) === 1) continue;
    if (daysBetween(row.last_at, now) < STALE_DAYS) continue;
    const result = await raiseAlert(db, {
      userId: row.user_id,
      type: "stale",
      prId: row.id,
      dedupKey: `stale:${row.user_id}:${row.id}:${week}`,
      message:
        `${prLabel(row.repo_owner, row.repo_name, row.number)} has had no activity for ` +
        `${STALE_DAYS} days. A polite follow-up may help.`,
      now,
    });
    if (result.raised) raised += 1;
  }
  return raised;
}

/* --------------------------------------------------------------------------- */
/* The claim rules (day 12 and day 14)                                         */
/* --------------------------------------------------------------------------- */

/**
 * `claim_expiring` at day 12 and `claim_released` at day 14, for a claimed issue that has no
 * linked pull request. The dedup key is user + claim id + type, so each fires once for the
 * life of the claim.
 *
 * **On this branch there is no live source for these rows yet.** Claims arrive with M4b
 * (lane A): the claim routes, the sync that moves a claim to `pr_opened`, and the nightly
 * expiry that actually releases it are all that phase's. The rule and its tests run against
 * fixture rows in `claims` (the table has existed since M2's schema); the night a claim is
 * released for real, this rule already knows how to say so. The report records this.
 * @param {Db} db
 * @param {string} now
 * @returns {Promise<number>}
 */
export async function sweepClaims(db: Db, now: string): Promise<number> {
  const rows = (
    await db
      .prepare(
        "SELECT c.id AS id, c.user_id AS user_id, c.issue_number AS issue_number, c.claimed_at AS claimed_at, " +
          "r.owner AS repo_owner, r.name AS repo_name FROM claims c JOIN repos r ON r.id = c.repo_id " +
          "WHERE c.pr_id IS NULL AND c.state IN ('claimed', 'pr_opened')",
      )
      .all<{ id: string; user_id: string; issue_number: number; claimed_at: string; repo_owner: string; repo_name: string }>()
  ).results;

  let raised = 0;
  for (const row of rows) {
    const days = daysBetween(row.claimed_at, now);
    const label = `${row.repo_owner}/${row.repo_name}#${row.issue_number}`;
    if (days >= 14) {
      const result = await raiseAlert(db, {
        userId: row.user_id,
        type: "claim_released",
        prId: null,
        dedupKey: `claim_released:${row.user_id}:${row.id}:claim_released`,
        message: `Your claim on ${label} has reached 14 days with no pull request. It is released so someone else can pick it up.`,
        now,
      });
      if (result.raised) raised += 1;
      continue;
    }
    if (days >= 12) {
      const result = await raiseAlert(db, {
        userId: row.user_id,
        type: "claim_expiring",
        prId: null,
        dedupKey: `claim_expiring:${row.user_id}:${row.id}:claim_expiring`,
        message: `Your claim on ${label} expires in ${14 - days} days. Open a pull request that mentions it to keep it.`,
        now,
      });
      if (result.raised) raised += 1;
    }
  }
  return raised;
}

/* --------------------------------------------------------------------------- */
/* CI status: one check-runs call per open pull request per day (M5)           */
/* --------------------------------------------------------------------------- */

export interface CheckSweepResult {
  /** Pull requests the call was made for. */
  checked: number;
  /** GitHub calls spent. */
  calls: number;
  /** Pull requests left for the next run because the budget ran out. */
  deferred: number;
  /** Members whose token GitHub refused (their sync has stopped; A14). */
  rejected_members: number;
  /** Alerts raised. */
  alerts: number;
}

/** What GitHub's check-runs answer means for the whose-move rule. */
export function ciStateFrom(runs: { status?: unknown; conclusion?: unknown }[]): "passing" | "failing" | "unknown" {
  if (runs.length === 0) return "unknown";
  let pending = false;
  let failing = false;
  for (const run of runs) {
    const status = typeof run.status === "string" ? run.status : "";
    const conclusion = typeof run.conclusion === "string" ? run.conclusion : "";
    if (status !== "completed") {
      pending = true;
      continue;
    }
    if (["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(conclusion)) failing = true;
  }
  // A failing check blocks the pull request whatever else is running; a run still in progress
  // means the answer is not known yet, and 'unknown' is an honest state (the reason cannot fire).
  if (failing) return "failing";
  if (pending) return "unknown";
  return "passing";
}

/**
 * GitHub calls one run of the check-runs sweep may spend. The sweep runs on every 10-minute
 * tick (and once on the nightly run), so the day's capacity is 144 x this figure: 432 pull
 * requests a day at 3, which covers the audit's 200-pull-request case twice over. The figure is
 * small on purpose: a tick's own sync chunk may spend up to 10 calls and 40 queries of the
 * free tier's 50 per invocation (docs/decisions.md D9), and the sweep must fit in what is left.
 */
export const CHECK_CALLS_PER_RUN = 3;

/**
 * Ask GitHub for the check runs on each open pull request's head commit, at most once a day
 * per pull request and at most `callBudget` calls per run.
 *
 * The order is the cursor: the pull request checked longest ago (or never) goes first, and a
 * pull request is not due again until a day after its last check, so successive runs walk the
 * whole set and then idle until the first one falls due again. A pull request whose call fails
 * for its own reasons (the commit is gone, a 5xx) is stamped too, so it is tried again
 * tomorrow rather than at the head of every run's queue.
 *
 * The head commit is the newest `committed` event on the pull request's timeline - the
 * timeline already keys commits on their own sha, so there is no second copy of that fact.
 * A pull request with no commit event yet is skipped rather than guessed at.
 * @param {Env} env
 * @param {string} now
 * @param {number} [callBudget]
 * @returns {Promise<CheckSweepResult>}
 */
export async function sweepCheckRuns(env: Env, now: string, callBudget = CHECK_CALLS_PER_RUN): Promise<CheckSweepResult> {
  const result: CheckSweepResult = { checked: 0, calls: 0, deferred: 0, rejected_members: 0, alerts: 0 };
  const base = githubApiBase(env);
  const dayAgo = new Date(Date.parse(now) - 86_400_000).toISOString();

  const candidates = (
    await env.DB.prepare(
      "SELECT * FROM (SELECT p.id AS id, p.user_id AS user_id, p.number AS number, p.ci_checked_at AS ci_checked_at, " +
        "(SELECT e.github_event_id FROM pr_events e WHERE e.pr_id = p.id AND e.type = 'committed' " +
        " ORDER BY e.at DESC LIMIT 1) AS head_sha, " +
        "r.owner AS repo_owner, r.name AS repo_name, u.login AS login " +
        "FROM pull_requests p JOIN repos r ON r.id = p.repo_id JOIN users u ON u.id = p.user_id " +
        "WHERE p.state = 'open' AND p.confirmed = 1 " +
        // A member whose token is not valid has nothing to check with: their pull requests are
        // left out of the queue rather than sitting at the front of it every run.
        "AND EXISTS (SELECT 1 FROM tokens t WHERE t.user_id = p.user_id AND t.status = 'valid') " +
        // `<=` on purpose: a run fires 24 hours after the last one, and that is the day the
        // spec allows another call. `<` would starve every pull request by a second.
        "AND (p.ci_checked_at IS NULL OR p.ci_checked_at <= ?)) " +
        "WHERE head_sha IS NOT NULL " +
        "ORDER BY COALESCE(ci_checked_at, '') ASC, id ASC",
    )
      .bind(dayAgo)
      .all<{
        id: string;
        user_id: string;
        number: number;
        head_sha: string | null;
        repo_owner: string;
        repo_name: string;
        login: string;
      }>()
  ).results;

  const clients = new Map<string, ReturnType<typeof createGithubClient>>();
  const rejected = new Set<string>();

  for (const row of candidates) {
    const sha = row.head_sha ?? "";
    if (sha === "") continue; // no commit on the timeline yet: nothing to check against
    if (result.calls >= callBudget) {
      result.deferred += 1;
      continue;
    }
    if (rejected.has(row.user_id)) continue;

    let client = clients.get(row.user_id);
    if (client === undefined) {
      const stored = await readMemberToken(env, env.DB, row.user_id);
      if (stored === null || stored.status !== "valid" || stored.token === "") {
        rejected.add(row.user_id);
        continue;
      }
      client = createGithubClient({ base, token: stored.token, budget: newBudget(callBudget) });
      clients.set(row.user_id, client);
    }

    try {
      // Counted before the request: a call that fails still spent one of this run's calls.
      result.calls += 1;
      const answer = await client.get(
        `/repos/${encodeURIComponent(row.repo_owner)}/${encodeURIComponent(row.repo_name)}/commits/${encodeURIComponent(sha)}/check-runs`,
      );
      const body = (answer.body ?? {}) as { check_runs?: { status?: unknown; conclusion?: unknown }[] };
      const runs = Array.isArray(body.check_runs) ? body.check_runs : [];
      const state = ciStateFrom(runs);

      await env.DB.prepare("UPDATE pull_requests SET ci_state = ?, ci_checked_at = ? WHERE id = ? AND user_id = ?")
        .bind(state, now, row.id, row.user_id)
        .run();
      result.checked += 1;

      if (state === "failing") {
        const member: Member = { id: row.user_id, githubId: "", login: row.login };
        const alert = await raiseAlert(env.DB, {
          userId: member.id,
          type: "ci_failed",
          prId: row.id,
          // user + pull request + head sha: a fix and a re-break on a new commit is news again.
          dedupKey: `ci_failed:${row.user_id}:${row.id}:${sha}`,
          message: `Checks failed on the latest commit of ${prLabel(row.repo_owner, row.repo_name, row.number)}.`,
          now,
        });
        if (alert.raised) result.alerts += 1;
      }
    } catch (error) {
      if (error instanceof BudgetExhaustedError) {
        result.deferred += 1;
        return result;
      }
      if (error instanceof GithubRateLimitedError) {
        // GitHub is rate limiting us: stop the sweep and leave the rest for the next run.
        result.deferred += 1;
        return result;
      }
      if (isUnauthorized(error)) {
        // The member's token is dead. Mark it, say so once, and leave their other pull
        // requests alone: the sync route's own path does the same (A14).
        rejected.add(row.user_id);
        result.rejected_members += 1;
        await env.DB.prepare(
          "UPDATE tokens SET status = 'invalid', last_verified_at = ? WHERE user_id = ? AND status = 'valid'",
        )
          .bind(now, row.user_id)
          .run();
        const member: Member = { id: row.user_id, githubId: "", login: row.login };
        await raiseReconnectAlert(env, member, now);
        continue;
      }
      // A 404 (the commit is gone, the repo was made private) or a 5xx is not worth an alert:
      // the row keeps its state and is tried again tomorrow, so it is stamped like a check.
      result.deferred += 1;
      await env.DB.prepare("UPDATE pull_requests SET ci_checked_at = ? WHERE id = ? AND user_id = ?")
        .bind(now, row.id, row.user_id)
        .run();
    }
  }

  return result;
}

/** A 401 arriving as our own error class (the client maps it, but tests and fakes vary). */
function isUnauthorized(error: unknown): boolean {
  return error instanceof Error && (error.name === "GithubUnauthorizedError" || /github answered 401/.test(error.message));
}

/* --------------------------------------------------------------------------- */
/* Discord delivery (opt-in, encrypted webhook)                                */
/* --------------------------------------------------------------------------- */

/**
 * The prefix a webhook must start with. A var, exactly as `GITHUB_API_BASE` is, so the local
 * runs can prove a real socket delivery against a stand-in Discord; a deployed instance has
 * the default and therefore only ever accepts Discord's own address (A12).
 */
export function webhookPrefix(env: Env): string {
  // One helper for the variable (src/hosts.ts), so a deployed instance only ever accepts
  // Discord's own address whatever the environment says.
  return `${discordWebhookBase(env)}/`;
}

export type WebhookCheck = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Accept only a Discord webhook address. Checked when the member saves it, so a bad value
 * never reaches the database, and the send re-checks the stored value before using it.
 * @param {Env} env
 * @param {unknown} value
 * @returns {WebhookCheck}
 */
export function checkWebhook(env: Env, value: unknown): WebhookCheck {
  if (typeof value !== "string") return { ok: false, reason: "not_a_string" };
  const url = value.trim();
  if (url === "") return { ok: false, reason: "empty" };
  if (/\s/.test(url)) return { ok: false, reason: "whitespace" };
  const prefix = webhookPrefix(env);
  if (!url.toLowerCase().startsWith(prefix.toLowerCase())) return { ok: false, reason: "not_a_discord_webhook" };
  // The part after the prefix must be an id and a token, and nothing that could walk up a
  // path or point somewhere else.
  const rest = url.slice(prefix.length);
  if (!/^[0-9]+\/[A-Za-z0-9_.-]+(\?.*)?$/.test(rest)) return { ok: false, reason: "not_a_discord_webhook" };
  return { ok: true, url };
}

export interface DeliveryOutcome {
  status: "sent" | "failed" | "not_requested";
  error: string | null;
}

/**
 * Send one alert to one webhook. `redirect: "manual"` is the A12 rule: the platform never
 * follows a redirect on the member's behalf, because the destination is not ours to trust
 * with the webhook token in the path.
 * @param {string} webhookUrl
 * @param {string} message
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<DeliveryOutcome>}
 */
async function sendToWebhook(
  webhookUrl: string,
  message: string,
  fetchImpl?: typeof fetch,
): Promise<DeliveryOutcome> {
  const sender = fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await sender(webhookUrl, {
      method: "POST",
      // No mentions are ever parsed: an alert is a notification, not a way to page a channel.
      body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }),
      headers: { "content-type": "application/json" },
      redirect: "manual",
    });
  } catch {
    // A network failure. The reason is fixed text: the error object could carry the URL.
    return { status: "failed", error: "network_error" };
  }

  if (response.status >= 300 && response.status < 400) {
    return { status: "failed", error: "redirect_refused" };
  }
  if (!response.ok) return { status: "failed", error: `discord_${response.status}` };
  return { status: "sent", error: null };
}

export interface DeliverySweepResult {
  /** Alerts looked at (opted-in members with undelivered rows). */
  candidates: number;
  sent: number;
  failed: number;
  /** Members whose webhook is missing or will not decrypt: treated as "not requested". */
  unusable: number;
}

/**
 * Deliver the undelivered alerts of one member, or of everyone when `userId` is null.
 *
 * Only a member who has opted in AND has a webhook that decrypts gets a call; everyone else's
 * rows stay `not_requested`, which is what the history shows (A6). A failure is recorded on
 * the row and never retried by itself, so a dead webhook cannot become a request loop.
 * @param {Env} env
 * @param {string | null} userId
 * @param {string} now
 * @param {{ limit?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<DeliverySweepResult>}
 */
export async function deliverPending(
  env: Env,
  userId: string | null,
  now: string,
  options: { limit?: number; fetchImpl?: typeof fetch } = {},
): Promise<DeliverySweepResult> {
  const result: DeliverySweepResult = { candidates: 0, sent: 0, failed: 0, unusable: 0 };
  const limit = options.limit ?? 20;

  const rows = (
    await env.DB.prepare(
      "SELECT a.id AS id, a.user_id AS user_id, a.message AS message, " +
        "p.discord_opt_in AS opt_in, p.webhook_ciphertext AS ciphertext, p.webhook_iv AS iv, p.key_id AS key_id " +
        "FROM alerts a JOIN alert_prefs p ON p.user_id = a.user_id " +
        "WHERE a.delivery_status = 'not_requested' AND p.discord_opt_in = 1 " +
        (userId === null ? "" : "AND a.user_id = ? ") +
        "ORDER BY a.created_at ASC LIMIT ?",
    )
      .bind(...(userId === null ? [limit] : [userId, limit]))
      .all<{
        id: string;
        user_id: string;
        message: string;
        opt_in: number;
        ciphertext: unknown;
        iv: unknown;
        key_id: unknown;
      }>()
  ).results;

  for (const row of rows) {
    result.candidates += 1;
    let url: string;
    try {
      url = await openForMember(env, row.user_id, {
        ciphertext: row.ciphertext,
        iv: row.iv,
        key_id: row.key_id,
      });
    } catch (error) {
      if (error instanceof DecryptFailedError) {
        result.unusable += 1;
        continue;
      }
      throw error;
    }

    // Re-checked at send time: a stored value that is not a Discord webhook is not used, even
    // if it got into the table before the rule existed.
    const checked = checkWebhook(env, url);
    if (!checked.ok) {
      result.unusable += 1;
      continue;
    }

    const outcome = await sendToWebhook(checked.url, row.message, options.fetchImpl);
    await env.DB.prepare(
      "UPDATE alerts SET delivery_status = ?, delivery_error = ?, delivered_discord_at = ? WHERE id = ? AND user_id = ?",
    )
      .bind(outcome.status === "sent" ? "sent" : "failed", outcome.error, outcome.status === "sent" ? now : null, row.id, row.user_id)
      .run();
    if (outcome.status === "sent") result.sent += 1;
    else result.failed += 1;
  }

  return result;
}

/* --------------------------------------------------------------------------- */
/* The nightly entry point                                                     */
/* --------------------------------------------------------------------------- */

export interface AlertSweepResult {
  stale: number;
  claims: number;
  checks: CheckSweepResult;
  delivery: DeliverySweepResult;
  error: string | null;
}

/**
 * Everything M5 does on the nightly run: the stale sweep, the claim rules, one day's worth of
 * check-runs calls, then delivery of anything raised.
 * Never throws: a nightly job that throws is a job nobody finds out about.
 * @param {Env} env
 * @param {string} now
 * @returns {Promise<AlertSweepResult>}
 */
export async function runAlertSweep(env: Env, now: string): Promise<AlertSweepResult> {
  const result: AlertSweepResult = {
    stale: 0,
    claims: 0,
    checks: { checked: 0, calls: 0, deferred: 0, rejected_members: 0, alerts: 0 },
    delivery: { candidates: 0, sent: 0, failed: 0, unusable: 0 },
    error: null,
  };

  try {
    result.stale = await sweepStale(env.DB, now);
  } catch (error) {
    result.error = describe(error);
  }
  try {
    result.claims = await sweepClaims(env.DB, now);
  } catch (error) {
    result.error = describe(error);
  }
  try {
    result.checks = await sweepCheckRuns(env, now);
  } catch (error) {
    result.error = describe(error);
  }
  try {
    result.delivery = await deliverPending(env, null, now);
  } catch (error) {
    result.error = describe(error);
  }

  return result;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* --------------------------------------------------------------------------- */
/* Routes: the alert page's read models                                        */
/* --------------------------------------------------------------------------- */

interface AlertRow {
  id: string;
  type: string;
  message: string;
  created_at: string;
  seen_at: string | null;
  delivery_status: string;
  delivery_error: string | null;
  delivered_discord_at: string | null;
  pr_id: string | null;
  pr_number: number | null;
  pr_url: string | null;
  repo_owner: string | null;
  repo_name: string | null;
}

const ALERT_COLUMNS =
  "a.id AS id, a.type AS type, a.message AS message, a.created_at AS created_at, a.seen_at AS seen_at, " +
  "a.delivery_status AS delivery_status, a.delivery_error AS delivery_error, " +
  "a.delivered_discord_at AS delivered_discord_at, a.pr_id AS pr_id, p.number AS pr_number, " +
  "p.pr_url AS pr_url, r.owner AS repo_owner, r.name AS repo_name";

const ALERT_FROM =
  "FROM alerts a LEFT JOIN pull_requests p ON p.id = a.pr_id LEFT JOIN repos r ON r.id = p.repo_id";

/**
 * One row, as the page reads it. `delivery` says whether Discord was asked and what happened;
 * the failure reason is a fixed code, never the webhook or a response body.
 * @param {AlertRow} row
 * @param {string} now
 * @returns {Record<string, unknown>}
 */
function alertFor(row: AlertRow, now: string): Record<string, unknown> {
  const kind = kindOf(row.type);
  return {
    id: row.id,
    type: row.type,
    kind,
    kind_label: kindLabel(kind),
    text: row.message,
    at: row.created_at,
    when_display: agoLabel(row.created_at, now),
    seen: row.seen_at !== null,
    pr:
      row.pr_id === null
        ? null
        : {
            id: row.pr_id,
            number: row.pr_number,
            repo: row.repo_owner !== null && row.repo_name !== null ? `${row.repo_owner}/${row.repo_name}` : "",
            url: row.pr_url ?? "",
          },
    delivery: {
      status: row.delivery_status,
      error: row.delivery_error,
      at: row.delivered_discord_at,
      at_display: row.delivered_discord_at === null ? null : nDate(row.delivered_discord_at),
    },
  };
}

/** The per-kind counts the filter shows, always in the fixed order, including zeros. */
function kindCounts(rows: AlertRow[]): { key: AlertKind | "other"; label: string; count: number; count_display: string }[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const kind = kindOf(row.type);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const entries: { key: AlertKind | "other"; label: string; count: number; count_display: string }[] = ALERT_KINDS.map((entry) => ({
    key: entry.key,
    label: entry.label,
    count: counts.get(entry.key) ?? 0,
    count_display: n(counts.get(entry.key) ?? 0),
  }));
  const other = counts.get("other") ?? 0;
  if (other > 0) entries.push({ key: "other", label: "Other", count: other, count_display: n(other) });
  return entries;
}

/**
 * GET /api/v1/alerts - the unseen alerts and the counts. The page's "new" markers and the
 * filter's numbers both come from here, computed on the server so the browser cannot disagree.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function alertsGet(ctx: RouteContext): Promise<Response> {
  const unread = (
    await ctx.env.DB.prepare(
      `SELECT ${ALERT_COLUMNS} ${ALERT_FROM} WHERE a.user_id = ? AND a.seen_at IS NULL ORDER BY a.created_at DESC`,
    )
      .bind(ctx.member.id)
      .all<AlertRow>()
  ).results;

  const all = (
    await ctx.env.DB.prepare(`SELECT ${ALERT_COLUMNS} ${ALERT_FROM} WHERE a.user_id = ?`).bind(ctx.member.id).all<AlertRow>()
  ).results;

  return json(
    200,
    {
      unread: unread.map((row) => alertFor(row, ctx.now)),
      unread_total: unread.length,
      unread_display: n(unread.length),
      total: all.length,
      total_display: n(all.length),
      kinds: kindCounts(all),
      // The one sentence the page shows above the list, decided here.
      note:
        unread.length === 0
          ? "Nothing is waiting for you. Alerts appear here as your pull requests change."
          : `${n(unread.length)} ${unread.length === 1 ? "alert has" : "alerts have"} not been read yet.`,
    },
    { "cache-control": "no-store" },
  );
}

/**
 * GET /api/v1/alerts/history - every alert, newest first, optionally one kind.
 *
 * FP-5 (audit bug B5): the list is paged by a cursor - older than the last alert shown - so a
 * reader can reach every alert however many there are. The cursor is the last row's `created_at`
 * and its `id` together: two alerts can share a second, and a cursor that named only the time
 * would skip or repeat one of them. `offset` still works for an offset-based read.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function alertsHistory(ctx: RouteContext): Promise<Response> {
  const requested = (ctx.url.searchParams.get("kind") ?? "").trim();
  const limit = clampInt(ctx.url.searchParams.get("limit"), 200, 1, 500);
  const offset = clampInt(ctx.url.searchParams.get("offset"), 0, 0, 100_000);
  const cursorText = (ctx.url.searchParams.get("cursor") ?? "").trim();

  const known = ALERT_KINDS.some((entry) => entry.key === requested);
  if (requested !== "" && !known) return jsonError(400, "invalid_kind");

  /** @type {{ at: string, id: string } | null} */
  let cursor = null;
  if (cursorText !== "") {
    const separator = cursorText.indexOf("|");
    const at = separator <= 0 ? "" : cursorText.slice(0, separator);
    const id = separator <= 0 ? "" : cursorText.slice(separator + 1);
    if (at === "" || id === "" || Number.isNaN(Date.parse(at))) return jsonError(400, "invalid_cursor");
    // The cursor's time is compared as text against `created_at` (ISO 8601 with a Z), so a
    // date-only string would compare against the wrong range: only that exact shape is one.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(at)) return jsonError(400, "invalid_cursor");
    cursor = { at, id };
  }

  const types = requested === "" ? [] : (ALERT_KINDS.find((entry) => entry.key === requested)?.types ?? []);
  const kindWhere = requested === "" ? "" : ` AND a.type IN (${types.map(() => "?").join(", ")})`;
  const binds: unknown[] = requested === "" ? [] : [...types];
  // Older than the cursor when there is one; the offset is only for a read that has no cursor.
  const cursorWhere = cursor === null ? "" : " AND (a.created_at < ? OR (a.created_at = ? AND a.id < ?))";
  const cursorBinds: unknown[] = cursor === null ? [] : [cursor.at, cursor.at, cursor.id];

  // One row more than the page, so "there is more" is measured rather than inferred from a count.
  const fetched = (
    await ctx.env.DB.prepare(
      `SELECT ${ALERT_COLUMNS} ${ALERT_FROM} WHERE a.user_id = ?${kindWhere}${cursorWhere} ` +
        "ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?",
    )
      .bind(ctx.member.id, ...binds, ...cursorBinds, limit + 1, cursor === null ? offset : 0)
      .all<AlertRow>()
  ).results;
  const rows = fetched.slice(0, limit);
  const hasMore = fetched.length > limit;
  const last = rows.at(-1);

  const total = Number(
    (
      await ctx.env.DB.prepare(
        `SELECT COUNT(*) AS n FROM alerts a WHERE a.user_id = ?${requested === "" ? "" : ` AND a.type IN (${types.map(() => "?").join(", ")})`}`,
      )
        .bind(ctx.member.id, ...binds)
        .first<{ n: number }>()
    )?.n ?? 0,
  );

  const all = (
    await ctx.env.DB.prepare(`SELECT ${ALERT_COLUMNS} ${ALERT_FROM} WHERE a.user_id = ?`).bind(ctx.member.id).all<AlertRow>()
  ).results;

  return json(
    200,
    {
      kind: requested,
      // The filter's own word, so the page can restate its sentence after a "Show more" without
      // inventing one (FP-5).
      filter_label: requested === "" ? "" : kindLabel(requested as AlertKind),
      kinds: kindCounts(all),
      rows: rows.map((row) => alertFor(row, ctx.now)),
      total,
      total_display: n(total),
      shown: rows.length,
      shown_display: n(rows.length),
      has_more: hasMore,
      // Where the next page starts: older than the last alert on this page.
      next_cursor: hasMore && last !== undefined ? `${last.created_at}|${last.id}` : null,
      note:
        total === 0
          ? "No alerts of that kind yet."
          : `Showing ${n(rows.length)} of ${n(total)}${requested === "" ? "" : `, filtered to ${kindLabel(requested as AlertKind)}`}.`,
    },
    { "cache-control": "no-store" },
  );
}

/**
 * POST /api/v1/alerts/:id/seen - mark one of the caller's own alerts read. Anyone else's id
 * answers 404, never 403, so ids cannot be probed.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function alertsSeen(ctx: RouteContext): Promise<Response> {
  const id = ctx.params["id"] ?? "";
  if (id === "") return jsonError(404, "not_found");

  const result = await ctx.env.DB.prepare(
    "UPDATE alerts SET seen_at = ? WHERE id = ? AND user_id = ? AND seen_at IS NULL",
  )
    .bind(ctx.now, id, ctx.member.id)
    .run();

  // An alert already seen is still the member's own: answering 200 makes "mark all as read"
  // safe to run twice, which the page's one button does.
  const own = await ctx.env.DB.prepare("SELECT seen_at FROM alerts WHERE id = ? AND user_id = ?")
    .bind(id, ctx.member.id)
    .first<{ seen_at: string | null }>();
  if (own === null) return jsonError(404, "not_found");

  return json(200, { id, seen: true, changed: affectedRows(result) > 0 }, { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* Routes: the opt-in settings and the follow-up reminder                      */
/* --------------------------------------------------------------------------- */

/**
 * The member's alert settings, as the page reads them. The webhook itself is never returned:
 * `webhook_set` is the only fact the interface needs, because the value cannot be shown again
 * even to its owner.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function alertsSettingsGet(ctx: RouteContext): Promise<Response> {
  const prefs = await ctx.env.DB.prepare(
    "SELECT discord_opt_in, webhook_ciphertext, key_id FROM alert_prefs WHERE user_id = ?",
  )
    .bind(ctx.member.id)
    .first<{ discord_opt_in: number; webhook_ciphertext: unknown; key_id: unknown }>();

  const settings = await ctx.env.DB.prepare("SELECT followup_days FROM member_settings WHERE user_id = ?")
    .bind(ctx.member.id)
    .first<{ followup_days: number }>();

  return json(
    200,
    {
      discord_opt_in: prefs === null ? false : Number(prefs.discord_opt_in) === 1,
      // A stored value that is present but unreadable (no key configured) is still "set": the
      // member has to be able to replace it, and hiding that would be the worse lie.
      webhook_set: prefs !== null && prefs.webhook_ciphertext !== null && prefs.webhook_ciphertext !== undefined,
      webhook_note:
        "Messages name the repository and the pull request, so choose a channel with that in mind.",
      followup_days: settings?.followup_days ?? DEFAULT_FOLLOWUP_DAYS,
      followup_days_default: DEFAULT_FOLLOWUP_DAYS,
      followup_note:
        "Past this many days, a pull request waiting on a maintainer offers a drafted follow-up to copy. The platform never posts to GitHub.",
    },
    { "cache-control": "no-store" },
  );
}

export const DEFAULT_FOLLOWUP_DAYS = 14;

/**
 * PUT /api/v1/settings/alerts - the opt-in, the webhook and the follow-up threshold.
 *
 * The webhook is validated before it is stored (A12) and sealed with the member's id as
 * additional data, exactly like a GitHub token; a value that does not start with Discord's
 * own prefix is refused with 400 and nothing is written.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function alertsSettingsPut(ctx: RouteContext): Promise<Response> {
  let body: { discord_opt_in?: unknown; webhook_url?: unknown; followup_days?: unknown };
  try {
    body = (await ctx.request.json()) as typeof body;
  } catch {
    return jsonError(400, "invalid_body");
  }

  if (body.discord_opt_in !== undefined && typeof body.discord_opt_in !== "boolean") {
    return jsonError(400, "invalid_opt_in");
  }

  let followup: number | null = null;
  if (body.followup_days !== undefined) {
    const value = body.followup_days;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 90) {
      return jsonError(400, "invalid_followup_days");
    }
    followup = value;
  }

  const existing = await ctx.env.DB.prepare("SELECT discord_opt_in FROM alert_prefs WHERE user_id = ?")
    .bind(ctx.member.id)
    .first<{ discord_opt_in: number }>();
  const wants = body.discord_opt_in === undefined ? Number(existing?.discord_opt_in ?? 0) === 1 : body.discord_opt_in;

  // A new webhook is validated whenever one is supplied, even with the opt-in off: saving it
  // now and turning it on later must not be a way round the rule.
  let sealed: { ciphertext: string; iv: string; key_id: string } | null = null;
  if (body.webhook_url !== undefined && body.webhook_url !== null && body.webhook_url !== "") {
    const checked = checkWebhook(ctx.env, body.webhook_url);
    if (!checked.ok) {
      return json(
        400,
        {
          error: "webhook_not_allowed",
          detail: "Only a Discord webhook address is accepted: https://discord.com/api/webhooks/<id>/<token>.",
          reason: checked.reason,
        },
        { "cache-control": "no-store" },
      );
    }
    sealed = await sealForMember(ctx.env, ctx.member.id, checked.url);
  }

  if (wants) {
    // Opting in without a stored webhook and without a new one is a request that cannot work.
    const stored = await ctx.env.DB.prepare("SELECT webhook_ciphertext FROM alert_prefs WHERE user_id = ?")
      .bind(ctx.member.id)
      .first<{ webhook_ciphertext: unknown }>();
    const hasStored = stored !== null && stored.webhook_ciphertext !== null && stored.webhook_ciphertext !== undefined;
    if (sealed === null && !hasStored) {
      return json(
        400,
        {
          error: "webhook_required",
          detail: "Discord delivery needs a webhook address. Alerts always appear on this page either way.",
        },
        { "cache-control": "no-store" },
      );
    }
  }

  if (sealed === null) {
    await ctx.env.DB.prepare(
      "INSERT INTO alert_prefs (user_id, discord_opt_in) VALUES (?, ?) " +
        "ON CONFLICT(user_id) DO UPDATE SET discord_opt_in = excluded.discord_opt_in",
    )
      .bind(ctx.member.id, wants ? 1 : 0)
      .run();
  } else {
    await ctx.env.DB.prepare(
      "INSERT INTO alert_prefs (user_id, discord_opt_in, webhook_ciphertext, webhook_iv, key_id) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(user_id) DO UPDATE SET discord_opt_in = excluded.discord_opt_in, " +
        "webhook_ciphertext = excluded.webhook_ciphertext, webhook_iv = excluded.webhook_iv, key_id = excluded.key_id",
    )
      .bind(ctx.member.id, wants ? 1 : 0, sealed.ciphertext, sealed.iv, sealed.key_id)
      .run();
  }

  if (followup !== null) {
    await ctx.env.DB.prepare(
      "INSERT INTO member_settings (user_id, variant, mode, updated_at, followup_days) VALUES (?, 'riso', 'dark', ?, ?) " +
        "ON CONFLICT(user_id) DO UPDATE SET followup_days = excluded.followup_days",
    )
      .bind(ctx.member.id, ctx.now, followup)
      .run();
  }

  const prefs = await ctx.env.DB.prepare(
    "SELECT discord_opt_in, webhook_ciphertext FROM alert_prefs WHERE user_id = ?",
  )
    .bind(ctx.member.id)
    .first<{ discord_opt_in: number; webhook_ciphertext: unknown }>();
  const settings = await ctx.env.DB.prepare("SELECT followup_days FROM member_settings WHERE user_id = ?")
    .bind(ctx.member.id)
    .first<{ followup_days: number }>();

  return json(
    200,
    {
      discord_opt_in: prefs === null ? false : Number(prefs.discord_opt_in) === 1,
      webhook_set: prefs !== null && prefs.webhook_ciphertext !== null && prefs.webhook_ciphertext !== undefined,
      followup_days: settings?.followup_days ?? DEFAULT_FOLLOWUP_DAYS,
    },
    { "cache-control": "no-store" },
  );
}

/** A query parameter as an integer inside a range, with a default when absent or nonsense. */
function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * The member's follow-up threshold, for the pull-request read models (D22). One place reads
 * the column, so the list and the drawer cannot disagree about when a draft is offered.
 * @param {Db} db
 * @param {string} userId
 * @returns {Promise<number>}
 */
export async function followUpDays(db: Db, userId: string): Promise<number> {
  const row = await db.prepare("SELECT followup_days FROM member_settings WHERE user_id = ?")
    .bind(userId)
    .first<{ followup_days: number }>();
  return row?.followup_days ?? DEFAULT_FOLLOWUP_DAYS;
}
