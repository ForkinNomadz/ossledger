import { json, jsonError } from "./http.ts";
import type { Db, DbStatement } from "./d1.ts";
import type { Env } from "./env.ts";
import type { RouteContext } from "./routes.ts";
import { podFor } from "./spaces.ts";
import { isoWeek, normaliseTitle } from "./spaces.ts";
import { n } from "./format.ts";

/**
 * Credits (M8, D24): a points balance per pod, earned only.
 *
 * The rules, and why each one exists:
 *
 *  - **A pull request earns** when it merged into one of the pod's repositories and the member does
 *    not own that repository. Work in your own repo is your own; it is not work done for somebody.
 *  - **The points come from the task**, not from the pull request: a value the repo owner set on the
 *    issue (`open_issues.points`, 1-10) or a label the pod maps to points. A maintainer's label is
 *    not ours to change, so the owner's number wins when both exist.
 *  - **Review rounds are subtracted, to a floor of zero.** A balance is never negative, because
 *    nothing is spent between members: there is no debt in this system.
 *  - **A run of near-identical pull requests counts once** - the same fold the leaderboard applies,
 *    so the two numbers cannot disagree about whether a change is one contribution or five.
 *  - **Nothing is dropped silently.** A merge that earns nothing still gets an entry with
 *    `earned = 0` and a reason, so a member can see why a pull request they expected to count did
 *    not. That is what makes the balance recomputable from GitHub's record by somebody who does not
 *    trust us.
 */

/**
 * The label map. A pod may point a label at 1-10 points; this is the default map used when the repo
 * owner has not set a number on the task. A label that is not here is worth nothing on its own,
 * which is why the owner's `points` column exists.
 */
export const LABEL_POINTS: Record<string, number> = {
  "good first issue": 2,
  "help wanted": 3,
  "size/xs": 1,
  "size/s": 2,
  "size/m": 4,
  "size/l": 7,
  "size/xl": 10,
  bug: 3,
  "breaking change": 8,
};

/** What one merged pull request earned, and why. */
export interface CreditDecision {
  pr_id: string;
  user_id: string;
  reason: "earned" | "own_repo" | "self_merged" | "repeat" | "no_points" | "merger_unknown";
  points: number;
  rounds: number;
  earned: number;
  week: string;
  merge_commit: string | null;
}

/**
 * The first issue number a description refers to, as `#12`, or null.
 *
 * A `#` that is not followed by digits is not a reference (a markdown heading, a colour code), and
 * the digits are read whole: `#120` is issue 120, never issue 1 with a `20` after it.
 * @param {string | null} body
 * @returns {number | null}
 */
export function referencedIssue(body: string | null): number | null {
  if (body === null) return null;
  const match = /#([0-9]+)/.exec(body);
  if (match === null) return null;
  const number = Number.parseInt(match[1] ?? "", 10);
  return Number.isInteger(number) && number > 0 ? number : null;
}

/**
 * The points a task is worth: the owner's number if there is one, else the label map, else nothing.
 * @param {{ points: number | null, labels: string[] }} task
 * @returns {number}
 */
export function taskPoints(task: { points: number | null; labels: string[] }): number {
  if (task.points !== null && Number.isFinite(task.points)) return Math.max(0, Math.min(10, Math.trunc(task.points)));
  let best = 0;
  for (const label of task.labels) {
    const value = LABEL_POINTS[label.toLowerCase()];
    if (value !== undefined && value > best) best = value;
  }
  return best;
}

/* --------------------------------------------------------------------------- */
/* Review credits (FEAT-2, F2-R10)                                              */
/* --------------------------------------------------------------------------- */

/**
 * What a completed pod review earns its reviewer.
 *
 * A review credit is **not** a `credit_entries` row: the finished request in
 * `pod_review_requests` is the record (who asked, who reviewed, when, the outcome and the link),
 * so a balance is still the sum of listed entries and a second run cannot count it twice. The
 * number is a default the owner may change.
 */
export const REVIEW_POINTS = 3;

export type ReviewCreditReason = "review" | "review_repeat";

const REVIEW_REASON: Record<ReviewCreditReason, string> = {
  review: "Reviewed a pod member's pull request",
  review_repeat: "A second review of the same pull request: shown, not counted",
};

/** One finished review, as the credits surfaces read it. */
export interface ReviewCredit {
  user_id: string;
  login: string;
  request_id: string;
  pr_id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  outcome: string | null;
  review_url: string | null;
  done_at: string;
  week: string;
  reason: ReviewCreditReason;
  earned: number;
}

/**
 * Every finished review in a pod, with what it earned.
 *
 * Rule (F2-R10): earned once per reviewer per pull request per pod; a second review by the same
 * reviewer of the same pull request is listed and earns nothing. The request's own requester is
 * never the reviewer of it (the take route refuses that), and a row that somehow says otherwise
 * earns nothing here too.
 * @param {Db} db
 * @param {string} spaceId
 * @returns {Promise<ReviewCredit[]>}
 */
async function reviewCredits(db: Db, spaceId: string): Promise<ReviewCredit[]> {
  const rows = (
    await db
      .prepare(
        "SELECT r.id AS request_id, r.reviewer_id AS user_id, r.pr_id AS pr_id, r.done_at AS done_at, " +
          "r.outcome AS outcome, r.review_url AS review_url, u.login AS login, " +
          "p.number AS number, p.title AS title, p.pr_url AS url, (ro.owner || '/' || ro.name) AS repo " +
          "FROM pod_review_requests r JOIN users u ON u.id = r.reviewer_id " +
          "JOIN pull_requests p ON p.id = r.pr_id JOIN repos ro ON ro.id = p.repo_id " +
          "WHERE r.space_id = ? AND r.state = 'done' AND r.reviewer_id IS NOT NULL " +
          "AND r.reviewer_id <> r.requester_id " +
          "ORDER BY r.done_at ASC, r.id ASC",
      )
      .bind(spaceId)
      .all<{
        request_id: string;
        user_id: string;
        pr_id: string;
        done_at: string;
        outcome: string | null;
        review_url: string | null;
        login: string;
        number: number;
        title: string;
        url: string;
        repo: string;
      }>()
  ).results;

  const seen = new Set<string>();
  return rows.map((row) => {
    const key = `${row.user_id}\u0000${row.pr_id}`;
    const first = !seen.has(key);
    seen.add(key);
    return {
      user_id: row.user_id,
      login: row.login,
      request_id: row.request_id,
      pr_id: row.pr_id,
      repo: row.repo,
      number: Number(row.number),
      title: row.title,
      url: row.url,
      outcome: row.outcome,
      review_url: row.review_url,
      done_at: row.done_at,
      week: isoWeek(row.done_at).key,
      reason: first ? "review" : "review_repeat",
      earned: first ? REVIEW_POINTS : 0,
    };
  });
}

/**
 * The members whose balances a pod may publish: still in it, and still sharing (AUD-01).
 *
 * One place for the rule, because the member's totals, the owner's audit view and the D25
 * balances route must not disagree about who is in the answer - and a review credit is published
 * by the same rule as a merge credit.
 * @param {Db} db
 * @param {string} spaceId
 * @returns {Promise<{ user_id: string; login: string }[]>}
 */
async function sharingMembers(db: Db, spaceId: string): Promise<{ user_id: string; login: string }[]> {
  return (
    await db
      .prepare(
        "SELECT m.user_id AS user_id, u.login AS login FROM space_members m JOIN users u ON u.id = m.user_id " +
          "JOIN sharing_prefs s ON s.user_id = m.user_id AND s.space_id = m.space_id AND s.share_activity = 1 " +
          "WHERE m.space_id = ?",
      )
      .bind(spaceId)
      .all<{ user_id: string; login: string }>()
  ).results;
}

/**
 * Work out every credit decision for one pod, without writing anything.
 *
 * Pulled out of the writer so a test can assert the decisions and the audit view can recompute a
 * balance from the same code that produced it.
 * @param {Db} db
 * @param {{ spaceId: string, now: string }} input
 * @returns {Promise<CreditDecision[]>}
 */
export async function decideCredits(db: Db, input: { spaceId: string; now: string }): Promise<CreditDecision[]> {
  const rows = (
    await db
      .prepare(
        "SELECT p.id AS id, p.user_id AS user_id, p.repo_id AS repo_id, p.title AS title, " +
          "p.merged_at AS merged_at, p.merged_commit AS merge_commit, p.body_excerpt AS body_excerpt, " +
          "r.owner AS repo_owner, (r.owner || '/' || r.name) AS repo_full_name, u.login AS login, " +
          // D24 (AUD-07): who MERGED it, from the merge event's own actor - the rule is "a pull
          // request the member merged themselves never earns", and that is a fact about the
          // merge, not about who owns the repository. Empty means the timeline recorded no actor.
          "(SELECT e.actor_login FROM pr_events e WHERE e.pr_id = p.id AND e.type = 'merged' " +
          "ORDER BY e.at DESC LIMIT 1) AS merger_login, " +
          "(SELECT COUNT(*) FROM review_rounds rr WHERE rr.pr_id = p.id) AS rounds, " +
          "cl.issue_number AS claimed_issue_number, cl.id AS claim_id, ct.points AS claim_points " +
          "FROM pull_requests p " +
          "JOIN repos r ON r.id = p.repo_id " +
          "JOIN users u ON u.id = p.user_id " +
          "JOIN space_repos sr ON sr.repo_id = p.repo_id AND sr.space_id = ? " +
          "JOIN space_members m ON m.user_id = p.user_id AND m.space_id = sr.space_id " +
          // The claim that carried the work: the latest one linked to this pull request. A
          // pull request can be claimed more than once (a claim dropped, the task claimed
          // again), and only one of those claims produced the merge; joining all of them would
          // produce one decision per claim and let a stale claim's terms reprice the work.
          "LEFT JOIN claims cl ON cl.id = (SELECT c2.id FROM claims c2 WHERE c2.pr_id = p.id " +
          "AND c2.space_id = sr.space_id ORDER BY c2.claimed_at DESC, c2.id DESC LIMIT 1) " +
          // FEAT-2 (F2-T6): the terms frozen when the claim was made come before the task's
          // stored terms. A claim made before claim_terms existed has no row here and falls back
          // to the stored terms, as before.
          "LEFT JOIN claim_terms ct ON ct.claim_id = cl.id " +
          "WHERE p.state = 'merged' AND p.confirmed = 1 AND p.merged_at IS NOT NULL " +
          "ORDER BY p.merged_at ASC, p.id ASC",
      )
      .bind(input.spaceId)
      .all<{
        id: string;
        user_id: string;
        repo_id: string;
        title: string;
        merged_at: string;
        merge_commit: string | null;
        body_excerpt: string | null;
        merger_login: string | null;
        repo_owner: string;
        repo_full_name: string;
        login: string;
        rounds: number;
        claimed_issue_number: number | null;
        claim_id: string | null;
        claim_points: number | null;
      }>()
  ).results;

  // The tasks the points come from, in ONE read for the pod rather than a join per row: a claim
  // names its issue outright, and a description is scanned for its reference below.
  const tasks = new Map<string, { points: number | null; labels: string[] }>();
  const taskRows = (
    await db
      .prepare(
        "SELECT i.repo_id AS repo_id, i.number AS number, i.points AS points, i.labels AS labels " +
          "FROM open_issues i JOIN space_repos sr ON sr.repo_id = i.repo_id AND sr.space_id = ?",
      )
      .bind(input.spaceId)
      .all<{ repo_id: string; number: number; points: number | null; labels: string | null }>()
  ).results;
  for (const task of taskRows) {
    let labels: string[] = [];
    try {
      const parsed = JSON.parse(task.labels ?? "[]") as unknown;
      if (Array.isArray(parsed)) labels = parsed.filter((label): label is string => typeof label === "string");
    } catch {
      labels = [];
    }
    tasks.set(`${task.repo_id}\u0000${Number(task.number)}`, {
      points: task.points === null ? null : Number(task.points),
      labels,
    });
  }

  const seen = new Set<string>();
  const decisions: CreditDecision[] = [];

  for (const row of rows) {
    // The task behind the pull request: the issue a claim names, else the first `#N` reference in
    // the description. The reference is read as a `#` followed by DIGITS - reading the first `#`
    // and hoping the digits follow it (the old rule) turned a markdown heading into issue 0, and
    // now that the excerpt holds more than the first line that would have been common.
    const issueNumber =
      row.claimed_issue_number === null ? referencedIssue(row.body_excerpt) : Number(row.claimed_issue_number);
    const task = issueNumber === null ? undefined : tasks.get(`${row.repo_id}\u0000${issueNumber}`);
    const labels = task?.labels ?? [];

    // F2-T6: the terms frozen at claim time win. The task's stored terms are the fallback for a
    // pull request with no claim, and for a claim made before claim_terms existed.
    const frozenPoints = row.claim_points === null ? null : Number(row.claim_points);
    const points = frozenPoints !== null ? frozenPoints : taskPoints({ points: task?.points ?? null, labels });
    const rounds = Number(row.rounds);
    const week = isoWeek(row.merged_at).key;

    // A run of near-identical pull requests is one contribution - the same fold the leaderboard
    // applies, down to its key: same repository, same title once version numbers are gone
    // (`normaliseTitle`, imported from spaces.ts, not copied). But the SCOPE has to match too
    // (AUD-24): the leaderboard folds ONE member's ONE week. Folding the whole pod for all time
    // made one member's work turn another member's separate change into a "repeat", and because
    // there was no week bound, that poisoning never expired. Here the key carries the member and
    // the week, so the two numbers cannot disagree about whether a change is one contribution.
    const key = `${row.user_id}\u0000${week}\u0000${row.repo_full_name}\u0000${normaliseTitle(row.title)}`;
    const repeat = seen.has(key);
    seen.add(key);

    // D24 (AUD-07): "a pull request the member merged themselves never earns, in any repo" is
    // judged from the MERGE EVENT'S ACTOR. The old rule read a stored flag that was only ever
    // set for the member's own repository, so an author-merge into somebody else's repo earned in
    // full, in every repo. A merge whose timeline carries no actor cannot be shown to be
    // somebody else's, so it earns nothing and is recorded as `merger_unknown` with the reason
    // visible to the member - never silently dropped, and never guessed in the member's favour.
    const merger = (row.merger_login ?? "").trim().toLowerCase();
    const author = row.login.toLowerCase();
    let reason: CreditDecision["reason"] = "earned";
    if (row.repo_owner.toLowerCase() === author) reason = "own_repo";
    else if (merger === "") reason = "merger_unknown";
    else if (merger === author) reason = "self_merged";
    else if (repeat) reason = "repeat";
    else if (points === 0) reason = "no_points";

    // Rounds are subtracted, never below zero: a balance is earned only and has no debt.
    const earned = reason === "earned" ? Math.max(0, points - rounds * ROUND_PENALTY) : 0;

    decisions.push({
      pr_id: row.id,
      user_id: row.user_id,
      reason,
      // The task's points, whatever the outcome: an entry that did not earn still says what the
      // work was worth, which is what makes "why did this count for nothing" answerable.
      points,
      rounds,
      earned,
      week,
      merge_commit: row.merge_commit,
    });
  }

  return decisions;
}

/**
 * Write the decisions into the ledger. Idempotent: one entry per (pod, pull request), so the
 * nightly run and a re-run cannot double-count.
 * @param {Db} db
 * @param {{ spaceId: string, now: string }} input
 * @returns {Promise<{ written: number, earned: number }>}
 */
export async function writeCredits(
  db: Db,
  input: { spaceId: string; now: string },
): Promise<{ written: number; earned: number }> {
  const decisions = await decideCredits(db, input);
  let written = 0;
  let earned = 0;

  // ONE batch for the pod, not one statement per entry (AUD-04, which the round's own budget work
  // left with this file): a pod with 20 merged pull requests was 20 separate queries on a free-tier
  // plan whose whole per-invocation allowance is 50. A batch counts once, and D1 runs its
  // statements in order inside one transaction, so each upsert still sees the row the one before
  // it wrote - which is what the earn-only rule below depends on.
  const statements: DbStatement[] = [];

  for (const decision of decisions) {
    statements.push(
      db
      .prepare(
        "INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(space_id, pr_id) DO UPDATE SET " +
          // D24 earns and does not unearn (AUD-05). A recompute that would REDUCE an entry is
          // refused: a refresh that lost the task, a closed issue, or a task edit may not reprice
          // work that was already earned. The points, rounds, reason and week follow whichever
          // record earned more, so the entry stays internally consistent and an auditor can still
          // recompute it from the row.
          "earned = MAX(credit_entries.earned, excluded.earned), " +
          "points = CASE WHEN excluded.earned >= credit_entries.earned THEN excluded.points ELSE credit_entries.points END, " +
          "rounds = CASE WHEN excluded.earned >= credit_entries.earned THEN excluded.rounds ELSE credit_entries.rounds END, " +
          "reason = CASE WHEN excluded.earned >= credit_entries.earned THEN excluded.reason ELSE credit_entries.reason END, " +
          "week = CASE WHEN excluded.earned >= credit_entries.earned THEN excluded.week ELSE credit_entries.week END, " +
          // The sha only ever gets more certain: a recompute without one does not erase one.
          "merge_commit = COALESCE(credit_entries.merge_commit, excluded.merge_commit)",
      )
      .bind(
        crypto.randomUUID(),
        input.spaceId,
        decision.user_id,
        decision.pr_id,
        decision.merge_commit,
        decision.points,
        decision.rounds,
        decision.earned,
        decision.reason,
        decision.week,
        input.now,
      ),
    );
    written += 1;
    earned += decision.earned;
  }

  if (statements.length > 0) await db.batch(statements);

  return { written, earned };
}

/** The reason wording a member reads. */
export const CREDIT_REASON: Record<CreditDecision["reason"], string> = {
  earned: "Merged into somebody else's repository",
  own_repo: "Your own repository: shown, not counted",
  self_merged: "You merged it yourself: shown, not counted",
  merger_unknown: "GitHub's record does not say who merged it: shown, not counted",
  repeat: "A repeat of a change already counted",
  no_points: "No points on the task and no mapped label",
};

/* --------------------------------------------------------------------------- */
/* FEAT-CR: what the Credits tab reads (CR-6, CR-7)                              */
/* --------------------------------------------------------------------------- */

/** The points a task can be worth, and the smallest it can be worth (a label or the owner's number). */
export const POINTS_MIN = 1;
export const POINTS_MAX = 10;
/** Points each round of changes asked takes off the task, before it is credited. */
export const ROUND_PENALTY = 1;
/** How many weeks the tab's chart shows. */
export const CREDIT_WEEKS = 8;

/**
 * FEAT-MCP2 (D18a): the statement's own filters and paging, shared by the route and the
 * `my_credit_statement` tool so the enum values cannot drift between them. `show` keeps entries
 * that counted or did not; `from` keeps a kind of work; the page size defaults to 25.
 */
export const CREDIT_SHOWS = ["all", "counted", "zero"] as const;
export const CREDIT_FROMS = ["all", "task", "review", "turn"] as const;
export const CREDIT_STATEMENT_PAGE = 25;
export const CREDIT_STATEMENT_MAX = 100;

/**
 * The five ways a merged pull request earns nothing, in one short sentence each.
 *
 * The screen's "What never counts" fold-out and a zero entry's own line are the same words from the
 * same place (CR-6): a copy that restated them would drift, and the drift would be in the one place
 * a member goes to find out why their number did not move.
 */
export const NEVER_COUNTS: { code: Exclude<CreditDecision["reason"], "earned">; label: string; why: string }[] = [
  {
    code: "own_repo",
    label: "Your own repository",
    why: "Your own repositories never earn. Credits are for work done for other people.",
  },
  {
    code: "self_merged",
    label: "You merged it",
    why: "Someone else has to merge it, so nobody can approve their own work.",
  },
  {
    code: "repeat",
    label: "Repeat change",
    why: "Near-identical pull requests only count once.",
  },
  {
    code: "no_points",
    label: "No points set",
    why: "The task had no points: no points label on it, and none set by the repository's owner.",
  },
  {
    code: "merger_unknown",
    label: "Merger unknown",
    why: "GitHub did not record who merged it, so it cannot be shown that somebody else approved it.",
  },
];

/**
 * The last `count` ISO weeks, oldest first, with the label the chart shows.
 *
 * Weeks rather than rolling seven-day blocks because that is the unit the ledger already stores
 * (`credit_entries.week`), so what the chart shows and what the statement says cannot disagree.
 * @param {string} now
 * @param {number} count
 */
export function lastWeeks(now: string, count: number): { key: string; start: string; end: string; label: string }[] {
  const out: { key: string; start: string; end: string; label: string }[] = [];
  for (let back = count - 1; back >= 0; back -= 1) {
    const window = isoWeek(new Date(Date.parse(now) - back * 7 * 86_400_000).toISOString());
    out.push({
      key: window.key,
      start: window.start,
      end: window.end,
      label: back === 0 ? "This week" : `${window.start.slice(8, 10)} ${MONTHS[Number(window.start.slice(5, 7)) - 1] ?? ""}`,
    });
  }
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * One member's balance, and the entries behind it.
 *
 * Two kinds of entry: a merged pull request (a `credit_entries` row) and a completed pod review
 * (read from `pod_review_requests`, F2-R10). Both are the same list to a member; the review ones
 * carry `kind: "review"` and no rounds.
 */
async function memberCredits(
  db: Db,
  input: { spaceId: string; userId: string; reviews: ReviewCredit[] },
): Promise<{ balance: number; entries: Record<string, unknown>[]; sources: { tasks: number; reviews: number; turns: number } }> {
  const rows = (
    await db
      .prepare(
        "SELECT c.id AS id, c.points AS points, c.rounds AS rounds, c.earned AS earned, c.reason AS reason, " +
          "c.week AS week, c.merge_commit AS merge_commit, c.created_at AS created_at, " +
          "p.number AS number, p.title AS title, p.pr_url AS url, (r.owner || '/' || r.name) AS repo, " +
          "p.repo_id AS repo_id, p.id AS pr_id, " +
          // FEAT-CR (CR-7): what kind of work an entry is, decided by the query and never by the
          // browser. It is not stored: an entry is a rotation turn when the pull request it counts
          // is the one its holder's turn was claimed against (D23: a turn counts through its
          // merge), and a task otherwise. A review is not a row here at all - review credits are
          // read from the review requests below, because that is where FEAT-2 records them.
          "CASE WHEN EXISTS (SELECT 1 FROM rotation_turns t JOIN claims cl ON cl.id = t.claim_id " +
          "WHERE t.space_id = c.space_id AND t.user_id = c.user_id AND cl.pr_id = c.pr_id) " +
          "THEN 'turn' ELSE 'task' END AS kind " +
          "FROM credit_entries c JOIN pull_requests p ON p.id = c.pr_id JOIN repos r ON r.id = p.repo_id " +
          "WHERE c.space_id = ? AND c.user_id = ? ORDER BY c.created_at DESC, p.number DESC",
      )
      .bind(input.spaceId, input.userId)
      .all<{
        id: string;
        points: number;
        rounds: number;
        earned: number;
        reason: CreditDecision["reason"];
        week: string;
        merge_commit: string | null;
        created_at: string;
        number: number;
        title: string;
        url: string;
        repo: string;
        repo_id: string;
        pr_id: string;
        kind: "task" | "turn";
      }>()
  ).results;

  let balance = 0;
  const sources = { tasks: 0, reviews: 0, turns: 0 };
  const entries: (Record<string, unknown> & { sort_at: string })[] = rows.map((row) => {
    balance += Number(row.earned);
    if (row.kind === "turn") sources.turns += Number(row.earned);
    else sources.tasks += Number(row.earned);
    return {
      sort_at: row.created_at,
      id: row.id,
      kind: row.kind,
      repo: row.repo,
      repo_id: row.repo_id,
      number: Number(row.number),
      title: row.title,
      url: row.url,
      points: Number(row.points),
      rounds: Number(row.rounds),
      earned: Number(row.earned),
      earned_display: Number(row.earned) === 0 ? "0" : `+${n(Number(row.earned))}`,
      reason: row.reason,
      reason_display: CREDIT_REASON[row.reason],
      week: row.week,
      at: row.created_at,
      merge_commit: row.merge_commit,
    };
  });

  // F2-R10: the reviews this member finished, listed beside their merges and marked as reviews.
  for (const credit of input.reviews.filter((entry) => entry.user_id === input.userId)) {
    balance += credit.earned;
    sources.reviews += credit.earned;
    entries.push({
      sort_at: credit.done_at,
      id: credit.request_id,
      kind: "review",
      repo: credit.repo,
      number: credit.number,
      title: credit.title,
      url: credit.url,
      points: REVIEW_POINTS,
      rounds: 0,
      earned: credit.earned,
      earned_display: credit.earned === 0 ? "0" : `+${n(credit.earned)}`,
      reason: credit.reason,
      reason_display: REVIEW_REASON[credit.reason],
      week: credit.week,
      at: credit.done_at,
      merge_commit: null,
      review_url: credit.review_url,
      outcome: credit.outcome,
    });
  }

  entries.sort((a, b) => Date.parse(b.sort_at) - Date.parse(a.sort_at));
  return {
    balance,
    sources,
    entries: entries.map(({ sort_at: _sort, ...entry }) => entry),
  };
}

/**
 * The caller's own balance in one pod, from both ways to earn (F2-R10): the credit ledger and
 * finished pod reviews. The same computation the Credits tab uses, so the Overview's "Your pod"
 * strip cannot disagree with it (FP-4).
 * @param {Db} db
 * @param {{ spaceId: string, userId: string }} input
 * @returns {Promise<number>}
 */
export async function memberBalance(db: Db, input: { spaceId: string; userId: string }): Promise<number> {
  // FEAT-CR moved the pod's review credits out of memberCredits so the Credits read fetches them
  // once for the member and the standings alike; this caller has only one member, so it reads them
  // here (one query), and both screens still run the very same computation.
  const reviews = await reviewCredits(db, input.spaceId);
  return (await memberCredits(db, { ...input, reviews })).balance;
}

/**
 * GET /api/v1/spaces/:id/credits - the caller's own balance and entries, plus the pod's totals.
 * No other member's entries are in the answer, at any point.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function creditsGet(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  // The pod's finished reviews are read once, for the whole tab: the viewer's own entries, the
  // pod's totals and the source split all come from this list, so one pod review credit cannot be
  // counted twice on the way to three different numbers (CR-7).
  const reviews = await reviewCredits(ctx.env.DB, found.pod.id);
  const mine = await memberCredits(ctx.env.DB, { spaceId: found.pod.id, userId: ctx.member.id, reviews });

  // The pod's totals: one number per member who shares, from both ways to earn (F2-R10). A member
  // who has not chosen to share, or who has left, is in no total - the same rule as the ledger.
  const sharing = await sharingMembers(ctx.env.DB, found.pod.id);
  const loginOf = new Map(sharing.map((member) => [member.user_id, member.login]));

  // FEAT-CR: the pod's totals split by where they came from, for the same members. The split is
  // read from the ledger with the same "is it a rotation turn" test the viewer's own entries use,
  // so a member's three numbers add up to the total shown beside them.
  const bySource = new Map<string, { tasks: number; reviews: number; turns: number }>();
  const slotOf = (userId: string): { tasks: number; reviews: number; turns: number } => {
    const found2 = bySource.get(userId);
    if (found2 !== undefined) return found2;
    const fresh = { tasks: 0, reviews: 0, turns: 0 };
    bySource.set(userId, fresh);
    return fresh;
  };
  for (const row of (
    await ctx.env.DB.prepare(
      "SELECT c.user_id AS user_id, " +
        "SUM(CASE WHEN EXISTS (SELECT 1 FROM rotation_turns t JOIN claims cl ON cl.id = t.claim_id " +
        "WHERE t.space_id = c.space_id AND t.user_id = c.user_id AND cl.pr_id = c.pr_id) THEN c.earned ELSE 0 END) AS turns, " +
        "SUM(CASE WHEN EXISTS (SELECT 1 FROM rotation_turns t JOIN claims cl ON cl.id = t.claim_id " +
        "WHERE t.space_id = c.space_id AND t.user_id = c.user_id AND cl.pr_id = c.pr_id) THEN 0 ELSE c.earned END) AS tasks " +
        "FROM credit_entries c WHERE c.space_id = ? GROUP BY c.user_id",
    )
      .bind(found.pod.id)
      .all<{ user_id: string; turns: number; tasks: number }>()
  ).results) {
    if (loginOf.get(row.user_id) === undefined) continue;
    const slot = slotOf(row.user_id);
    slot.turns += Number(row.turns);
    slot.tasks += Number(row.tasks);
  }
  for (const credit of reviews) {
    if (loginOf.get(credit.user_id) === undefined) continue;
    slotOf(credit.user_id).reviews += credit.earned;
  }

  const members = [...loginOf.entries()]
    .map(([userId, login]) => {
      const slot = bySource.get(userId) ?? { tasks: 0, reviews: 0, turns: 0 };
      return {
        login,
        you: userId === ctx.member.id,
        tasks: slot.tasks,
        reviews: slot.reviews,
        turns: slot.turns,
        total: slot.tasks + slot.reviews + slot.turns,
      };
    })
    .sort((a, b) => b.total - a.total || a.login.localeCompare(b.login));

  // The pod's simple balances, unchanged for the surfaces that already read them: one row per member
  // who has a ledger or review row in this pod, and none for a member with nothing to show.
  const totals = [...loginOf.entries()]
    .filter(([userId]) => bySource.has(userId))
    .map(([userId, login]) => {
      const slot = bySource.get(userId) ?? { tasks: 0, reviews: 0, turns: 0 };
      const balance = slot.tasks + slot.reviews + slot.turns;
      return { login, balance, balance_display: n(balance), you: userId === ctx.member.id };
    })
    .sort((a, b) => b.balance - a.balance || a.login.localeCompare(b.login));

  const place = members.findIndex((member) => member.you);

  // FEAT-MCP2 (D18a): the credits read, paged. `show`, `from`, `page` and `per_page` filter and
  // page the viewer's own entries this read already holds - no extra query, and the same route
  // the Credits tab calls. With none of those parameters the answer is exactly what the tab has
  // always read: every entry and no paging block.
  const rawShow = (ctx.url.searchParams.get("show") ?? "").trim();
  const rawFrom = (ctx.url.searchParams.get("from") ?? "").trim();
  const rawPage = ctx.url.searchParams.get("page");
  const rawPerPage = ctx.url.searchParams.get("per_page");
  if (rawShow !== "" && !(CREDIT_SHOWS as readonly string[]).includes(rawShow)) return jsonError(400, "invalid_show");
  if (rawFrom !== "" && !(CREDIT_FROMS as readonly string[]).includes(rawFrom)) return jsonError(400, "invalid_from");

  let statement: {
    show: string;
    from: string;
    page: number;
    per_page: number;
    total: number;
    pages: number;
    has_more: boolean;
    has_previous: boolean;
  } | null = null;
  let shownEntries = mine.entries;
  if (rawShow !== "" || rawFrom !== "" || rawPage !== null || rawPerPage !== null) {
    const page = rawPage === null || rawPage === "" ? 1 : Number(rawPage);
    if (!Number.isInteger(page) || page < 1) return jsonError(400, "invalid_page");
    const perPage = rawPerPage === null || rawPerPage === "" ? CREDIT_STATEMENT_PAGE : Number(rawPerPage);
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > CREDIT_STATEMENT_MAX) return jsonError(400, "invalid_per_page");
    const show = rawShow === "" ? "all" : rawShow;
    const from = rawFrom === "" ? "all" : rawFrom;
    const filtered = mine.entries.filter((entry) => {
      const earned = Number(entry["earned"] ?? 0);
      const byShow = show === "all" || (show === "counted" ? earned > 0 : earned === 0);
      const byFrom = from === "all" || entry["kind"] === from;
      return byShow && byFrom;
    });
    const total = filtered.length;
    const pages = Math.max(1, Math.ceil(total / perPage));
    shownEntries = filtered.slice((page - 1) * perPage, page * perPage);
    statement = {
      show,
      from,
      page,
      per_page: perPage,
      total,
      pages,
      has_more: page < pages,
      has_previous: page > 1,
    };
  }

  // FEAT-CR: the viewer's last eight weeks, bucketed by the week key the ledger already stores, so
  // the chart and the statement count the same entries rather than two different ways of asking.
  const weekly = lastWeeks(ctx.now, CREDIT_WEEKS).map((week) => ({ ...week, earned: 0, zero: 0 }));
  const bucketOf = new Map(weekly.map((week) => [week.key, week]));
  for (const entry of mine.entries) {
    const bucket = bucketOf.get(String(entry["week"] ?? ""));
    if (bucket === undefined) continue;
    bucket.earned += Number(entry["earned"] ?? 0);
    if (Number(entry["earned"] ?? 0) === 0) bucket.zero += 1;
  }

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      you: ctx.member.login,
      balance: mine.balance,
      balance_display: n(mine.balance),
      entries: shownEntries,
      entries_display: n(statement === null ? mine.entries.length : statement.total),
      ...(statement === null ? {} : { statement }),
      // FEAT-CR: the viewer's own split, the pod's split, the eight weeks and the rules. Every
      // number and every sentence a screen states comes from here (CR-6).
      sources: mine.sources,
      weekly,
      weekly_total: weekly.reduce((sum, week) => sum + week.earned, 0),
      pod: {
        id: found.pod.id,
        name: found.pod.name,
        total: members.reduce((sum, member) => sum + member.total, 0),
        by_source: {
          tasks: members.reduce((sum, member) => sum + member.tasks, 0),
          reviews: members.reduce((sum, member) => sum + member.reviews, 0),
          turns: members.reduce((sum, member) => sum + member.turns, 0),
        },
        members,
        // The count of members who do not share, never who: the mock states the number, and the
        // rule that keeps them off every figure is the same one that keeps them off this page.
        not_sharing: Math.max(0, (await memberCount(ctx.env.DB, found.pod.id)) - sharing.length),
      },
      rank: place < 0 ? null : { place: place + 1, of: members.length },
      rules: {
        points_min: POINTS_MIN,
        points_max: POINTS_MAX,
        review_points: REVIEW_POINTS,
        weeks: CREDIT_WEEKS,
        never_counts: NEVER_COUNTS.map((reason) => ({ code: reason.code, label: reason.label, why: reason.why })),
      },
      // The pod's totals name who earned what - that is the leaderboard's job, not a leak of
      // entries: a total is one number per member, and the entries stay private.
      totals,
    },
    { "cache-control": "no-store" },
  );
}

/** How many members a pod has, so the count of those who do not share can be stated. */
async function memberCount(db: Db, spaceId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM space_members WHERE space_id = ?")
    .bind(spaceId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * GET /api/v1/spaces/:id/credits/audit - the pod owner's audit view: every entry in the pod, with
 * the pull request, the merge commit, the points and the rounds, so the owner can recompute any
 * balance from GitHub's own record.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function creditsAudit(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  if (found.role !== "owner") return jsonError(403, "owner_only");

  const rows = (
    await ctx.env.DB.prepare(
      "SELECT u.login AS login, c.earned AS earned, c.points AS points, c.rounds AS rounds, c.reason AS reason, " +
        "c.week AS week, c.merge_commit AS merge_commit, c.created_at AS created_at, p.number AS number, p.title AS title, p.pr_url AS url, " +
        "(r.owner || '/' || r.name) AS repo FROM credit_entries c " +
        "JOIN pull_requests p ON p.id = c.pr_id JOIN repos r ON r.id = p.repo_id JOIN users u ON u.id = c.user_id " +
        // D22 (AUD-01): the owner's audit view is still shared output - it names members and what
        // they did - so a member who has not chosen to share is not in it, and neither is one who
        // has left the pod. The entries themselves stay in the ledger; this is a view, not a delete.
        "JOIN space_members m ON m.user_id = c.user_id AND m.space_id = c.space_id " +
        "JOIN sharing_prefs s ON s.user_id = c.user_id AND s.space_id = c.space_id AND s.share_activity = 1 " +
        "WHERE c.space_id = ? ORDER BY u.login ASC, c.created_at DESC",
    )
      .bind(found.pod.id)
      .all<{
        login: string;
        earned: number;
        points: number;
        rounds: number;
        reason: CreditDecision["reason"];
        week: string;
        merge_commit: string | null;
        created_at: string;
        number: number;
        title: string;
        url: string;
        repo: string;
      }>()
  ).results;

  // F2-R10: the completed reviews are in the audit view too, as the same kind of row.
  const sharing = new Set((await sharingMembers(ctx.env.DB, found.pod.id)).map((row) => row.user_id));
  const audited: (Record<string, unknown> & { login: string; sort_at: string })[] = rows.map((row) => ({
    sort_at: row.created_at,
    login: row.login,
    repo: row.repo,
    number: Number(row.number),
    title: row.title,
    url: row.url,
    points: Number(row.points),
    rounds: Number(row.rounds),
    earned: Number(row.earned),
    reason: row.reason,
    reason_display: CREDIT_REASON[row.reason],
    week: row.week,
    merge_commit: row.merge_commit,
  }));
  for (const credit of await reviewCredits(ctx.env.DB, found.pod.id)) {
    if (!sharing.has(credit.user_id)) continue;
    audited.push({
      sort_at: credit.done_at,
      login: credit.login,
      kind: "review",
      repo: credit.repo,
      number: credit.number,
      title: credit.title,
      url: credit.url,
      points: REVIEW_POINTS,
      rounds: 0,
      earned: credit.earned,
      reason: credit.reason,
      reason_display: REVIEW_REASON[credit.reason],
      week: credit.week,
      merge_commit: null,
      review_url: credit.review_url,
      outcome: credit.outcome,
    });
  }
  audited.sort((a, b) => a.login.localeCompare(b.login) || Date.parse(b.sort_at) - Date.parse(a.sort_at));

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      rows: audited.map(({ sort_at: _sort, ...row }) => row),
      rows_display: n(audited.length),
    },
    { "cache-control": "no-store" },
  );
}

/**
 * M9 (D25): the read-only balances route for the inference add-on.
 *
 * It answers with balances and nothing else - no entries, no pull requests, no titles. A service
 * whose whole job is ordering a queue should not be able to read what a member worked on.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function balancesGet(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  // Both ways to earn count here (F2-R10). A member who has not opted in, or who has left, is not
  // in this answer: a balance is a statement about a person (AUD-01).
  const sharing = await sharingMembers(ctx.env.DB, found.pod.id);
  const loginOf = new Map(sharing.map((member) => [member.user_id, member.login]));
  const balances = new Map<string, { login: string; balance: number }>();
  for (const row of (
    await ctx.env.DB.prepare("SELECT c.user_id AS user_id, SUM(c.earned) AS balance FROM credit_entries c WHERE c.space_id = ? GROUP BY c.user_id")
      .bind(found.pod.id)
      .all<{ user_id: string; balance: number }>()
  ).results) {
    const login = loginOf.get(row.user_id);
    if (login !== undefined) balances.set(row.user_id, { login, balance: Number(row.balance) });
  }
  for (const credit of await reviewCredits(ctx.env.DB, found.pod.id)) {
    const login = loginOf.get(credit.user_id);
    if (login === undefined) continue;
    const entry = balances.get(credit.user_id) ?? { login, balance: 0 };
    entry.balance += credit.earned;
    balances.set(credit.user_id, entry);
  }
  const rows = [...balances.values()].sort((a, b) => b.balance - a.balance || a.login.localeCompare(b.login));

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      // The generated_at is what the add-on orders by when two balances tie.
      generated_at: ctx.now,
      balances: rows.map((row) => ({ login: row.login, balance: Number(row.balance) })),
    },
    { "cache-control": "no-store" },
  );
}

/**
 * The nightly pass: recompute every pod's ledger. Idempotent, so a missed night corrects itself.
 * @param {Env} env
 * @param {string} now
 * @returns {Promise<{ pods: number, entries: number }>}
 */
export async function creditAllPods(env: Env, now: string): Promise<{ pods: number; entries: number }> {
  const pods = (await env.DB.prepare("SELECT id FROM spaces").all<{ id: string }>()).results;
  let entries = 0;
  for (const pod of pods) {
    const result = await writeCredits(env.DB, { spaceId: pod.id, now });
    entries += result.written;
  }
  return { pods: pods.length, entries };
}
