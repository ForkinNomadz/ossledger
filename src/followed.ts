import { json, jsonError } from "./http.ts";
import { affectedRows, type Db, type DbStatement } from "./d1.ts";
import type { Env } from "./env.ts";
import type { RouteContext } from "./routes.ts";
import type { Member } from "./sync.ts";
import { readMemberToken } from "./oauth.ts";
import { githubApiBase } from "./hosts.ts";
import {
  BudgetExhaustedError,
  GithubRateLimitedError,
  GithubRequestError,
  GithubUnauthorizedError,
  createGithubClient,
  newBudget,
} from "./github.ts";
import { countWithUnit, daysBetween, n } from "./format.ts";

/**
 * Followed repositories with label filters (D22, FEAT-1).
 *
 * A member follows public repositories of their own choosing, separate from any pod's repo list,
 * and Find work lists the open issues nobody is assigned to across them. The whole feature is
 * one member's own: `followed_repos` and `followed_issues` are read and written only under
 * `ctx.member.id`, no pod surface reads either table, and the refresh runs on that member's own
 * token. That is why the issue cache is keyed to the FOLLOW and not to the repository: one
 * member's failed fetch must never read as another member's empty list (A37).
 *
 * Three rules decide everything else:
 *
 *  - **Unassigned only.** An issue somebody is assigned to is not listed - somebody is already on
 *    it - and a pull request in GitHub's issue results is never an issue at all.
 *  - **A filter shows both numbers.** With a label filter on, a row says "N match, of M open",
 *    so a filter cannot hide how much it is hiding. A chosen label the last complete refresh did
 *    not see is FLAGGED as renamed or deleted, never reported as zero matches (A34).
 *  - **A failure is never an empty list.** A 5xx, a rate limit or a network failure leaves the
 *    last complete set exactly as it was and records the reason (A36). Only a complete refresh
 *    publishes: rows carry the marker of the refresh that wrote them, and the list reads the
 *    marker of the last COMPLETE one, so a half-read repository shows its previous answer rather
 *    than half of a new one.
 */

/** One page of a repository's open issues, as GitHub's issues endpoint pages them. */
const FOLLOWED_PAGE_SIZE = 100;
/** GitHub calls one tick may spend on followed repositories, on top of the chunk and the sweep. */
export const FOLLOWED_CALLS_PER_TICK = 3;
/** GitHub calls the follow itself may spend, so a member sees something without waiting a tick. */
const FOLLOWED_CALLS_ON_FOLLOW = 3;
/** D1 queries this feature may use in one tick. The tick's other work is measured (tech-spec). */
export const FOLLOWED_QUERY_ALLOWANCE = 6;
/** The most issues one page of Find work will list, across every followed repository. */
const MAX_LISTED_ISSUES = 300;
/** The most labels one repository's filter may carry. */
export const MAX_FILTER_LABELS = 10;
/** A refresh that was interrupted is retried after this long, not on every tick. */
const CONTINUE_AFTER_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** One followed repository as the API reads it. */
export interface FollowRow {
  id: string;
  user_id: string;
  repo_id: string;
  owner: string;
  name: string;
  labels: string[];
  status: "active" | "dropped";
  drop_reason: string | null;
  dropped_at: string | null;
  added_at: string;
  refreshing: number;
  refresh_page: number;
  refresh_generation: number;
  refresh_marker: string | null;
  complete_marker: string | null;
  refreshed_at: string | null;
  outcome: "never" | "ok" | "failed";
  reason: string | null;
  open_total: number;
  labels_seen: string[];
  pending_labels: string[];
}

export interface FollowedIssueRow {
  follow_id: string;
  number: number;
  title: string;
  labels: string;
  url: string;
  updated_at: string | null;
}

/** What one refresh step did. */
export interface RefreshResult {
  follow_id: string;
  outcome: "ok" | "failed" | "dropped" | "paging" | "skipped";
  calls: number;
  pages: number;
  issues: number;
  reason: string | null;
}

/**
 * A JSON list of labels from a stored column, read defensively.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function parseLabels(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
  } catch {
    return [];
  }
}

/**
 * A usable label filter from a request body, or the reason it is not one.
 *
 * Trimmed, empty entries dropped, duplicates removed without case ("Bug" and "bug" are one
 * label to GitHub), at most `MAX_FILTER_LABELS` of them, each at most 64 characters. Nothing
 * here decides what a label means: a member may name a label the repository does not carry,
 * which is exactly how the "this label is gone" flag becomes reachable honestly.
 * @param {unknown} value
 * @returns {{ ok: true, labels: string[] } | { ok: false, error: string }}
 */
function readLabelFilter(value: unknown): { ok: true; labels: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: "labels_required" };
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return { ok: false, error: "labels_required" };
    const label = entry.trim();
    if (label === "") continue;
    if (label.length > 64) return { ok: false, error: "label_too_long" };
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  if (labels.length > MAX_FILTER_LABELS) return { ok: false, error: "too_many_labels" };
  return { ok: true, labels };
}

/**
 * `owner/name`, the only repository spelling this feature accepts. The same shape a pod's repo
 * add accepts, and refused before any GitHub call so a bad input cannot spend a member's call.
 * @param {unknown} value
 * @returns {{ ok: true, owner: string, name: string } | { ok: false }}
 */
function readRepoName(value: unknown): { ok: true; owner: string; name: string } | { ok: false } {
  const full = typeof value === "string" ? value.trim() : "";
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(full);
  if (match === null || match.slice(1).some((part) => part === "." || part === "..")) return { ok: false };
  return { ok: true, owner: match[1] ?? "", name: match[2] ?? "" };
}

/** Every follow the caller has, oldest refresh first. Scoped to the caller, always. */
export async function followsFor(db: Db, userId: string, includeDropped = true): Promise<FollowRow[]> {
  const rows = (
    await db
      .prepare(
        "SELECT f.id AS id, f.user_id AS user_id, f.repo_id AS repo_id, r.owner AS owner, r.name AS name, f.labels AS labels, " +
          "f.status AS status, f.drop_reason AS drop_reason, f.dropped_at AS dropped_at, f.added_at AS added_at, " +
          "f.refreshing AS refreshing, f.refresh_page AS refresh_page, f.refresh_marker AS refresh_marker, " +
          "f.refresh_generation AS refresh_generation, f.complete_marker AS complete_marker, f.refreshed_at AS refreshed_at, f.outcome AS outcome, " +
          "f.reason AS reason, f.open_total AS open_total, f.labels_seen AS labels_seen, f.pending_labels AS pending_labels " +
          "FROM followed_repos f JOIN repos r ON r.id = f.repo_id " +
          `WHERE f.user_id = ?${includeDropped ? "" : " AND f.status = 'active'"} ` +
          "ORDER BY COALESCE(f.refreshed_at, '') ASC, f.added_at ASC, f.id ASC",
      )
      .bind(userId)
      .all<Record<string, unknown>>()
  ).results;
  return rows.map((row) => toFollowRow(row));
}

/** @param {Record<string, unknown>} row */
function toFollowRow(row: Record<string, unknown>): FollowRow {
  const status = row["status"] === "dropped" ? "dropped" : "active";
  const outcome = row["outcome"] === "ok" || row["outcome"] === "failed" ? row["outcome"] : "never";
  return {
    id: String(row["id"] ?? ""),
    user_id: String(row["user_id"] ?? ""),
    repo_id: String(row["repo_id"] ?? ""),
    owner: String(row["owner"] ?? ""),
    name: String(row["name"] ?? ""),
    labels: parseLabels(row["labels"]),
    status,
    drop_reason: typeof row["drop_reason"] === "string" ? row["drop_reason"] : null,
    dropped_at: typeof row["dropped_at"] === "string" ? row["dropped_at"] : null,
    added_at: String(row["added_at"] ?? ""),
    refreshing: Number(row["refreshing"] ?? 0),
    refresh_page: Number(row["refresh_page"] ?? 1),
    refresh_generation: Number(row["refresh_generation"] ?? 0),
    refresh_marker: typeof row["refresh_marker"] === "string" ? row["refresh_marker"] : null,
    complete_marker: typeof row["complete_marker"] === "string" ? row["complete_marker"] : null,
    refreshed_at: typeof row["refreshed_at"] === "string" ? row["refreshed_at"] : null,
    outcome,
    reason: typeof row["reason"] === "string" ? row["reason"] : null,
    open_total: Number(row["open_total"] ?? 0),
    labels_seen: parseLabels(row["labels_seen"]),
    pending_labels: parseLabels(row["pending_labels"]),
  };
}

/**
 * The per-repository numbers: how many unassigned open issues the last complete refresh saw, and
 * how many of them match that repository's own label filter.
 *
 * Both come from one query because both are about the same rows: the filter lives on the follow
 * row, so `json_each` reads the chosen labels from there and the issue's labels from the issue
 * row. Matching is without case, and it is "any one of the chosen labels", so a chosen label that
 * matches nothing cannot hide an issue that carries another.
 * @param {Db} db
 * @param {string} userId
 */
async function followCounts(
  db: Db,
  userId: string,
): Promise<Map<string, { open: number; matched: number }>> {
  const rows = (
    await db
      .prepare(
        "SELECT f.id AS follow_id, COUNT(i.number) AS open_count, " +
          "COALESCE(SUM(CASE WHEN EXISTS (" +
          "SELECT 1 FROM json_each(i.labels) il JOIN json_each(f.labels) fl ON LOWER(il.value) = LOWER(fl.value)" +
          ") THEN 1 ELSE 0 END), 0) AS matched_count " +
          "FROM followed_repos f " +
          "LEFT JOIN followed_issues i ON i.follow_id = f.id AND i.seen_marker = COALESCE(f.complete_marker, '') " +
          "WHERE f.user_id = ? AND f.status = 'active' GROUP BY f.id",
      )
      .bind(userId)
      .all<{ follow_id: string; open_count: number; matched_count: number }>()
  ).results;
  const counts = new Map<string, { open: number; matched: number }>();
  for (const row of rows) counts.set(row.follow_id, { open: Number(row.open_count), matched: Number(row.matched_count) });
  return counts;
}

/**
 * The issues Find work lists, across the caller's active follows, from the last COMPLETE refresh
 * of each, honouring each repository's own filter. One query; `MAX_LISTED_ISSUES` bounds it.
 * @param {Db} db
 * @param {string} userId
 */
async function listedIssues(db: Db, userId: string): Promise<FollowedIssueRow[]> {
  return (
    await db
      .prepare(
        "SELECT i.follow_id AS follow_id, i.number AS number, i.title AS title, i.labels AS labels, " +
          "i.url AS url, i.updated_at AS updated_at FROM followed_issues i " +
          "JOIN followed_repos f ON f.id = i.follow_id " +
          "WHERE f.user_id = ? AND f.status = 'active' AND i.seen_marker = COALESCE(f.complete_marker, '') " +
          "AND (json_array_length(f.labels) = 0 OR EXISTS (" +
          "SELECT 1 FROM json_each(i.labels) il JOIN json_each(f.labels) fl ON LOWER(il.value) = LOWER(fl.value))) " +
          "ORDER BY COALESCE(i.updated_at, '') DESC, f.id ASC, i.number ASC LIMIT ?",
      )
      .bind(userId, MAX_LISTED_ISSUES)
      .all<FollowedIssueRow>()
  ).results;
}

/** The sentence a repository row carries about its own filter (A34). */
export interface FollowFilterState {
  filter_on: boolean;
  /** Chosen labels the last complete refresh did not see on any open issue. */
  missing_labels: string[];
  /** True when EVERY chosen label is missing, so there is no honest match count to show. */
  label_missing: boolean;
  counts_display: string;
}

/**
 * The filter's own state, from the evidence the last complete refresh left (`labels_seen`).
 *
 * This is the rule the owner wrote down: a chosen label that no longer exists is FLAGGED, never
 * shown as zero matches. `labels_seen` is the labels carried by the repository's open issues at
 * the last complete refresh, and it is reset at the start of each refresh, so a label that has
 * gone cannot survive in it.
 * @param {FollowRow} follow
 * @param {{ open: number, matched: number }} counts
 * @returns {FollowFilterState}
 */
function filterState(follow: FollowRow, counts: { open: number; matched: number }): FollowFilterState {
  const filterOn = follow.labels.length > 0;
  // Only a COMPLETE refresh is evidence of what exists: before one, nothing has been read, so
  // nothing can be called missing and there is no count to show.
  const hasEvidence = follow.complete_marker !== null;
  const seen = new Set(follow.labels_seen.map((label) => label.toLowerCase()));
  const missingLabels = hasEvidence ? follow.labels.filter((label) => !seen.has(label.toLowerCase())) : [];
  const labelMissing = filterOn && missingLabels.length === follow.labels.length;
  let countsDisplay: string;
  if (!hasEvidence) countsDisplay = "Not counted yet";
  else if (!filterOn) countsDisplay = `${n(counts.open)} open`;
  else if (labelMissing) countsDisplay = "No match: this label is no longer on the repository";
  else countsDisplay = `${n(counts.matched)} match, of ${n(counts.open)} open`;
  return { filter_on: filterOn, missing_labels: missingLabels, label_missing: labelMissing, counts_display: countsDisplay };
}

/** The sentence the page shows about a repository's refresh (A35, A36). */
function refreshNote(follow: FollowRow, now: string): string {
  if (follow.status === "dropped") return `Dropped: ${follow.drop_reason ?? "this repository is no longer public"}.`;
  if (follow.outcome === "failed") {
    const reason = follow.reason === null || follow.reason === "" ? "GitHub did not answer" : follow.reason;
    return `Could not be refreshed: ${reason}. What is listed is the last set that was read.`;
  }
  if (follow.complete_marker === null) return "Not refreshed yet. Its issues arrive with the next refresh.";
  if (follow.refreshing === 1) return "Refreshing: the previous set is still shown until this one finishes.";
  const days = daysBetween(follow.refreshed_at ?? now, now);
  if (days <= 0) return "Refreshed today.";
  return `Refreshed ${countWithUnit(days, "day")} ago.`;
}

/** One follow row plus the numbers and sentences the page needs. */
export interface FollowView {
  id: string;
  full_name: string;
  labels: string[];
  filter_on: boolean;
  missing_labels: string[];
  label_missing: boolean;
  counts_display: string;
  open: number;
  open_display: string;
  matched: number;
  matched_display: string;
  outcome: "never" | "ok" | "failed";
  note: string;
  refreshed_day: string | null;
  added_day: string;
  /** The labels the last complete refresh saw on the repository's open issues. */
  available_labels: string[];
}

/**
 * The read model behind `GET /followed`: the caller's own follows with their numbers, plus the
 * issues Find work lists. Every value is computed here, so the page renders text it is given.
 * @param {Db} db
 * @param {string} userId
 */
async function followedView(db: Db, userId: string, now: string): Promise<{
  repos: FollowView[];
  dropped: { id: string; full_name: string; reason: string; when_day: string | null }[];
  issues: {
    follow_id: string;
    repo: string;
    number: number;
    title: string;
    labels: string[];
    url: string;
    updated_day: string | null;
  }[];
  total: number;
  total_display: string;
  repos_display: string;
  listed_display: string;
  truncated: boolean;
  any_filter: boolean;
  dropped_display: string;
}> {
  const [follows, counts, rows] = await Promise.all([followsFor(db, userId), followCounts(db, userId), listedIssues(db, userId)]);

  const repos: FollowView[] = [];
  const dropped: { id: string; full_name: string; reason: string; when_day: string | null }[] = [];
  let total = 0;

  for (const follow of follows) {
    const fullName = `${follow.owner}/${follow.name}`;
    if (follow.status === "dropped") {
      dropped.push({
        id: follow.id,
        full_name: fullName,
        reason: follow.drop_reason ?? "this repository is no longer public",
        when_day: follow.dropped_at === null ? null : follow.dropped_at.slice(0, 10),
      });
      continue;
    }
    const count = counts.get(follow.id) ?? { open: 0, matched: 0 };
    const state = filterState(follow, count);
    total += count.open;
    repos.push({
      id: follow.id,
      full_name: fullName,
      labels: follow.labels,
      filter_on: state.filter_on,
      missing_labels: state.missing_labels,
      label_missing: state.label_missing,
      counts_display: state.counts_display,
      open: count.open,
      open_display: n(count.open),
      matched: count.matched,
      matched_display: n(count.matched),
      outcome: follow.outcome,
      note: refreshNote(follow, now),
      refreshed_day: follow.refreshed_at === null ? null : follow.refreshed_at.slice(0, 10),
      added_day: follow.added_at.slice(0, 10),
      available_labels: follow.labels_seen,
    });
  }

  const byId = new Map(follows.map((follow) => [follow.id, `${follow.owner}/${follow.name}`]));
  const issues = rows.map((row) => ({
    follow_id: row.follow_id,
    repo: byId.get(row.follow_id) ?? "",
    number: Number(row.number),
    title: row.title,
    labels: parseLabels(row.labels),
    url: row.url,
    updated_day: typeof row.updated_at === "string" ? row.updated_at.slice(0, 10) : null,
  }));

  return {
    repos,
    dropped,
    issues,
    total,
    total_display: n(total),
    repos_display: n(repos.length),
    listed_display: n(issues.length),
    // A capped list says so rather than looking like the whole set.
    truncated: issues.length >= MAX_LISTED_ISSUES,
    any_filter: repos.some((repo) => repo.filter_on),
    dropped_display: n(dropped.length),
  };
}

/** GET /api/v1/followed - the caller's own follows, their numbers, and the issues to list. */
export async function followedGet(ctx: RouteContext): Promise<Response> {
  const view = await followedView(ctx.env.DB, ctx.member.id, ctx.now);
  return json(200, { you: ctx.member.login, ...view }, { "cache-control": "no-store" });
}

/**
 * Resolve a repository with the caller's OWN token and return its row id, creating it if the
 * instance has not seen it. Nothing about the caller's token or the raw GitHub answer travels
 * back: the route answers a sentence, and a private repository is refused because the ledger
 * reads public data only (D14).
 * @param {Env} env
 * @param {Member} member
 * @param {string} owner
 * @param {string} name
 */
async function resolveRepo(
  env: Env,
  member: Member,
  owner: string,
  name: string,
): Promise<{ ok: true; repoId: string } | { ok: false; status: number; error: string }> {
  const stored = await readMemberToken(env, env.DB, member.id);
  if (stored === null || stored.status !== "valid" || stored.token === "") {
    return { ok: false, status: 409, error: "github_not_connected" };
  }

  const client = createGithubClient({
    base: githubApiBase(env),
    token: stored.token,
    budget: newBudget(1),
  });

  let body: unknown;
  try {
    const response = await client.get(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`);
    body = response.body;
  } catch (error) {
    if (error instanceof GithubRequestError && error.status === 404) return { ok: false, status: 404, error: "repo_not_found" };
    if (error instanceof GithubUnauthorizedError) return { ok: false, status: 409, error: "github_not_connected" };
    // A token with no permissions reads public data; anything else is a refusal, and a rate
    // limit is "try again later" rather than a statement about the repository.
    if (error instanceof GithubRateLimitedError || error instanceof BudgetExhaustedError) {
      return { ok: false, status: 429, error: "github_busy" };
    }
    return { ok: false, status: 502, error: "github_unavailable" };
  }

  const repo = (typeof body === "object" && body !== null ? body : {}) as { id?: unknown; private?: unknown };
  if (repo.private === true) return { ok: false, status: 409, error: "private_repo" };
  if (repo.private !== false || typeof repo.id !== "number" || !Number.isSafeInteger(repo.id) || repo.id <= 0) {
    return { ok: false, status: 502, error: "github_unavailable" };
  }

  const existing = await env.DB.prepare("SELECT id FROM repos WHERE LOWER(owner) = LOWER(?) AND LOWER(name) = LOWER(?)")
    .bind(owner, name)
    .first<{ id: string }>();
  if (existing !== null) return { ok: true, repoId: existing.id };

  // Keyed on GitHub's numeric repo id, as the data model says, so a rename or a transfer updates
  // one row instead of making a second repository with a second set of issues.
  const repoId = String(repo.id);
  await env.DB.prepare("INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(id) DO NOTHING")
    .bind(repoId, owner, name, new Date().toISOString())
    .run();
  return { ok: true, repoId };
}

/**
 * POST /api/v1/followed - follow a public repository by `owner/name`.
 *
 * The repository is resolved with the member's own token (A32), the row is created for the
 * caller alone (A31), and a first look is taken straight away so the member is not looking at an
 * empty list until the next tick. Following a repository that is already followed is not an
 * error: it answers with the existing row, and it revives one that was dropped.
 */
export async function followedPost(ctx: RouteContext): Promise<Response> {
  let body: { repo?: unknown };
  try {
    body = (await ctx.request.json()) as { repo?: unknown } ?? {};
  } catch {
    return jsonError(400, "invalid_body");
  }

  const name = readRepoName(body.repo);
  if (!name.ok) return jsonError(400, "repo_required");

  const resolved = await resolveRepo(ctx.env, ctx.member, name.owner, name.name);
  if (!resolved.ok) return jsonError(resolved.status, resolved.error);

  const existing = await ctx.env.DB.prepare(
    "SELECT id, status FROM followed_repos WHERE user_id = ? AND repo_id = ?",
  )
    .bind(ctx.member.id, resolved.repoId)
    .first<{ id: string; status: string }>();

  let followId: string;
  let created = false;
  if (existing === null) {
    followId = crypto.randomUUID();
    const inserted = await ctx.env.DB.prepare(
      "INSERT INTO followed_repos (id, user_id, repo_id, labels, added_at) VALUES (?, ?, ?, '[]', ?) " +
        "ON CONFLICT(user_id, repo_id) DO NOTHING",
    ).bind(followId, ctx.member.id, resolved.repoId, ctx.now).run();
    created = affectedRows(inserted) === 1;
    if (!created) {
      const winner = await ctx.env.DB.prepare("SELECT id FROM followed_repos WHERE user_id = ? AND repo_id = ?")
        .bind(ctx.member.id, resolved.repoId).first<{ id: string }>();
      if (winner === null) return jsonError(409, "follow_changed");
      followId = winner.id;
    }
  } else {
    followId = existing.id;
    if (existing.status === "dropped") {
      // GitHub has just answered that it is public again: the row comes back, and its label
      // filter is left exactly as the member set it.
      await ctx.env.DB.prepare(
        "UPDATE followed_repos SET status = 'active', drop_reason = NULL, dropped_at = NULL, " +
          "refreshed_at = NULL, outcome = 'never', reason = NULL, refreshing = 0, refresh_page = 1 " +
          "WHERE id = ? AND user_id = ? AND status = 'dropped'",
      )
        .bind(followId, ctx.member.id)
        .run();
    }
  }

  // The first look, in this request, with the member's own token and its own small budget.
  const follow = (await followsFor(ctx.env.DB, ctx.member.id)).find((row) => row.id === followId);
  let firstLook: RefreshResult | null = null;
  if (follow !== undefined && (created || existing?.status === "dropped")) {
    const stored = await readMemberToken(ctx.env, ctx.env.DB, ctx.member.id);
    if (stored !== null && stored.status === "valid" && stored.token !== "") {
      firstLook = await refreshFollow(ctx.env, {
        follow,
        token: stored.token,
        now: ctx.now,
        callBudget: FOLLOWED_CALLS_ON_FOLLOW,
      });
    }
  }

  return json(
    created ? 201 : 200,
    {
      id: followId,
      full_name: `${name.owner}/${name.name}`,
      created,
      outcome: firstLook === null ? "pending" : firstLook.outcome,
      note:
        firstLook === null
          ? "Followed. Its open issues arrive with the next refresh."
          : firstLook.outcome === "ok"
            ? "Followed, and its open issues are listed."
            : firstLook.outcome === "failed"
              ? `Followed, but GitHub could not be read: ${firstLook.reason ?? "no reason given"}. The next refresh will try again.`
              : firstLook.outcome === "dropped"
                ? `Followed, but GitHub does not answer for it: ${firstLook.reason ?? "no reason given"}.`
                : "Followed. Its issues are still being read.",
    },
    { "cache-control": "no-store" },
  );
}

/**
 * DELETE /api/v1/followed?id=… - unfollow, and drop the issues cached for it.
 *
 * One of the caller's own follows, or 404: an id that belongs to somebody else must not be
 * probeable, so it answers exactly as an unknown id does (A31).
 */
export async function followedDelete(ctx: RouteContext): Promise<Response> {
  const followId = (ctx.url.searchParams.get("id") ?? "").trim();
  if (followId === "") return jsonError(400, "id_required");

  const row = await ctx.env.DB.prepare("SELECT id FROM followed_repos WHERE id = ? AND user_id = ?")
    .bind(followId, ctx.member.id)
    .first<{ id: string }>();
  if (row === null) return jsonError(404, "not_found");

  await ctx.env.DB.batch([
    ctx.env.DB.prepare("DELETE FROM followed_issues WHERE follow_id = ?").bind(followId),
    ctx.env.DB.prepare("DELETE FROM followed_repos WHERE id = ? AND user_id = ?").bind(followId, ctx.member.id),
  ]);

  return json(200, { removed: followId }, { "cache-control": "no-store" });
}

/**
 * PUT /api/v1/followed/:id/labels - set (or clear) one repository's label filter.
 *
 * Writes the caller's own row only. Clearing it is `{"labels": []}`, which is the default the
 * column starts at, so "off" is a value and not the absence of a feature.
 */
export async function followedLabels(ctx: RouteContext): Promise<Response> {
  const followId = ctx.params["id"] ?? "";
  const row = await ctx.env.DB.prepare("SELECT id FROM followed_repos WHERE id = ? AND user_id = ?")
    .bind(followId, ctx.member.id)
    .first<{ id: string }>();
  if (row === null) return jsonError(404, "not_found");

  let body: { labels?: unknown };
  try {
    body = (await ctx.request.json()) as { labels?: unknown } ?? {};
  } catch {
    return jsonError(400, "invalid_body");
  }

  const filter = readLabelFilter(body.labels);
  if (!filter.ok) return jsonError(400, filter.error);

  await ctx.env.DB.prepare("UPDATE followed_repos SET labels = ? WHERE id = ? AND user_id = ?")
    .bind(JSON.stringify(filter.labels), followId, ctx.member.id)
    .run();

  return json(200, { id: followId, labels: filter.labels }, { "cache-control": "no-store" });
}

/** One issue as a refresh received it, before it is decided whether to store it. */
interface FetchedIssue {
  number: number;
  title: string;
  labels: string[];
  url: string;
  updatedAt: string | null;
  assigned: boolean;
}

/**
 * One page of a repository's open issues. A pull request in the answer is not an issue, and an
 * issue with an assignee is kept only for its labels: it is evidence a label still exists, and
 * it is never listed.
 * @param {unknown} body
 * @returns {FetchedIssue[]}
 */
function readIssuePage(body: unknown): FetchedIssue[] {
  if (!Array.isArray(body)) return [];
  const issues: FetchedIssue[] = [];
  for (const entry of body as Record<string, unknown>[]) {
    if (typeof entry !== "object" || entry === null) continue;
    // GitHub's issue endpoints include pull requests; an entry with `pull_request` is not an issue.
    if (entry["pull_request"] !== undefined && entry["pull_request"] !== null) continue;
    const number = typeof entry["number"] === "number" ? entry["number"] : Number.NaN;
    const title = typeof entry["title"] === "string" ? entry["title"] : "";
    const url = typeof entry["html_url"] === "string" ? entry["html_url"] : "";
    if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+$/.test(url)) {
      throw new Error("GitHub returned an invalid issue link");
    }
    if (!Number.isFinite(number) || title === "" || url === "") continue;
    const labels = Array.isArray(entry["labels"])
      ? (entry["labels"] as unknown[]).map((label) =>
          typeof label === "string" ? label : String((label as { name?: unknown } | null)?.name ?? ""),
        ).filter((label) => label !== "")
      : [];
    const assignees = Array.isArray(entry["assignees"]) ? (entry["assignees"] as unknown[]) : [];
    const assignee = entry["assignee"] ?? null;
    issues.push({
      number,
      title,
      labels,
      url,
      updatedAt: typeof entry["updated_at"] === "string" ? entry["updated_at"] : null,
      assigned: assignees.length > 0 || (assignee !== null && assignee !== undefined),
    });
  }
  return issues;
}

/**
 * Take one step of a followed repository's refresh.
 *
 * One step is at most `callBudget` GitHub calls and reads page after page from `refresh_page`,
 * so a repository bigger than a tick continues on the next one. Nothing is published until the
 * last page arrives: every row carries this refresh's marker, and the follow's `complete_marker`
 * moves only when the set is whole. A failure keeps the previous set and records why; a 404 or a
 * 403 means the repository is not public any more and drops it with that reason (A35, A36).
 * @param {Env} env
 * @param {{ follow: FollowRow, token: string, now: string, callBudget: number }} input
 * @returns {Promise<RefreshResult>}
 */
export async function refreshFollow(
  env: Env,
  input: { follow: FollowRow; token: string; now: string; callBudget: number },
): Promise<RefreshResult> {
  const follow = input.follow;
  const result: RefreshResult = { follow_id: follow.id, outcome: "skipped", calls: 0, pages: 0, issues: 0, reason: null };
  if (follow.status !== "active") return result;

  const client = createGithubClient({
    base: githubApiBase(env),
    token: input.token,
    budget: newBudget(Math.max(0, input.callBudget)),
    retries: 0,
  });

  // A refresh already under way continues with its own marker, its page pointer and the labels it
  // has seen so far; a new one starts clean, so a label that has gone cannot linger in the
  // evidence that decides whether it still exists.
  const continuing = follow.refreshing === 1 && follow.refresh_marker !== null;
  const marker = continuing ? (follow.refresh_marker as string) : crypto.randomUUID();
  // A negative cursor walks the catalogue after the issue pages. Keep catalogue and
  // issue snapshots private to this refresh until the last catalogue page succeeds.
  let page = continuing ? follow.refresh_page : 1;
  const displayLabels = new Set(continuing ? follow.pending_labels : []);

  let generation = follow.refresh_generation;
  const current = "id = ? AND user_id = ? AND refresh_generation = ? AND status = 'active'";
  const ownsGeneration = `EXISTS (SELECT 1 FROM followed_repos WHERE ${current})`;
  const expected = () => [follow.id, follow.user_id, generation] as const;
  // Each write in this batch is conditional on the same snapshot; the final write
  // advances that generation. Discard stale work instead of touching a newer cache.
  async function commitPage(statements: DbStatement[]): Promise<boolean> {
    const writes = await env.DB.batch(statements);
    if (!Array.isArray(writes) || affectedRows(writes.at(-1)) !== 1) return false;
    generation += 1;
    return true;
  }

  while (result.calls < client.budget.limit) {
    let pageIssues: FetchedIssue[];
    let lastPage: boolean;
    try {
      const resource = page > 0 ? "issues" : "labels";
      const response = await client.get(
        `/repos/${encodeURIComponent(follow.owner)}/${encodeURIComponent(follow.name)}/${resource}` +
          `?${page > 0 ? "state=open&" : ""}per_page=${FOLLOWED_PAGE_SIZE}&page=${Math.abs(page)}`,
      );
      if (!Array.isArray(response.body)) throw new Error("GitHub did not return a list");
      lastPage = response.nextUrl === null && response.body.length < FOLLOWED_PAGE_SIZE;
      if (page > 0) {
        pageIssues = readIssuePage(response.body);
      } else {
        pageIssues = [];
        for (const label of response.body) {
          if (typeof label?.name !== "string") throw new Error("GitHub returned an invalid label");
          displayLabels.add(label.name);
        }
      }
      result.calls = client.calls();
    } catch (error) {
      result.calls = client.calls();
      const status = error instanceof GithubRequestError ? error.status : 0;
      if (status === 404 || status === 403) {
        // Not public any more, or no longer visible to this connection: the follow is dropped
        // with the reason and the issues cached for it go, exactly as a pod repo is treated.
        const dropped = await commitPage([
          env.DB.prepare(`DELETE FROM followed_issues WHERE follow_id = ? AND ${ownsGeneration}`)
            .bind(follow.id, ...expected()),
          env.DB.prepare("UPDATE followed_repos SET status = 'dropped', drop_reason = ?, dropped_at = ?, " +
            "refreshing = 0, refresh_page = 1, refresh_marker = NULL, refreshed_at = ?, outcome = 'failed', reason = ?, " +
            `refresh_generation = refresh_generation + 1 WHERE ${current}`).bind(
            `GitHub answered ${status}: this repository is not public any more, or it no longer exists`,
            input.now, input.now, `GitHub answered ${status}`, ...expected(),
          ),
        ]);
        if (!dropped) return { ...result, outcome: "skipped" };
        result.outcome = "dropped";
        result.reason = `GitHub answered ${status}`;
        return result;
      }

      const reason =
        error instanceof GithubRateLimitedError
          ? "GitHub's rate limit was reached"
          : error instanceof BudgetExhaustedError
            ? "the call budget ran out"
            : error instanceof GithubUnauthorizedError
              ? "GitHub refused the connection"
              : error instanceof Error
                ? error.message
                : String(error);
      if (error instanceof BudgetExhaustedError) {
        result.outcome = "paging";
        return result;
      }
      // The last complete set stays. A failure starts a fresh snapshot on the next daily attempt.
      const failed = await env.DB.prepare(
        "UPDATE followed_repos SET refreshed_at = ?, outcome = 'failed', reason = ?, " +
          "refreshing = 0, refresh_page = 1, refresh_marker = NULL, pending_labels = '[]', " +
          `refresh_generation = refresh_generation + 1 WHERE ${current}`,
      ).bind(input.now, reason, ...expected()).run();
      if (affectedRows(failed) !== 1) return { ...result, outcome: "skipped" };
      result.outcome = "failed";
      result.reason = reason;
      return result;
    }

    const stored = pageIssues.filter((issue) => !issue.assigned);
    const statements: DbStatement[] = [];
    if (page === 1) {
      statements.push(env.DB.prepare(
        `DELETE FROM followed_issues WHERE follow_id = ? AND seen_marker <> COALESCE(?, '') AND ${ownsGeneration}`,
      ).bind(follow.id, follow.complete_marker, ...expected()));
    }
    for (const issue of stored) {
      statements.push(
        env.DB.prepare(
          "INSERT INTO followed_issues (follow_id, number, title, labels, url, updated_at, seen_at, seen_marker) " +
            `SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${ownsGeneration} ` +
            "ON CONFLICT(follow_id, seen_marker, number) DO UPDATE SET title = excluded.title, " +
            "labels = excluded.labels, url = excluded.url, updated_at = excluded.updated_at, " +
            "seen_at = excluded.seen_at, seen_marker = excluded.seen_marker",
        ).bind(
          follow.id,
          issue.number,
          issue.title,
          JSON.stringify(issue.labels),
          issue.url,
          issue.updatedAt,
          input.now,
          marker,
          ...expected(),
        ),
      );
    }
    result.pages += 1;
    result.issues += stored.length;

    const labelsJson = JSON.stringify([...displayLabels]);


    if (lastPage && page < 0) {
      // The whole set is in: count what this refresh saw, drop what it did not, and publish.
      const counted = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM followed_issues WHERE follow_id = ? AND seen_marker = ?",
      )
        .bind(follow.id, marker)
        .first<{ n: number }>();
      const total = Number(counted?.n ?? 0);
      statements.push(
        env.DB.prepare(`DELETE FROM followed_issues WHERE follow_id = ? AND seen_marker <> ? AND ${ownsGeneration}`)
          .bind(follow.id, marker, ...expected()),
      );
      statements.push(
        env.DB.prepare(
          "UPDATE followed_repos SET refreshing = 0, refresh_page = 1, refresh_marker = NULL, complete_marker = ?, " +
            "refreshed_at = ?, outcome = 'ok', reason = NULL, open_total = ?, labels_seen = ?, pending_labels = '[]', " +
            `refresh_generation = refresh_generation + 1 WHERE ${current}`,
        ).bind(marker, input.now, total, labelsJson, ...expected()),
      );
      if (!await commitPage(statements)) return { ...result, outcome: "skipped" };
      result.outcome = "ok";
      return result;
    }

    // More pages to come: the rows are kept under this marker (invisible until complete) and the
    // pointer moves, so the next tick continues rather than starting again.
    const nextPage = page < 0 ? page - 1 : lastPage ? -1 : page + 1;
    statements.push(
      env.DB.prepare(
        "UPDATE followed_repos SET refreshing = 1, refresh_page = ?, refresh_marker = ?, pending_labels = ?, " +
          `refresh_generation = refresh_generation + 1 WHERE ${current}`,
      ).bind(nextPage, marker, labelsJson, ...expected()),
    );
    if (!await commitPage(statements)) return { ...result, outcome: "skipped" };
    page = nextPage;
    result.outcome = "paging";
    if (result.calls >= client.budget.limit) return result;
  }

  result.outcome = result.outcome === "skipped" ? "paging" : result.outcome;
  return result;
}

/**
 * The followed repository the tick should refresh for this member, if any.
 *
 * The order is the fairness rule: anything already half-read finishes first (it has the work in
 * hand), then the repository that has waited longest, with a repository that has never been read
 * ahead of all of them.
 * @param {Db} db
 * @param {string} userId
 * @param {string} now
 * @returns {Promise<FollowRow | null>}
 */
export async function dueFollow(db: Db, userId: string, now: string): Promise<FollowRow | null> {
  const dayAgo = new Date(Date.parse(now) - DAY_MS).toISOString();
  const hourAgo = new Date(Date.parse(now) - CONTINUE_AFTER_MS).toISOString();
  const row = await db
    .prepare(
      "SELECT f.id AS id, f.user_id AS user_id, f.repo_id AS repo_id, r.owner AS owner, r.name AS name, " +
        "f.labels AS labels, f.status AS status, f.drop_reason AS drop_reason, f.dropped_at AS dropped_at, " +
        "f.added_at AS added_at, f.refreshing AS refreshing, f.refresh_page AS refresh_page, " +
        "f.refresh_marker AS refresh_marker, f.refresh_generation AS refresh_generation, f.complete_marker AS complete_marker, f.refreshed_at AS refreshed_at, " +
        "f.outcome AS outcome, f.reason AS reason, f.open_total AS open_total, f.labels_seen AS labels_seen, f.pending_labels AS pending_labels " +
        "FROM followed_repos f JOIN repos r ON r.id = f.repo_id " +
        "WHERE f.user_id = ? AND f.status = 'active' AND (" +
        "(f.refreshing = 1 AND (f.refreshed_at IS NULL OR f.refreshed_at <= ?)) " +
        "OR (f.refreshing = 0 AND (f.refreshed_at IS NULL OR f.refreshed_at <= ?))) " +
        "ORDER BY CASE WHEN f.refreshing = 1 THEN 0 ELSE 1 END, COALESCE(f.refreshed_at, '') ASC, f.added_at ASC, f.id ASC " +
        "LIMIT 1",
    )
    .bind(userId, hourAgo, dayAgo)
    .first<Record<string, unknown>>();
  if (row === null) return null;
  return toFollowRow(row);
}

/**
 * The tick's entry point: refresh one due followed repository for this member, inside a budget
 * the caller has already checked there is room for.
 * @param {Env} env
 * @param {Member} member
 * @param {{ token: string, now: string, callBudget?: number }} input
 * @returns {Promise<RefreshResult | null>} null when there is nothing due
 */
export async function refreshFollowedForMember(
  env: Env,
  member: Member,
  input: { token: string; now: string; callBudget?: number },
): Promise<RefreshResult | null> {
  const follow = await dueFollow(env.DB, member.id, input.now);
  if (follow === null) return null;
  return refreshFollow(env, {
    follow,
    token: input.token,
    now: input.now,
    callBudget: input.callBudget ?? FOLLOWED_CALLS_PER_TICK,
  });
}