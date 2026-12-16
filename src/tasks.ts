import { parseIssueLabels } from "./issue-labels.ts";
import { json, jsonError } from "./http.ts";
import type { Db, DbStatement } from "./d1.ts";
import type { Env } from "./env.ts";
import type { RouteContext } from "./routes.ts";
import { podFor } from "./spaces.ts";
import { readMemberToken } from "./oauth.ts";
import { GITHUB_USER_AGENT, githubApiBase } from "./hosts.ts";
import { n } from "./format.ts";
import { taskPoints } from "./credits.ts";

/**
 * Shared tasks: a pod's repos, their open issues, and one member's claim on an issue.
 *
 * The rules that matter (tech-spec "Lifecycle", D16):
 *
 *  - **One live claim per issue.** A database index enforces it, not a check-then-write: two
 *    members claiming at the same moment cannot both win (A21). The loser gets 409.
 *  - **A claim moves by itself.** `claimed` → `pr_opened` when the sync finds a pull request by
 *    the claimant in that repo whose body references the issue; it then follows the PR to
 *    `changes_requested` or `merged`. `dropped` on release, on a PR closed unmerged, or at 14
 *    days with no PR. Nothing here needs a member to tick a box.
 *  - **Release is your own, or the pod owner's.** A member cannot free someone else's claim.
 *  - **Only public repos**, always: this is the platform's whole promise (D14).
 */

/** How long a claim lasts before it is released by itself (D16); the How it works page reads it. */
export const CLAIM_DAYS = 14;

/** The shape a task takes in an answer. */
export interface TaskRow {
  claim_id: string | null;
  claim_state: string | null;
  claim_days: number | null;
  claim_days_display: string;
  claimed_by: string | null;
  issue_number: number;
  labels: string[];
  repo: string;
  repo_id: string;
  title: string;
  url: string;
  // FEAT-2 (F2-T4, F2-T5): the terms, where they came from, and - while a claim is live - the
  // terms frozen for it, which is what the member doing the work actually agreed to.
  points: number | null;
  points_source: "owner" | "label" | "claim" | "none";
  points_display: string;
  done_when: string | null;
}

/** One repository in a pod's list. */
async function podRepos(db: Db, spaceId: string): Promise<{ id: string; full_name: string }[]> {
  return (
    await db
      .prepare(
        "SELECT r.id AS id, (r.owner || '/' || r.name) AS full_name FROM space_repos s " +
          "JOIN repos r ON r.id = s.repo_id WHERE s.space_id = ? ORDER BY full_name ASC",
      )
      .bind(spaceId)
      .all<{ id: string; full_name: string }>()
  ).results;
}

/**
 * GET /api/v1/spaces/:id/repos - the repos the pod tracks. Members only.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function podReposGet(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const repos = await podRepos(ctx.env.DB, found.pod.id);
  const sync = await ctx.env.DB.prepare(
    "SELECT s.refreshed_at AS at, s.outcome AS outcome, s.reason AS reason, u.login AS login " +
      "FROM pod_issue_sync s LEFT JOIN users u ON u.id = s.member_id WHERE s.space_id = ?",
  )
    .bind(found.pod.id)
    .first<{ at: string | null; outcome: string; reason: string | null; login: string | null }>();

  // "refreshed with <login>'s connection" - the member whose token did the reading, which is
  // the owner's unless theirs is missing. A pod with nobody to read with says so.
  const refresh_note =
    sync === null || sync.at === null
      ? "Open issues have not been refreshed yet."
      : sync.outcome === "ok" && sync.login !== null
        ? `Open issues refreshed with ${sync.login}'s connection.`
        : `Open issues could not be refreshed: ${sync.reason ?? "nobody in this pod has a usable GitHub connection"}.`;

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      repos: repos.map((repo) => ({ id: repo.id, full_name: repo.full_name })),
      repos_display: n(repos.length),
      can_manage: found.role === "owner",
      issue_refresh: {
        at: sync?.at ?? null,
        outcome: sync?.outcome ?? "never",
        login: sync?.login ?? null,
        note: refresh_note,
      },
    },
    { "cache-control": "no-store" },
  );
}

/**
 * Is this repository public, as far as this pod can tell (gap A12)?
 *
 * `public`     GitHub answered and said `private: false`;
 * `private`    GitHub answered and said `private: true` - refused;
 * `missing`    GitHub answered 404: no such repository, or none this connection may see - refused;
 * `unverified` nobody in the pod has a usable connection, or GitHub did not answer. The nightly
 *              refresh is then the gate, and it cannot read the repository either.
 * @param {RouteContext} ctx
 * @param {string} spaceId
 * @param {string} owner
 * @param {string} name
 * @returns {Promise<{ outcome: "public" | "private" | "missing" | "unverified" }>}
 */
async function verifyRepoIsPublic(
  ctx: RouteContext,
  spaceId: string,
  owner: string,
  name: string,
): Promise<{ outcome: "public" | "private" | "missing" | "unverified" }> {
  const actor = await issueSyncActor(ctx.env.DB, spaceId);
  const stored = actor === null ? null : await readMemberToken(ctx.env, ctx.env.DB, actor.userId);
  if (stored === null || stored.status !== "valid" || stored.token === "") return { outcome: "unverified" };

  let response: Response;
  try {
    response = await fetch(`${githubApiBase(ctx.env)}/repos/${owner}/${name}`, {
      headers: { authorization: `Bearer ${stored.token}`, accept: "application/vnd.github+json", "user-agent": GITHUB_USER_AGENT },
    });
  } catch {
    // GitHub unreachable is not a statement about the repository.
    return { outcome: "unverified" };
  }
  if (response.status === 404) return { outcome: "missing" };
  if (!response.ok) return { outcome: "unverified" };
  const body = (await response.json()) as { private?: unknown };
  return body.private === true ? { outcome: "private" } : { outcome: "public" };
}

/**
 * POST /api/v1/spaces/:id/repos - the owner adds a public repo, by `owner/name`.
 *
 * The repo row is created if this is the first time the instance has seen it; `is_private` is
 * written from GitHub's answer and a private repo is refused, because a pod page must never
 * become a way to see private work.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function podReposPost(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  if (found.role !== "owner") return jsonError(403, "owner_only");

  let body: { repo?: unknown };
  try {
    body = (await ctx.request.json()) as { repo?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }

  const full = (typeof body.repo === "string" ? body.repo : "").trim();
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(full);
  if (match === null) return jsonError(400, "repo_required");
  const owner = match[1] ?? "";
  const name = match[2] ?? "";

  // Gap A12: "a repo added to a pod is assumed public without checking". A pod page must never
  // become a window into private work (D14), so when the pod has a GitHub connection the add is
  // checked against GitHub: a private repository is refused, and one that does not exist is named
  // as such rather than stored and discovered later.
  //
  // When the pod has no usable connection there is nothing to ask with. The add is accepted at
  // zero confidence and the NIGHTLY REFRESH is the gate: it cannot read the repo either, so
  // nothing of that repo is ever stored, and a repo that is not public is dropped there with a
  // reason the pod can see.
  const verification = await verifyRepoIsPublic(ctx, found.pod.id, owner, name);
  if (verification.outcome === "private") return jsonError(409, "private_repo");
  if (verification.outcome === "missing") return jsonError(404, "repo_not_found");

  const existing = await ctx.env.DB.prepare("SELECT id, is_private FROM repos WHERE LOWER(owner) = LOWER(?) AND LOWER(name) = LOWER(?)")
    .bind(owner, name)
    .first<{ id: string; is_private: number }>();

  let repoId: string;
  if (existing === null) {
    repoId = crypto.randomUUID();
    await ctx.env.DB.prepare(
      "INSERT INTO repos (id, owner, name, primary_language, is_private) VALUES (?, ?, ?, NULL, ?)",
    )
      // Private or missing repositories returned above, so what lands here is public or unverified.
      .bind(repoId, owner, name, 0)
      .run();
  } else {
    // A repository dropped because it turned private carries the flag until somebody shows it is
    // public again. The pod's owner adding it back is that moment, and the public check above has
    // just run: only a positive answer from GitHub clears the flag. Private, missing (both
    // refused above) and "could not check" all leave it flagged and the repository out - a flag
    // is never cleared on the strength of nobody having been able to look.
    if (Number(existing.is_private) === 1) {
      if (verification.outcome !== "public") return jsonError(409, "private_repo");
      await ctx.env.DB.prepare("UPDATE repos SET is_private = 0, updated_at = ? WHERE id = ?").bind(ctx.now, existing.id).run();
    }
    repoId = existing.id;
  }

  await ctx.env.DB.prepare(
    "INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(space_id, repo_id) DO NOTHING",
  )
    .bind(found.pod.id, repoId, ctx.member.id, ctx.now)
    .run();

  return json(201, { id: repoId, full_name: `${owner}/${name}` }, { "cache-control": "no-store" });
}

/**
 * DELETE /api/v1/spaces/:id/repos?repo=<id> - the owner stops tracking a repo. Its open issues
 * and any live claims on them go with it; a claim that was live is `dropped`.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function podReposDelete(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  if (found.role !== "owner") return jsonError(403, "owner_only");

  const repoId = (ctx.url.searchParams.get("repo") ?? "").trim();
  if (repoId === "") return jsonError(400, "repo_required");

  const statements: DbStatement[] = [
    ctx.env.DB.prepare(
      "UPDATE claims SET state = 'dropped', updated_at = ? WHERE space_id = ? AND repo_id = ? AND state NOT IN ('merged', 'dropped')",
    ).bind(ctx.now, found.pod.id, repoId),
    ctx.env.DB.prepare("DELETE FROM space_repos WHERE space_id = ? AND repo_id = ?").bind(found.pod.id, repoId),
  ];
  await ctx.env.DB.batch(statements);

  return json(200, { removed: repoId }, { "cache-control": "no-store" });
}

/**
 * The pod's open issues, with their live claim if there is one.
 * @param {Db} db
 * @param {string} spaceId
 * @returns {Promise<TaskRow[]>}
 */
export async function openTasks(db: Db, spaceId: string): Promise<TaskRow[]> {
  const rows = (
    await db
      .prepare(
        "SELECT i.repo_id AS repo_id, i.number AS number, i.title AS title, i.labels AS labels, i.url AS url, " +
          "i.points AS points, i.done_when AS done_when, " +
          "(r.owner || '/' || r.name) AS repo, c.id AS claim_id, c.state AS claim_state, c.claimed_at AS claimed_at, " +
          "u.login AS claimed_by, ct.points AS frozen_points, ct.done_when AS frozen_done_when " +
          "FROM open_issues i " +
          "JOIN space_repos sr ON sr.repo_id = i.repo_id AND sr.space_id = ? " +
          "JOIN repos r ON r.id = i.repo_id " +
          "LEFT JOIN claims c ON c.space_id = sr.space_id AND c.repo_id = i.repo_id AND c.issue_number = i.number " +
          "AND c.state NOT IN ('merged', 'dropped') " +
          "LEFT JOIN claim_terms ct ON ct.claim_id = c.id " +
          "LEFT JOIN users u ON u.id = c.user_id " +
          "ORDER BY r.owner ASC, r.name ASC, i.number ASC",
      )
      .bind(spaceId)
      .all<{
        repo_id: string;
        number: number;
        title: string;
        labels: string;
        url: string;
        points: number | null;
        done_when: string | null;
        repo: string;
        claim_id: string | null;
        claim_state: string | null;
        claimed_at: string | null;
        claimed_by: string | null;
        frozen_points: number | null;
        frozen_done_when: string | null;
      }>()
  ).results;

  const now = Date.now();
  return rows.map((row) => {
    const days = row.claimed_at === null ? null : Math.floor((now - Date.parse(row.claimed_at)) / 86_400_000);
    const labels = parseIssueLabels(row.labels);
    // A live claim shows the terms it was claimed on (F2-T5); the task's current terms are what
    // the page shows before / after a claim.
    const frozen = row.frozen_points !== null;
    const points = frozen ? Number(row.frozen_points) : taskPoints({ points: row.points === null ? null : Number(row.points), labels });
    const doneWhen = frozen ? row.frozen_done_when : row.done_when;
    const source: TaskRow["points_source"] = frozen
      ? "claim"
      : row.points !== null
        ? "owner"
        : points > 0
          ? "label"
          : "none";
    return {
      claim_id: row.claim_id,
      claim_state: row.claim_state,
      claim_days: days,
      claim_days_display: days === null ? "" : `day ${days} of ${CLAIM_DAYS}`,
      claimed_by: row.claimed_by,
      issue_number: Number(row.number),
      labels,
      repo: row.repo,
      repo_id: row.repo_id,
      title: row.title,
      url: row.url,
      points: points === 0 && source === "none" ? null : points,
      points_source: source,
      points_display: points === 0 && source === "none" ? "No points" : `${points} points`,
      done_when: doneWhen === null || doneWhen === "" ? null : doneWhen,
    };
  });
}

/**
 * GET /api/v1/spaces/:id/tasks - the pod's open tasks with claim state. Members only.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function tasksGet(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const tasks = await openTasks(ctx.env.DB, found.pod.id);
  const claimed = tasks.filter((task) => task.claim_id !== null);
  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      tasks: tasks.map((task) => ({
        ...task,
        mine: task.claimed_by === ctx.member.login,
        claim_display: task.claimed_by === null ? "Unclaimed" : `${task.claimed_by} · ${task.claim_days_display}`,
      })),
      tasks_display: n(tasks.length),
      free_display: n(tasks.length - claimed.length),
      claimed_display: n(claimed.length),
    },
    { "cache-control": "no-store" },
  );
}

/**
 * Claim one issue.
 *
 * A21 lives in the database: the unique index on (space_id, repo_id, issue_number) for live
 * states means the second member's insert fails, and that failure is answered 409 rather than
 * being checked for first and lost in a race.
 * @param {Db} db
 * @param {{ spaceId: string, userId: string, repoId: string, issue: number, now: string }} input
 * @returns {Promise<{ ok: true, claimId: string } | { ok: false, reason: "taken" | "no_issue" | "not_in_pod" }>}
 */
export async function claimTask(
  db: Db,
  input: { spaceId: string; userId: string; repoId: string; issue: number; now: string },
): Promise<{ ok: true; claimId: string } | { ok: false; reason: "taken" | "no_issue" | "not_in_pod" }> {
  const tracked = await db
    .prepare("SELECT 1 AS x FROM space_repos WHERE space_id = ? AND repo_id = ?")
    .bind(input.spaceId, input.repoId)
    .first<{ x: number }>();
  if (tracked === null) return { ok: false, reason: "not_in_pod" };

  const issue = await db
    .prepare("SELECT points, done_when, labels FROM open_issues WHERE repo_id = ? AND number = ?")
    .bind(input.repoId, input.issue)
    .first<{ points: number | null; done_when: string | null; labels: string }>();
  if (issue === null) return { ok: false, reason: "no_issue" };

  // FEAT-2 (F2-T5): the terms in force at the moment of the claim are copied into claim_terms,
  // in the same batch as the claim. A change to the task afterwards cannot reach this claim, and
  // the credits recompute reads this row before the task's stored terms (F2-T6).
  const labels = parseIssueLabels(issue.labels);
  const frozenPoints = taskPoints({ points: issue.points === null ? null : Number(issue.points), labels });

  const claimId = crypto.randomUUID();
  try {
    await db.batch([
      db
        .prepare(
          "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, 'claimed', NULL, ?, ?)",
        )
        .bind(claimId, input.spaceId, input.repoId, input.issue, input.userId, input.now, input.now),
      db
        .prepare("INSERT INTO claim_terms (claim_id, points, done_when, taken_at) VALUES (?, ?, ?, ?)")
        .bind(claimId, frozenPoints, issue.done_when, input.now),
    ]);
  } catch (error) {
    // The unique index is the arbiter, so a race surfaces here as a constraint failure.
    if (error instanceof Error && /UNIQUE|constraint/i.test(error.message)) return { ok: false, reason: "taken" };
    throw error;
  }

  return { ok: true, claimId };
}

/**
 * Release a claim: the member's own, or any claim in a pod they own.
 * @param {Db} db
 * @param {{ claimId: string, spaceId: string, userId: string, isOwner: boolean, now: string }} input
 * @returns {Promise<boolean>}
 */
async function releaseClaim(
  db: Db,
  input: { claimId: string; spaceId: string; userId: string; isOwner: boolean; now: string },
): Promise<boolean> {
  const claim = await db
    .prepare("SELECT user_id, state FROM claims WHERE id = ? AND space_id = ?")
    .bind(input.claimId, input.spaceId)
    .first<{ user_id: string; state: string }>();
  if (claim === null) return false;
  if (claim.state === "merged" || claim.state === "dropped") return false;
  if (!input.isOwner && claim.user_id !== input.userId) return false;

  await db
    .prepare("UPDATE claims SET state = 'dropped', updated_at = ? WHERE id = ?")
    .bind(input.now, input.claimId)
    .run();
  return true;
}

/**
 * POST /api/v1/spaces/:id/tasks/claim - { repo: <full name or id>, issue }.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function tasksClaim(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  let body: { repo?: unknown; issue?: unknown };
  try {
    body = (await ctx.request.json()) as { repo?: unknown; issue?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }

  const repoRef = typeof body.repo === "string" ? body.repo : "";
  const issue = Number(body.issue);
  if (repoRef === "" || !Number.isInteger(issue) || issue <= 0) return jsonError(400, "repo_and_issue_required");

  const repos = await podRepos(ctx.env.DB, found.pod.id);
  const repo = repos.find((entry) => entry.id === repoRef || entry.full_name.toLowerCase() === repoRef.toLowerCase());
  if (repo === undefined) return jsonError(404, "repo_not_in_pod");

  const result = await claimTask(ctx.env.DB, {
    spaceId: found.pod.id,
    userId: ctx.member.id,
    repoId: repo.id,
    issue,
    now: ctx.now,
  });

  if (!result.ok) {
    if (result.reason === "taken") {
      return json(
        409,
        { error: "already_claimed", detail: "Somebody in this pod is already on that issue." },
        { "cache-control": "no-store" },
      );
    }
    if (result.reason === "no_issue") return jsonError(404, "issue_not_found");
    return jsonError(404, "repo_not_in_pod");
  }

  return json(201, { claim_id: result.claimId, repo: repo.full_name, issue, state: "claimed", days: CLAIM_DAYS }, {
    "cache-control": "no-store",
  });
}

/**
 * POST /api/v1/spaces/:id/tasks/release - { claim }.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function tasksRelease(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  let body: { claim?: unknown };
  try {
    body = (await ctx.request.json()) as { claim?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }
  const claimId = typeof body.claim === "string" ? body.claim : "";
  if (claimId === "") return jsonError(400, "claim_required");

  const released = await releaseClaim(ctx.env.DB, {
    claimId,
    spaceId: found.pod.id,
    userId: ctx.member.id,
    isOwner: found.role === "owner",
    now: ctx.now,
  });
  if (!released) return jsonError(404, "not_found");

  return json(200, { claim_id: claimId, state: "dropped" }, { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* The issue sync and claim progression                                          */
/* --------------------------------------------------------------------------- */

/**
 * Pages of open issues the refresh reads, and their size (AUD-05 / gap A9).
 *
 * Before this, the refresh took the first 100 issues and treated that as the whole open set: a
 * repo with more lost the rest silently. It now pages until a short page arrives, and if the
 * last allowed page is still full it refuses the set rather than storing a partial one - a
 * truncated open set looks exactly like a repo whose issues were closed.
 */
const ISSUE_PAGE_SIZE = 100;
const MAX_ISSUE_PAGES = 10;
/** A `DELETE ... number NOT IN (...)` binds one parameter per number; D1 allows 100. */
const ISSUE_DELETE_CHUNK = 90;

/** One open issue as the refresh receives it. */
export interface FetchedIssue {
  number: number;
  title: string;
  labels: string[];
  url: string;
}

/**
 * A failed fetch, carrying GitHub's status code (AUD-05, gap A12).
 *
 * The status is what separates "GitHub had a bad minute" (retry tomorrow, keep what we have)
 * from "this repository is not public any more" (its data must leave the pod), so it travels
 * with the error rather than being flattened into an empty list - which is how a failure used
 * to look exactly like "no open issues" and wiped the set.
 */
export class IssueFetchError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "IssueFetchError";
    this.status = status;
  }
}

/**
 * Read every page of a repo's open issues, or say why it could not.
 * @param {{ fetchPage: (page: number) => Promise<FetchedIssue[]> }} input
 * @returns {Promise<{ ok: true, issues: FetchedIssue[] } | { ok: false, reason: string, status: number }>}
 */
async function collectOpenIssues(fetchPage: (page: number) => Promise<FetchedIssue[]>): Promise<
  { ok: true; issues: FetchedIssue[] } | { ok: false; reason: string; status: number }
> {
  const all: FetchedIssue[] = [];
  for (let page = 1; page <= MAX_ISSUE_PAGES; page += 1) {
    let list: FetchedIssue[];
    try {
      list = await fetchPage(page);
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
        status: error instanceof IssueFetchError ? error.status : 0,
      };
    }
    all.push(...list);
    if (list.length < ISSUE_PAGE_SIZE) return { ok: true, issues: all };
  }
  return {
    ok: false,
    status: 0,
    reason: `more than ${MAX_ISSUE_PAGES * ISSUE_PAGE_SIZE} open issues, so the refresh did not read them all`,
  };
}

/**
 * Write one repo's open set: upsert what GitHub just returned, then drop what it did not.
 *
 * The upsert deliberately does NOT touch `points` or `done_when` - those are the repository
 * owner's terms for the task, and a refresh that erased them repriced every earned credit to
 * zero on the next recompute (AUD-05). Only an issue that is no longer open loses its row.
 * @param {Db} db
 * @param {string} repoId
 * @param {FetchedIssue[]} issues
 * @param {string} now
 * @returns {Promise<void>}
 */
async function storeOpenIssues(db: Db, repoId: string, issues: FetchedIssue[], now: string): Promise<void> {
  const statements: DbStatement[] = [];
  for (const issue of issues) {
    statements.push(
      db
        .prepare(
          "INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(repo_id, number) DO UPDATE SET title = excluded.title, labels = excluded.labels, " +
            "url = excluded.url, updated_at = excluded.updated_at",
        )
        .bind(repoId, issue.number, issue.title, JSON.stringify(issue.labels), issue.url, now),
    );
  }

  // Issues GitHub no longer reports are no longer open. They are computed by difference rather
  // than by one `NOT IN (every fetched number)`: that statement would have to carry up to a
  // thousand bound parameters, and splitting it into chunks would make each chunk delete the
  // rows the other chunks just wrote.
  const stored = (
    await db.prepare("SELECT number FROM open_issues WHERE repo_id = ?").bind(repoId).all<{ number: number }>()
  ).results;
  const fetched = new Set(issues.map((issue) => Number(issue.number)));
  const stale = stored.map((row) => Number(row.number)).filter((number) => !fetched.has(number));
  for (let i = 0; i < stale.length; i += ISSUE_DELETE_CHUNK) {
    const part = stale.slice(i, i + ISSUE_DELETE_CHUNK);
    const placeholders = part.map(() => "?").join(", ");
    statements.push(
      db.prepare(`DELETE FROM open_issues WHERE repo_id = ? AND number IN (${placeholders})`).bind(repoId, ...part),
    );
  }

  if (statements.length > 0) await db.batch(statements);
}

/**
 * Take a repository that is no longer public out of a pod, and out of every pod (gap A12).
 *
 * The repository row is marked private, which stops every future refresh from touching it; its
 * issues are deleted so no page can show them; live claims on it are released rather than left
 * hanging on a repository nobody can work in; and the pod link is removed. Claims already finished
 * stay as history, and the credit ledger keeps its entries - this is about what is SHOWN, and the
 * audit trail stays recomputable. A repository that turns private is private for every pod, so
 * this is not scoped to one pod: no pod may keep showing it.
 * @param {Env} env
 * @param {string} repoId
 * @param {string} now
 * @returns {Promise<void>}
 */
async function dropRepoFromPod(env: Env, repoId: string, now: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE repos SET is_private = 1, updated_at = ? WHERE id = ?").bind(now, repoId),
    env.DB.prepare(
      "UPDATE claims SET state = 'dropped', updated_at = ? WHERE repo_id = ? AND state NOT IN ('merged', 'dropped')",
    ).bind(now, repoId),
    env.DB.prepare("DELETE FROM open_issues WHERE repo_id = ?").bind(repoId),
    env.DB.prepare("DELETE FROM space_repos WHERE repo_id = ?").bind(repoId),
  ]);
}

/**
 * Whose GitHub connection refreshes a pod's open issues (owner decision, 2026-12-12).
 *
 * - the **pod owner's** stored token, if it is valid: it has no permissions and reads public
 *   data only, so nothing private is exposed, and the cost is a few of the owner's read calls a
 *   day;
 * - otherwise the **longest-standing member** of that pod with a valid token;
 * - otherwise nobody, and the pod is skipped for the day with a reason - the nightly run never
 *   fails for it.
 *
 * A member's token is only ever considered for a pod they are in, which is what the join below
 * enforces: membership is the filter, not a later check.
 * @param {Db} db
 * @param {string} spaceId
 * @returns {Promise<{ userId: string, login: string } | null>}
 */
export async function issueSyncActor(
  db: Db,
  spaceId: string,
): Promise<{ userId: string; login: string } | null> {
  const row = await db
    .prepare(
      "SELECT u.id AS user_id, u.login AS login FROM spaces s " +
        "JOIN space_members m ON m.space_id = s.id " +
        "JOIN users u ON u.id = m.user_id " +
        "JOIN tokens t ON t.user_id = u.id AND t.status = 'valid' " +
        "WHERE s.id = ? " +
        "ORDER BY CASE WHEN m.user_id = s.owner_id THEN 0 ELSE 1 END, m.joined_at ASC, u.id ASC LIMIT 1",
    )
    .bind(spaceId)
    .first<{ user_id: string; login: string }>();
  if (row === null) return null;
  return { userId: row.user_id, login: row.login };
}

/**
 * One GitHub call per repo, for the repos whose issues have gone a day without a look.
 *
 * It runs in the nightly job rather than the ten-minute tick, so it cannot eat a member's chunk
 * budget: a pod with ten repos spends ten calls a night.
 * @param {Env} env
 * @param {string} now
 * @param {(repo: { id: string, full_name: string }) => Promise<{ number: number, title: string, labels: string[], url: string }[]>} fetchIssues
 * @returns {Promise<{ repos: number, issues: number }>}
 */
export async function syncOpenIssuesForPods(
  env: Env,
  now: string,
  deps: {
    readMemberToken: (userId: string) => Promise<string | null>;
    /**
     * One page of a repo's open issues. Throws `IssueFetchError` (or any error carrying a
     * reason) when GitHub did not answer; returning an empty array means GitHub said the repo
     * has no open issues, which is a different fact and is never inferred from a failure.
     */
    fetchIssues: (input: { token: string; repo: { id: string; full_name: string }; page: number }) => Promise<FetchedIssue[]>;
  },
): Promise<{ pods: number; refreshed: number; skipped: number; issues: number; failed: number }> {
  const pods = (await env.DB.prepare("SELECT DISTINCT sr.space_id AS id FROM space_repos sr").all<{ id: string }>())
    .results;

  let refreshed = 0;
  let skipped = 0;
  let failed = 0;
  let issues = 0;

  for (const pod of pods) {
    const actor = await issueSyncActor(env.DB, pod.id);
    const token = actor === null ? null : await deps.readMemberToken(actor.userId);

    if (actor === null || token === null || token === "") {
      // Nobody in this pod has a usable connection: skip the pod, record why, and let the
      // Repos view say so. The nightly run does not fail for it.
      await env.DB.prepare(
        "INSERT INTO pod_issue_sync (space_id, refreshed_at, member_id, outcome, reason) VALUES (?, ?, NULL, 'skipped', ?) " +
          "ON CONFLICT(space_id) DO UPDATE SET refreshed_at = excluded.refreshed_at, member_id = NULL, " +
          "outcome = excluded.outcome, reason = excluded.reason",
      )
        .bind(pod.id, now, actor === null ? "nobody in this pod has a GitHub connection" : "that member's token is not usable")
        .run();
      skipped += 1;
      continue;
    }

    // Only this pod's public repos, one call each, and only those not looked at in the last day.
    const repos = (
      await env.DB.prepare(
        "SELECT r.id AS id, (r.owner || '/' || r.name) AS full_name, MAX(sr.added_at) AS added_at " +
          "FROM space_repos sr JOIN repos r ON r.id = sr.repo_id " +
          "WHERE sr.space_id = ? AND r.is_private = 0 GROUP BY r.id",
      )
        .bind(pod.id)
        .all<{ id: string; full_name: string; added_at: string }>()
    ).results;

    let touched = 0;
    const problems: string[] = [];
    for (const repo of repos) {
      const last = await env.DB.prepare("SELECT MAX(updated_at) AS at FROM open_issues WHERE repo_id = ?")
        .bind(repo.id)
        .first<{ at: string | null }>();
      const lastAt = last?.at === null || last?.at === undefined ? null : Date.parse(last.at);
      if (lastAt !== null && Number.isFinite(lastAt) && lastAt > Date.parse(new Date(Date.parse(now) - 86_400_000).toISOString())) {
        continue;
      }

      const collected = await collectOpenIssues((page) =>
        deps.fetchIssues({ token, repo: { id: repo.id, full_name: repo.full_name }, page }),
      );
      if (!collected.ok) {
        // Gap A12: a 404 (or a 403) is not "GitHub had a bad minute" - it is a repository that is
        // not public any more, or no longer visible to this connection. It leaves the pod: the
        // link is removed, its issues are dropped, live claims on it are released, and the pod's
        // record says why. A private repository's data must not sit in a pod's page (D14), and a
        // repo left in the list would be retried for ever.
        if (collected.status === 404 || collected.status === 403) {
          await dropRepoFromPod(env, repo.id, now);
          problems.push(`${repo.full_name} is no longer public and was dropped from this pod`);
          continue;
        }
        // Nothing is deleted on a transient failure: the open set stays as it was, and the pod's
        // own record says the refresh did not happen rather than claiming it did (AUD-05).
        problems.push(`${repo.full_name}: ${collected.reason}`);
        continue;
      }

      await storeOpenIssues(env.DB, repo.id, collected.issues, now);
      touched += 1;
      issues += collected.issues.length;
    }

    if (problems.length > 0) {
      const reason = `The open-issue refresh failed for ${problems.join("; ")}`;
      await env.DB.prepare(
        "INSERT INTO pod_issue_sync (space_id, refreshed_at, member_id, outcome, reason) VALUES (?, ?, ?, 'failed', ?) " +
          "ON CONFLICT(space_id) DO UPDATE SET refreshed_at = excluded.refreshed_at, member_id = excluded.member_id, " +
          "outcome = 'failed', reason = excluded.reason",
      )
        .bind(pod.id, now, actor.userId, reason)
        .run();
      failed += 1;
      if (touched > 0) refreshed += 1;
      continue;
    }

    await env.DB.prepare(
      "INSERT INTO pod_issue_sync (space_id, refreshed_at, member_id, outcome, reason) VALUES (?, ?, ?, 'ok', NULL) " +
        "ON CONFLICT(space_id) DO UPDATE SET refreshed_at = excluded.refreshed_at, member_id = excluded.member_id, " +
        "outcome = 'ok', reason = NULL",
    )
      .bind(pod.id, now, actor.userId)
      .run();
    if (touched > 0) refreshed += 1;
  }

  return { pods: pods.length, refreshed, skipped, issues, failed };
}

export async function syncOpenIssues(
  env: Env,
  now: string,
  fetchIssues: (repo: { id: string; full_name: string }, page: number) => Promise<FetchedIssue[]>,
): Promise<{ repos: number; issues: number }> {
  const dayAgo = new Date(Date.parse(now) - 86_400_000).toISOString();
  const repos = (
    await env.DB.prepare(
      "SELECT r.id AS id, (r.owner || '/' || r.name) AS full_name, MAX(sr.added_at) AS added_at " +
        "FROM space_repos sr JOIN repos r ON r.id = sr.repo_id " +
        "WHERE r.is_private = 0 GROUP BY r.id",
    ).all<{ id: string; full_name: string; added_at: string }>()
  ).results;

  let touched = 0;
  let issues = 0;
  for (const repo of repos) {
    const last = await env.DB.prepare("SELECT MAX(updated_at) AS at FROM open_issues WHERE repo_id = ?")
      .bind(repo.id)
      .first<{ at: string | null }>();
    // Compared as times, not as strings: "2026-12-12T02:00:00Z" and
    // "2026-12-12T02:00:00.000Z" are the same instant but sort differently, which would skip
    // a repo for ever.
    const lastAt = last?.at === null || last?.at === undefined ? null : Date.parse(last.at);
    if (lastAt !== null && Number.isFinite(lastAt) && lastAt > Date.parse(dayAgo)) continue;

    // Same rules as the pod refresh: every page, an upsert that keeps the owner's points and
    // done_when, and a failure that leaves the stored set alone.
    const collected = await collectOpenIssues((page) => fetchIssues({ id: repo.id, full_name: repo.full_name }, page));
    if (!collected.ok) continue;

    await storeOpenIssues(env.DB, repo.id, collected.issues, now);
    touched += 1;
    issues += collected.issues.length;
  }

  return { repos: touched, issues };
}

/**
 * Move claims along from what the sync already knows.
 *
 * `claimed` → `pr_opened` when a pull request by the claimant in that repo references the issue
 * (GitHub writes `#12` in the body when an issue is referenced); then the claim follows the
 * pull request: `changes_requested` while a change is requested, `merged` when it merges, and
 * `dropped` when a linked PR is closed without merging. No member action is involved, which is
 * what the phase's acceptance asks for.
 * @param {Db} db
 * @param {string} now
 * @returns {Promise<{ moved: number, dropped: number }>}
 */
export async function advanceClaims(db: Db, now: string): Promise<{ moved: number; dropped: number }> {
  const live = (
    await db
      .prepare(
        "SELECT c.id AS id, c.space_id AS space_id, c.repo_id AS repo_id, c.issue_number AS issue_number, " +
          "c.user_id AS user_id, c.state AS state, c.pr_id AS pr_id, c.claimed_at AS claimed_at " +
          "FROM claims c WHERE c.state IN ('claimed', 'pr_opened', 'changes_requested')",
      )
      .all<{
        id: string;
        space_id: string;
        repo_id: string;
        issue_number: number;
        user_id: string;
        state: string;
        pr_id: string | null;
        claimed_at: string;
      }>()
  ).results;

  let moved = 0;
  let dropped = 0;

  for (const claim of live) {
    // Every pull request of the claimant's in that repo whose title or stored description even
    // MENTIONS `#N` — then the whole-token test decides (AUD-09).
    //
    // Before, this was `LIKE '%#N%' ORDER BY opened_at DESC LIMIT 1`: a later pull request whose
    // title contained `#120` shadowed the real `#12` match, the boundary test then failed on the
    // WRONG row, and the claim was released or dropped while the pull request that closed the
    // issue sat there. The LIKE is only a cheap pre-filter now; it is a superset of the real
    // match, and nothing is decided until the exact token has been tested against every candidate.
    const candidates = (
      await db
        .prepare(
          "SELECT p.id AS id, p.state AS state, p.review_decision AS review_decision, p.opened_at AS opened_at, " +
            "COALESCE(p.title, '') || ' ' || COALESCE(p.body_excerpt, '') AS text " +
            "FROM pull_requests p " +
            "WHERE p.user_id = ? AND p.repo_id = ? " +
            "AND (p.title LIKE ? OR p.body_excerpt LIKE ?) " +
            "ORDER BY p.opened_at ASC, p.id ASC",
        )
        .bind(claim.user_id, claim.repo_id, `%#${claim.issue_number}%`, `%#${claim.issue_number}%`)
        .all<{ id: string; state: string; review_decision: string; opened_at: string; text: string }>()
    ).results;

    // `#12` must not be matched by `#120`: the number is compared as a whole token.
    const boundary = new RegExp(`(^|[^0-9])#${claim.issue_number}([^0-9]|$)`);
    const matches = candidates.filter((candidate) => boundary.test(candidate.text));
    // The claim keeps the pull request it is already following when that one still qualifies, so
    // a second pull request mentioning the same issue cannot make the claim jump back and forth;
    // otherwise the newest exact match wins.
    const pr = matches.find((candidate) => candidate.id === claim.pr_id) ?? matches[matches.length - 1] ?? null;

    if (pr === null) {
      // No pull request after 14 days: the claim lapses by itself (tech-spec "Lifecycle").
      const age = (Date.parse(now) - Date.parse(claim.claimed_at)) / 86_400_000;
      if (claim.state === "claimed" && age >= CLAIM_DAYS) {
        await db.prepare("UPDATE claims SET state = 'dropped', updated_at = ? WHERE id = ?").bind(now, claim.id).run();
        dropped += 1;
      }
      continue;
    }

    const next =
      pr.state === "merged"
        ? "merged"
        : pr.state === "closed"
          ? "dropped"
          : pr.review_decision === "changes_requested"
            ? "changes_requested"
            : "pr_opened";

    if (next === claim.state && claim.pr_id === pr.id) continue;
    await db
      .prepare("UPDATE claims SET state = ?, pr_id = ?, updated_at = ? WHERE id = ?")
      .bind(next, pr.id, now, claim.id)
      .run();
    if (next === "dropped") dropped += 1;
    else moved += 1;
  }

  return { moved, dropped };
}
