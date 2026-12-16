import { json, jsonError } from "./http.ts";
import type { RouteContext } from "./routes.ts";
import { n, nDate, timeUtc } from "./format.ts";
import { podFor, WEIGHT_FIRST_TIME, WEIGHT_LESSON, WEIGHT_MERGED } from "./spaces.ts";

/**
 * FEAT-AML (AML-3, AML-4, AML-5): the pod's timeline.
 *
 * One feed of what the pod did, newest first, read from what is already stored - no new table,
 * no new write path. Each event is one row of a UNION over the five existing sources:
 *
 *   pull_requests         opened, merged (with whether it scored and a first try), closed
 *   pr_events             reviewed -> review (approved or commented), changes_requested -> changes
 *   claims                claimed
 *   rotation_turns        a turn taken (accepted or completed), at its acceptance time
 *   pod_review_requests   done, at the moment the reviewer finished it
 *
 * The rules the query keeps:
 *  - **Only members who share** (D22): every source joins space_members and sharing_prefs, so a
 *    member who has not opted in appears in no event, and neither does work on their pull request.
 *  - **Bots never appear** (actor_is_bot = 0), and a member's own review of their own pull request
 *    is not a "review received".
 *  - **History stops at 90 days**: the read is bounded on both sides, so the table indexes on the
 *    time column are a range SEARCH and a page never looks further back than the window.
 *  - **Cursor paging**: the cursor is the time and id of the last event shown. `LIMIT 26` tells the
 *    route whether an older page exists and the page returns at most 25; page 10 runs the same
 *    query as page 1 and never scans the earlier pages.
 *  - **"of y" is one COUNT** over the same 90 days, the same filters and no cursor.
 */

/** How many events a page holds (AML-4). */
export const ACTIVITY_PAGE_SIZE = 25;
/** How far back the timeline reaches (AML-4). */
export const ACTIVITY_WINDOW_DAYS = 90;
/** The eight kinds, in the order the chips group them (AML-3). */
export const EVENT_KIND_GROUPS: { key: string; kinds: string[] }[] = [
  { key: "work", kinds: ["opened", "merged", "closed", "changes", "review"] },
  { key: "pod", kinds: ["podreview"] },
  { key: "claims", kinds: ["claim"] },
  { key: "turns", kinds: ["turn"] },
];
export const EVENT_KINDS: string[] = EVENT_KIND_GROUPS.flatMap((group) => group.kinds);

export interface EventFilters {
  kinds: string[];
  member: string | null;
  project: string | null;
}

/**
 * Turn the `kinds` query value into the list of event kinds it names. A value may name a chip
 * group (`work`, `pod`, `claims`, `turns`) or an individual kind. Absent (null) means all.
 * @param {string | null} raw
 * @returns {string[]}
 */
export function resolveKinds(raw: string | null): string[] {
  if (raw === null || raw.trim() === "") return [...EVENT_KINDS];
  const wanted = new Set<string>();
  for (const token of raw.split(",").map((part) => part.trim().toLowerCase()).filter((part) => part !== "")) {
    const group = EVENT_KIND_GROUPS.find((entry) => entry.key === token);
    if (group !== undefined) {
      for (const kind of group.kinds) wanted.add(kind);
    } else if (EVENT_KINDS.includes(token)) {
      wanted.add(token);
    }
  }
  return EVENT_KINDS.filter((kind) => wanted.has(kind));
}

/**
 * The cursor a page returns: the time and id of its last event, joined by a bar. The time comes
 * first because an ISO timestamp never contains one.
 * @param {string} at
 * @param {string} id
 * @returns {string}
 */
export function encodeCursor(at: string, id: string): string {
  return `${at}|${id}`;
}

/**
 * Read a cursor back. A cursor with no time of day, or not an ISO instant, is refused rather than
 * compared as text (the same rule FIX-PAGES' FP-5 keeps on the alerts cursor).
 * @param {string} raw
 * @returns {{ at: string, id: string } | null}
 */
export function decodeCursor(raw: string): { at: string; id: string } | null {
  const cut = raw.indexOf("|");
  if (cut <= 0) return null;
  const at = raw.slice(0, cut);
  const id = raw.slice(cut + 1);
  if (id === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(at)) return null;
  if (Number.isNaN(Date.parse(at))) return null;
  return { at, id };
}

/**
 * The UNION ALL over the five stored sources. Built here, with its parameters in SQL order, so
 * the route and the EXPLAIN QUERY PLAN test read exactly the same statement.
 * @param {{ spaceId: string, windowStart: string, windowEnd: string }} input
 * @returns {{ sql: string, params: unknown[] }}
 */
export function activityEventsUnion(input: { spaceId: string; windowStart: string; windowEnd: string }): { sql: string; params: unknown[] } {
  const { spaceId, windowStart, windowEnd } = input;
  const params: unknown[] = [];
  const parts: string[] = [];

  const sharePr =
    "JOIN users u ON u.id = p.user_id " +
    "JOIN repos r ON r.id = p.repo_id " +
    "JOIN space_members m ON m.user_id = p.user_id AND m.space_id = ? " +
    "JOIN sharing_prefs sp ON sp.user_id = p.user_id AND sp.space_id = m.space_id AND sp.share_activity = 1 ";

  // 1-3. the pull request's life: opened, merged (with what it scored) and closed. The three are
  // one branch of the union, unpivoted over a three-row constant table, so the whole statement has
  // five compound terms (D1 allows five; seven is "too many terms in compound SELECT").
  parts.push(
    "SELECT CASE ev.which WHEN 0 THEN 'pr-opened:' WHEN 1 THEN 'pr-merged:' ELSE 'pr-closed:' END || p.id AS id, " +
      "ev.event_kind AS kind, " +
      "CASE ev.which WHEN 0 THEN p.opened_at WHEN 1 THEN p.merged_at ELSE p.closed_at END AS at, " +
      "u.login AS login, r.owner || '/' || r.name AS repo, p.number AS number, p.title AS title, " +
      "CASE WHEN ev.which = 1 AND p.reached_review = 1 AND (SELECT COUNT(*) FROM review_rounds rr WHERE rr.pr_id = p.id) = 0 " +
      "AND LOWER(r.owner) <> LOWER(u.login) THEN 1 ELSE 0 END AS first_time, " +
      "CASE WHEN ev.which = 1 AND LOWER(r.owner) = LOWER(u.login) THEN 1 ELSE 0 END AS own_repo " +
      "FROM pull_requests p " +
      sharePr +
      "CROSS JOIN (SELECT 0 AS which, 'opened' AS event_kind UNION ALL SELECT 1, 'merged' UNION ALL SELECT 2, 'closed') ev " +
      "WHERE p.confirmed = 1 " +
      "AND ((ev.which = 0) OR (ev.which = 1 AND p.state = 'merged' AND p.merged_at IS NOT NULL) " +
      "OR (ev.which = 2 AND p.state = 'closed' AND p.closed_at IS NOT NULL)) " +
      "AND CASE ev.which WHEN 0 THEN p.opened_at WHEN 1 THEN p.merged_at ELSE p.closed_at END >= ? " +
      "AND CASE ev.which WHEN 0 THEN p.opened_at WHEN 1 THEN p.merged_at ELSE p.closed_at END <= ?",
  );
  params.push(spaceId, windowStart, windowEnd);

  // 4. reviews received and changes asked (never bots, never the author's own review)
  parts.push(
    "SELECT 'ev:' || e.github_event_id AS id, " +
      "CASE WHEN e.review_state = 'changes_requested' THEN 'changes' ELSE 'review' END AS kind, " +
      "e.at AS at, u.login AS login, r.owner || '/' || r.name AS repo, p.number AS number, p.title AS title, " +
      "0 AS first_time, 0 AS own_repo " +
      "FROM pr_events e " +
      "JOIN pull_requests p ON p.id = e.pr_id " +
      sharePr +
      "WHERE p.confirmed = 1 AND e.type = 'reviewed' " +
      "AND e.review_state IN ('changes_requested', 'approved', 'commented') " +
      "AND e.actor_is_bot = 0 " +
      "AND (e.actor_login = '' OR LOWER(e.actor_login) <> LOWER(u.login)) " +
      "AND e.at >= ? AND e.at <= ?",
  );
  params.push(spaceId, windowStart, windowEnd);

  // 5. claims
  parts.push(
    "SELECT 'claim:' || c.id AS id, 'claim' AS kind, c.claimed_at AS at, u.login AS login, " +
      "r.owner || '/' || r.name AS repo, c.issue_number AS number, " +
      "COALESCE(oi.title, pr.title, 'Issue #' || c.issue_number) AS title, " +
      "0 AS first_time, 0 AS own_repo " +
      "FROM claims c " +
      "JOIN users u ON u.id = c.user_id " +
      "JOIN repos r ON r.id = c.repo_id " +
      "LEFT JOIN open_issues oi ON oi.repo_id = c.repo_id AND oi.number = c.issue_number " +
      "LEFT JOIN pull_requests pr ON pr.id = c.pr_id " +
      "JOIN space_members m ON m.user_id = c.user_id AND m.space_id = c.space_id " +
      "JOIN sharing_prefs sp ON sp.user_id = c.user_id AND sp.space_id = c.space_id AND sp.share_activity = 1 " +
      "WHERE c.space_id = ? AND c.claimed_at >= ? AND c.claimed_at <= ?",
  );
  params.push(spaceId, windowStart, windowEnd);

  // 6. a rotation turn taken (accepted, or completed after being accepted). A turn can be offered
  // up to 28 days before it is accepted, so the offered_at bound reaches back that far and the
  // outer window filter on `at` settles the exact slice.
  const turnFloor = new Date(Date.parse(windowStart) - 28 * 86_400_000).toISOString();
  parts.push(
    "SELECT 'turn:' || t.id AS id, 'turn' AS kind, COALESCE(x.accepted_at, t.offered_at) AS at, u.login AS login, " +
      "r.owner || '/' || r.name AS repo, COALESCE(c.issue_number, pr.number, 0) AS number, " +
      "COALESCE(oi.title, pr.title, 'Rotation turn') AS title, " +
      "0 AS first_time, 0 AS own_repo " +
      "FROM rotation_turns t " +
      "JOIN users u ON u.id = t.user_id " +
      "JOIN repos r ON r.id = t.repo_id " +
      "LEFT JOIN rotation_turn_extra x ON x.turn_id = t.id " +
      "LEFT JOIN claims c ON c.id = t.claim_id " +
      "LEFT JOIN open_issues oi ON oi.repo_id = t.repo_id AND oi.number = c.issue_number " +
      "LEFT JOIN pull_requests pr ON pr.id = c.pr_id " +
      "JOIN space_members m ON m.user_id = t.user_id AND m.space_id = t.space_id " +
      "JOIN sharing_prefs sp ON sp.user_id = t.user_id AND sp.space_id = t.space_id AND sp.share_activity = 1 " +
      "WHERE t.space_id = ? AND t.state IN ('accepted', 'completed') AND t.offered_at >= ? AND t.offered_at <= ?",
  );
  params.push(spaceId, turnFloor, windowEnd);

  // 7. a pod review finished: the reviewer is the person who did it, and both the reviewer and the
  // requester must still share, so a non-sharing member's pull request is never named.
  parts.push(
    "SELECT 'req:' || q.id AS id, 'podreview' AS kind, q.done_at AS at, u.login AS login, " +
      "r.owner || '/' || r.name AS repo, p.number AS number, p.title AS title, " +
      "0 AS first_time, 0 AS own_repo " +
      "FROM pod_review_requests q " +
      "JOIN users u ON u.id = q.reviewer_id " +
      "JOIN pull_requests p ON p.id = q.pr_id " +
      "JOIN repos r ON r.id = p.repo_id " +
      "JOIN space_members m ON m.user_id = q.reviewer_id AND m.space_id = q.space_id " +
      "JOIN sharing_prefs sp ON sp.user_id = q.reviewer_id AND sp.space_id = q.space_id AND sp.share_activity = 1 " +
      "JOIN space_members rm ON rm.user_id = q.requester_id AND rm.space_id = q.space_id " +
      "JOIN sharing_prefs rsp ON rsp.user_id = q.requester_id AND rsp.space_id = q.space_id AND rsp.share_activity = 1 " +
      "WHERE q.space_id = ? AND q.state = 'done' AND q.done_at IS NOT NULL " +
      "AND q.done_at >= ? AND q.done_at <= ?",
  );
  params.push(spaceId, windowStart, windowEnd);

  return { sql: parts.join(" UNION ALL "), params };
}

/**
 * Wrap the union in the outer window, the filters and (for a page) the cursor and LIMIT.
 * @param {{ spaceId: string, windowStart: string, windowEnd: string, filters: EventFilters, cursor?: { at: string, id: string } | null, limit?: number }} input
 * @returns {{ sql: string, params: unknown[] }}
 */
export function activityEventsQuery(input: {
  spaceId: string;
  windowStart: string;
  windowEnd: string;
  filters: EventFilters;
  cursor?: { at: string; id: string } | null;
  limit?: number;
}): { sql: string; params: unknown[] } {
  const union = activityEventsUnion(input);
  const params = [...union.params];
  const where = ["e.at >= ?", "e.at <= ?"];
  params.push(input.windowStart, input.windowEnd);

  if (input.filters.kinds.length === 0) {
    // No kind at all matches nothing: never build an empty IN () list (a SQL syntax error).
    where.push("1 = 0");
  } else if (input.filters.kinds.length !== EVENT_KINDS.length) {
    where.push(`e.kind IN (${input.filters.kinds.map(() => "?").join(", ")})`);
    params.push(...input.filters.kinds);
  }
  if (input.filters.member !== null) {
    where.push("LOWER(e.login) = LOWER(?)");
    params.push(input.filters.member);
  }
  if (input.filters.project !== null) {
    where.push("LOWER(e.repo) = LOWER(?)");
    params.push(input.filters.project);
  }
  if (input.cursor !== undefined && input.cursor !== null) {
    where.push("(e.at < ? OR (e.at = ? AND e.id < ?))");
    params.push(input.cursor.at, input.cursor.at, input.cursor.id);
  }

  const base = `SELECT e.id AS id, e.kind AS kind, e.at AS at, e.login AS login, e.repo AS repo, e.number AS number, e.title AS title, e.first_time AS first_time, e.own_repo AS own_repo FROM (${union.sql}) AS e WHERE ${where.join(" AND ")}`;
  if (input.limit === undefined) {
    return { sql: `SELECT COUNT(*) AS n FROM (${union.sql}) AS e WHERE ${where.join(" AND ")}`, params };
  }
  return { sql: `${base} ORDER BY e.at DESC, e.id DESC LIMIT ?`, params: [...params, input.limit] };
}

interface EventRow {
  id: string;
  kind: string;
  at: string;
  login: string;
  repo: string;
  number: number;
  title: string;
  first_time: number;
  own_repo: number;
}

/**
 * GET /api/v1/spaces/:id/activity/events?before=<cursor>&kinds=&member=&project=
 *
 * Members only (404 to anyone else, like every pod route). Three D1 queries per page: the pod
 * lookup, the page (LIMIT 26) and the COUNT behind "of y". A cursor that is not an instant is a
 * 400, never a silent first page.
 */
export async function spacesActivityEvents(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const params = ctx.url.searchParams;
  const kinds = resolveKinds(params.get("kinds"));
  const member = (params.get("member") ?? "").trim();
  const project = (params.get("project") ?? "").trim();
  const filters: EventFilters = { kinds, member: member === "" ? null : member, project: project === "" ? null : project };

  const rawCursor = (params.get("before") ?? "").trim();
  const cursor = rawCursor === "" ? null : decodeCursor(rawCursor);
  if (rawCursor !== "" && cursor === null) return jsonError(400, "invalid_cursor");

  const windowEnd = ctx.now;
  const windowStart = new Date(Date.parse(ctx.now) - ACTIVITY_WINDOW_DAYS * 86_400_000).toISOString();

  // A filter that names no kind at all is an honest empty page, not the whole feed.
  if (kinds.length === 0) {
    return json(
      200,
      {
        id: found.pod.id,
        name: found.pod.name,
        events: [],
        total: 0,
        total_display: n(0),
        page_size: ACTIVITY_PAGE_SIZE,
        has_more: false,
        next_before: null,
        window_days: ACTIVITY_WINDOW_DAYS,
        now: ctx.now,
        weights: { merged: WEIGHT_MERGED, first_time: WEIGHT_FIRST_TIME, lesson: WEIGHT_LESSON },
        filters: { kinds: [], member: filters.member, project: filters.project },
      },
      { "cache-control": "no-store" },
    );
  }

  const pageQuery = activityEventsQuery({
    spaceId: found.pod.id,
    windowStart,
    windowEnd,
    filters,
    cursor,
    limit: ACTIVITY_PAGE_SIZE + 1,
  });
  const rows = (await ctx.env.DB.prepare(pageQuery.sql).bind(...pageQuery.params).all<EventRow>()).results;

  const hasMore = rows.length > ACTIVITY_PAGE_SIZE;
  const page = rows.slice(0, ACTIVITY_PAGE_SIZE);

  const countQuery = activityEventsQuery({
    spaceId: found.pod.id,
    windowStart,
    windowEnd,
    filters,
  });
  const countRow = await ctx.env.DB.prepare(countQuery.sql).bind(...countQuery.params).first<{ n: number }>();
  const total = Number(countRow?.n ?? 0);

  const last = page[page.length - 1];
  const nextBefore = hasMore && last !== undefined ? encodeCursor(last.at, last.id) : null;

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      events: page.map((row) => ({
        id: row.id,
        kind: row.kind,
        at: row.at,
        login: row.login,
        repo: row.repo,
        number: Number(row.number),
        title: row.title,
        first_time: Number(row.first_time) === 1,
        own_repo: Number(row.own_repo) === 1,
        day: String(row.at).slice(0, 10),
        when_display: nDate(row.at),
        clock_display: timeUtc(row.at),
      })),
      total,
      total_display: n(total),
      page_size: ACTIVITY_PAGE_SIZE,
      has_more: hasMore,
      next_before: nextBefore,
      window_days: ACTIVITY_WINDOW_DAYS,
      now: ctx.now,
      weights: { merged: WEIGHT_MERGED, first_time: WEIGHT_FIRST_TIME, lesson: WEIGHT_LESSON },
      filters: { kinds, member: filters.member, project: filters.project },
    },
    { "cache-control": "no-store" },
  );
}
