import { json, jsonError } from "./http.ts";
import type { Db, DbStatement } from "./d1.ts";
import type { RouteContext } from "./routes.ts";
import { affectedRows } from "./d1.ts";
import { deletionPlan } from "./deletion.ts";
import { median, monthLabel, n, nDate, pct } from "./format.ts";
// feature lane 2 (FEAT-2): leaving a pod, being removed from it or turning sharing off ends a
// member's pod review requests in the same batch (F2-R9). The statements come from the review
// lifecycle module so this file does not import the review routes.
import { endMemberReviewsStatements } from "./reviews-lifecycle.ts";
// FEAT-PDC (D26): the run that freezes a week also queues that week's result for any pod with a
// Discord channel and the weekly switch on.
import { enqueuePostSql, podLink, weeklyBody, type WeeklyEntry } from "./pod-channel.ts";

/**
 * Pods: the table is `spaces` (tech-spec "Data model"), the interface word is Pod (D22).
 *
 * A pod is a named group with an owner, members, one invite code, per-member sharing
 * preferences and (from M4b) the repos it tracks. Two rules decide almost everything here:
 *
 *  - **Membership is the whole permission.** Every route below answers 404, not 403, to a
 *    caller who is not in the pod: an outsider should not learn that a pod id exists. That is
 *    A4, and it is why `podFor` is the first line of every handler.
 *  - **Sharing is each member's own choice, per pod, all or nothing** (D22). A member who has
 *    not opted in appears in the member list with "not sharing" and appears nowhere else -
 *    not in the activity, not in the metrics, not in the ranking (A5).
 *
 * The leaderboard score is the tech-spec's line: merged×3 + first-time-pass×2 + approved
 * lesson×1 over the member's confirmed pull requests in the ISO week. A pull request the
 * member merged into a repo they own scores nothing, and a run of near-identical pull requests
 * (same repo, same title once version numbers are gone) counts once.
 */

const INVITE_ATTEMPTS_PER_HOUR = 5;
/** The leaderboard's weights (D22). Exported because the How it works page states them. */
export const WEIGHT_MERGED = 3;
export const WEIGHT_FIRST_TIME = 2;
export const WEIGHT_LESSON = 1;
/** FEAT-AML: a pull request open this many days is flagged on the board (A2). */
export const STUCK_OPEN_DAYS = 14;
/** FEAT-AML: how many frozen weeks the season adds to this week (L2, L3). */
export const LEADERBOARD_FROZEN_WEEKS = 8;
/** The two rolling windows Metrics offers, in days (the third choice is all time). */
export const METRICS_WINDOW_DAYS = [30, 90] as const;
/** The weeks of history each member's Metrics sparkline draws. */
export const METRICS_SPARK_WEEKS = 12;

/** An invite code a person can read out loud: no characters that sound alike. */
function inviteCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join("");
}

export interface PodRow {
  id: string;
  name: string;
  owner_id: string;
  invite_code: string;
  created_at: string;
}

/**
 * The pod, if the caller is in it. `null` means "answer 404", which is what every outsider
 * gets - never a 403, which would confirm the pod exists.
 * @param {Db} db
 * @param {string} spaceId
 * @param {string} userId
 * @returns {Promise<{ pod: PodRow, role: "owner" | "member" } | null>}
 */
export async function podFor(
  db: Db,
  spaceId: string,
  userId: string,
): Promise<{ pod: PodRow; role: "owner" | "member" } | null> {
  const row = await db
    .prepare(
      "SELECT s.id AS id, s.name AS name, s.owner_id AS owner_id, s.invite_code AS invite_code, " +
        "s.created_at AS created_at, m.role AS role " +
        "FROM spaces s JOIN space_members m ON m.space_id = s.id AND m.user_id = ? WHERE s.id = ?",
    )
    .bind(userId, spaceId)
    .first<PodRow & { role: "owner" | "member" }>();
  if (row === null) return null;
  return {
    pod: { id: row.id, name: row.name, owner_id: row.owner_id, invite_code: row.invite_code, created_at: row.created_at },
    role: row.role,
  };
}

/* --------------------------------------------------------------------------- */
/* Create, list, join, leave, rotate, delete                                    */
/* --------------------------------------------------------------------------- */

/** GET /api/v1/spaces - the pods the caller belongs to. */
export async function spacesGet(ctx: RouteContext): Promise<Response> {
  const rows = (
    await ctx.env.DB.prepare(
      "SELECT s.id AS id, s.name AS name, s.owner_id AS owner_id, m.role AS role, " +
        "(SELECT COUNT(*) FROM space_members x WHERE x.space_id = s.id) AS member_count, " +
        "COALESCE((SELECT share_activity FROM sharing_prefs p WHERE p.space_id = s.id AND p.user_id = ?), 0) AS sharing " +
        "FROM spaces s JOIN space_members m ON m.space_id = s.id AND m.user_id = ? ORDER BY s.created_at ASC",
    )
      .bind(ctx.member.id, ctx.member.id)
      .all<{ id: string; name: string; owner_id: string; role: string; member_count: number; sharing: number }>()
  ).results;

  return json(
    200,
    {
      spaces: rows.map((row) => ({
        id: row.id,
        name: row.name,
        role: row.role,
        member_count: Number(row.member_count),
        member_count_display: n(Number(row.member_count)),
        sharing: Number(row.sharing) === 1,
      })),
    },
    { "cache-control": "no-store" },
  );
}

/** POST /api/v1/spaces - the caller becomes the owner of a new pod. */
export async function spacesPost(ctx: RouteContext): Promise<Response> {
  let body: { name?: unknown };
  try {
    body = (await ctx.request.json()) as { name?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }

  const name = (typeof body.name === "string" ? body.name : "").trim().slice(0, 60);
  if (name === "") return jsonError(400, "name_required");

  const id = crypto.randomUUID();
  const code = inviteCode();
  await ctx.env.DB.prepare(
    "INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(id, name, ctx.member.id, code, ctx.now)
    .run();
  await ctx.env.DB.prepare(
    "INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
  )
    .bind(id, ctx.member.id, ctx.now)
    .run();
  // Sharing is opt-in (D10, FR6, R5). Making a pod is not consent to show your work in it, so
  // the creator starts unshared like every other member and the page offers the choice.
  await ctx.env.DB.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 0)")
    .bind(ctx.member.id, id)
    .run();

  return json(201, { id, name, invite_code: code, role: "owner" }, { "cache-control": "no-store" });
}

/**
 * POST /api/v1/spaces/join - a code in the body. Five attempts an hour per member, counted in
 * `join_attempts`; the sixth answers 429 without looking at the code at all, so a wrong guess
 * and a right one cost the same after the limit.
 */
export async function spacesJoin(ctx: RouteContext): Promise<Response> {
  let body: { code?: unknown; share?: unknown };
  try {
    body = (await ctx.request.json()) as { code?: unknown; share?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }

  // Sharing is opt-in (D10, FR6, R5): the interface asks at the moment of joining and sends the
  // answer with the join. Anything other than an explicit `true` is "no" - a missing field, a
  // string, a null. Nothing is pre-selected, and nothing is shared because a form was skipped.
  const share = body.share === true;

  const hourAgo = new Date(Date.parse(ctx.now) - 3_600_000).toISOString();
  const attempts = await ctx.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM join_attempts WHERE user_id = ? AND attempted_at > ?",
  )
    .bind(ctx.member.id, hourAgo)
    .first<{ n: number }>();

  if (Number(attempts?.n ?? 0) >= INVITE_ATTEMPTS_PER_HOUR) {
    return json(
      429,
      { error: "too_many_attempts", detail: "Five invite codes an hour. Try again later." },
      { "cache-control": "no-store", "retry-after": "3600" },
    );
  }

  await ctx.env.DB.prepare("INSERT INTO join_attempts (id, user_id, attempted_at) VALUES (?, ?, ?)")
    .bind(crypto.randomUUID(), ctx.member.id, ctx.now)
    .run();
  // Only the last hour's rows matter; older ones are pruned on every attempt so the table
  // cannot grow for ever on a small instance.
  await ctx.env.DB.prepare("DELETE FROM join_attempts WHERE user_id = ? AND attempted_at <= ?")
    .bind(ctx.member.id, hourAgo)
    .run();

  const code = (typeof body.code === "string" ? body.code : "").trim().toUpperCase();
  if (code === "") return jsonError(400, "code_required");

  const space = await ctx.env.DB.prepare("SELECT id, name FROM spaces WHERE invite_code = ?")
    .bind(code)
    .first<{ id: string; name: string }>();
  if (space === null) return jsonError(404, "code_not_found");

  const already = await ctx.env.DB.prepare("SELECT 1 AS x FROM space_members WHERE space_id = ? AND user_id = ?")
    .bind(space.id, ctx.member.id)
    .first<{ x: number }>();
  if (already !== null) {
    return json(
      200,
      { id: space.id, name: space.name, joined: false, share },
      { "cache-control": "no-store" },
    );
  }

  await ctx.env.DB.prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)")
    .bind(space.id, ctx.member.id, ctx.now)
    .run();
  await ctx.env.DB.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, ?)")
    .bind(ctx.member.id, space.id, share ? 1 : 0)
    .run();

  return json(200, { id: space.id, name: space.name, joined: true, share }, { "cache-control": "no-store" });
}

/**
 * POST /api/v1/spaces/:id/invite/rotate - a new code, and the old one stops working at once.
 */
export async function spacesRotate(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  if (found.role !== "owner") return jsonError(403, "owner_only");

  const code = inviteCode();
  await ctx.env.DB.prepare("UPDATE spaces SET invite_code = ?, invite_rotated_at = ? WHERE id = ?")
    .bind(code, ctx.now, found.pod.id)
    .run();
  return json(200, { invite_code: code }, { "cache-control": "no-store" });
}

/** DELETE /api/v1/spaces/:id/members/:userId - the owner removes someone, or a member leaves. */
export async function spacesMembersDelete(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const target = ctx.params["userId"] ?? "";
  const leaving = target === ctx.member.id;
  if (!leaving && found.role !== "owner") return jsonError(403, "owner_only");
  if (leaving && (found.role === "owner" || found.pod.owner_id === ctx.member.id)) {
    // An owner leaving would leave a pod nobody can administer. They delete it instead.
    return jsonError(409, "owner_cannot_leave");
  }

  const removed = affectedRows(
    await ctx.env.DB.prepare("DELETE FROM space_members WHERE space_id = ? AND user_id = ?")
      .bind(found.pod.id, target)
      .run(),
  );
  if (removed === 0) return jsonError(404, "not_found");

  // A member who has left the pod appears nowhere in it (AUD-01): their sharing choice, their
  // standing in the rotation, the turns offered to them and the skips they recorded all go with
  // them, in one batch. Their pull requests stay theirs - the ledger of what GitHub says is not
  // the pod's to delete - but with no membership and no sharing choice they appear in no pod
  // page, no leaderboard and no credit total.
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("DELETE FROM sharing_prefs WHERE space_id = ? AND user_id = ?").bind(found.pod.id, target),
    ctx.env.DB.prepare("DELETE FROM rotation_members WHERE space_id = ? AND user_id = ?").bind(found.pod.id, target),
    ctx.env.DB.prepare("DELETE FROM rotation_turns WHERE space_id = ? AND user_id = ?").bind(found.pod.id, target),
    ctx.env.DB.prepare("DELETE FROM rotation_skips WHERE space_id = ? AND user_id = ?").bind(found.pod.id, target),
    // feature lane 2 (FEAT-2): the requests the member asked for are withdrawn and the ones they
    // hold are let go, in the same batch (F2-R9).
    ...endMemberReviewsStatements({ spaceId: found.pod.id, userId: target, now: ctx.now }).map((entry) =>
      ctx.env.DB.prepare(entry.sql).bind(...entry.values),
    ),
  ]);
  return json(200, { removed: target }, { "cache-control": "no-store" });
}

/** DELETE /api/v1/spaces/:id - the owner deletes the pod and everything in it. */
export async function spacesDelete(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");
  if (found.role !== "owner") return jsonError(403, "owner_only");

  const db = ctx.env.DB;
  // Every table scoped to a pod, read from the schema at the moment of the delete (AUD-02). The
  // six-statement hand list this replaces left `pod_issue_sync`, `credit_entries` and the three
  // rotation tables behind, so a pod that had a credit row answered 500 with its members already
  // gone. The batch is one transaction: a failure changes nothing.
  const plan = await deletionPlan(db, "spaces", found.pod.id);
  const statements = plan.map((entry) => db.prepare(entry.sql).bind(...entry.values));
  statements.push(db.prepare("DELETE FROM spaces WHERE id = ?").bind(found.pod.id));

  try {
    await db.batch(statements);
  } catch (error) {
    return json(
      500,
      {
        error: "delete_failed",
        detail:
          "Nothing was deleted: the pod's teardown is one transaction, so everything is exactly as it was. " +
          "This is a fault in the product, not something you did.",
        reason: error instanceof Error ? error.message : String(error),
      },
      { "cache-control": "no-store" },
    );
  }

  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/** PUT /api/v1/spaces/:id/sharing - the member's own choice, for this pod only. */
export async function spacesSharing(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  let body: { share?: unknown };
  try {
    body = (await ctx.request.json()) as { share?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }
  if (typeof body.share !== "boolean") return jsonError(400, "share_required");

  await ctx.env.DB.prepare(
    "INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, ?) " +
      "ON CONFLICT(user_id, space_id) DO UPDATE SET share_activity = excluded.share_activity",
  )
    .bind(ctx.member.id, found.pod.id, body.share ? 1 : 0)
    .run();

  // feature lane 2 (FEAT-2): sharing is all or nothing per pod (D22). Turning it off ends every
  // review request of the caller's that is not finished and lets go of any they hold (F2-R9).
  // Turning it on changes nothing that already happened: a withdrawn request stays withdrawn.
  if (body.share === false) {
    const statements = endMemberReviewsStatements({ spaceId: found.pod.id, userId: ctx.member.id, now: ctx.now });
    await ctx.env.DB.batch(statements.map((entry) => ctx.env.DB.prepare(entry.sql).bind(...entry.values)));
  }

  return json(200, { space_id: found.pod.id, share: body.share }, { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* Members, activity, metrics                                                   */
/* --------------------------------------------------------------------------- */

interface MemberRow {
  user_id: string;
  login: string;
  role: string;
  joined_at: string;
  sharing: number;
}

/** The pod's members, with their own sharing choice, and nobody else. */
async function memberRows(db: Db, spaceId: string): Promise<MemberRow[]> {
  return (
    await db
      .prepare(
        "SELECT m.user_id AS user_id, u.login AS login, m.role AS role, m.joined_at AS joined_at, " +
          "COALESCE(p.share_activity, 0) AS sharing " +
          "FROM space_members m JOIN users u ON u.id = m.user_id " +
          "LEFT JOIN sharing_prefs p ON p.space_id = m.space_id AND p.user_id = m.user_id " +
          "WHERE m.space_id = ? ORDER BY m.joined_at ASC, u.login ASC",
      )
      .bind(spaceId)
      .all<MemberRow>()
  ).results;
}

/** GET /api/v1/spaces/:id/members - members only, else 404. */
export async function spacesMembersGet(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const rows = await memberRows(ctx.env.DB, found.pod.id);
  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      you: ctx.member.login,
      invite_code: found.role === "owner" ? found.pod.invite_code : null,
      members: rows.map((row) => ({
        login: row.login,
        role: row.role,
        sharing: Number(row.sharing) === 1,
        you: row.user_id === ctx.member.id,
        joined_display: nDate(row.joined_at),
      })),
      members_display: n(rows.length),
    },
    { "cache-control": "no-store" },
  );
}

interface SharedPrRow {
  user_id: string;
  login: string;
  id: string;
  number: number;
  title: string;
  state: string;
  pr_url: string;
  repo_full_name: string;
  updated_at: string;
  merged_at: string | null;
  own_repo: number;
  opened_at: string;
  closed_at: string | null;
  move_state: string | null;
  move_reason: string | null;
  reached_review: number;
  rounds: number;
}

/** Every pull request of every member who shares, in this pod. The `sharing` join is the A5 rule. */
async function sharedPullRequests(db: Db, spaceId: string, since: string | null): Promise<SharedPrRow[]> {
  const where = since === null ? "" : "AND COALESCE(p.merged_at, p.closed_at, p.opened_at) >= ? ";
  const statement = db.prepare(
    "SELECT p.user_id AS user_id, u.login AS login, p.id AS id, p.number AS number, p.title AS title, " +
      "p.state AS state, p.pr_url AS pr_url, COALESCE(p.merged_at, p.closed_at, p.opened_at) AS updated_at, " +
      "p.merged_at AS merged_at, " +
      "(r.owner || '/' || r.name) AS repo_full_name, " +
      "CASE WHEN r.owner = u.login THEN 1 ELSE 0 END AS own_repo, " +
      // FEAT-AML: the board and the member cards need the open age, whose move it is, and what a
      // merge is worth (first try = reached review with no review round).
      "p.opened_at AS opened_at, p.closed_at AS closed_at, p.move_state AS move_state, " +
      "p.move_reason AS move_reason, p.reached_review AS reached_review, " +
      "(SELECT COUNT(*) FROM review_rounds rr WHERE rr.pr_id = p.id) AS rounds " +
      "FROM pull_requests p " +
      "JOIN users u ON u.id = p.user_id " +
      "JOIN repos r ON r.id = p.repo_id " +
      "JOIN space_members m ON m.user_id = p.user_id AND m.space_id = ? " +
      "JOIN sharing_prefs s ON s.user_id = p.user_id AND s.space_id = m.space_id AND s.share_activity = 1 " +
      "WHERE p.confirmed = 1 " +
      where +
      "ORDER BY COALESCE(p.merged_at, p.closed_at, p.opened_at) DESC",
  );
  const bound = since === null ? statement.bind(spaceId) : statement.bind(spaceId, since);
  return (await bound.all<SharedPrRow>()).results;
}

/**
 * The pod's repositories, in the pod's own order: the order the project colours are handed out in
 * (FEAT-R's palette). One query; shared by the Reviews tab and the three AML tabs.
 * @param {Db} db
 * @param {string} spaceId
 * @returns {Promise<{ repo: string, slot: number }[]>}
 */
export async function projectsFor(db: Db, spaceId: string): Promise<{ repo: string; slot: number }[]> {
  const rows = (
    await db
      .prepare(
        "SELECT (r.owner || '/' || r.name) AS repo FROM space_repos s JOIN repos r ON r.id = s.repo_id " +
          "WHERE s.space_id = ? ORDER BY repo ASC",
      )
      .bind(spaceId)
      .all<{ repo: string }>()
  ).results;
  return rows.map((row, index) => ({ repo: row.repo, slot: (index % 5) + 1 }));
}

/** Which of the board's three moves a stored whose-move state maps to (FEAT-AML A2). */
export function boardMove(row: { move_state: string | null; move_reason: string | null }): "waiting" | "review" | "your_move" {
  if (row.move_state === "your_move") return "your_move";
  // Their move, and the verdict is pending: the pull request is out for review rather than
  // sitting in the maintainer's queue.
  if (row.move_state === "their_move" && (row.move_reason === "awaiting_verdict" || row.move_reason === "awaiting_review_after_push")) {
    return "review";
  }
  return "waiting";
}

const DAY_MS = 86_400_000;

/** Midnight UTC of the day containing `iso`, in ms. */
function utcDayStart(iso: string): number {
  const date = new Date(iso);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** `2026-12-02T00:00:00.000Z` -> `2 Dec`, the short day the fortnight chart labels its axis with. */
function shortDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getUTCDate()} ${monthLabel(date.getUTCMonth())}`;
}

/** GET /api/v1/spaces/:id/activity - members' open pull requests, shared members only. */
export async function spacesActivity(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  // `?member=<login>` is the page's "See all N" link: the member's whole open list in this pod,
  // not the first three groups. The link used to open the *caller's* Needs-you queue, which is a
  // different list under the same words (A11).
  const filter = (ctx.url.searchParams.get("member") ?? "").trim();

  if (filter !== "") {
    // A member who shares is served, even with nothing open; a login that does not share with this
    // pod is not on any of its surfaces, so it gets the same 404 an outsider does - never a
    // confirmed-empty list naming them (AUD-01).
    const shares = await ctx.env.DB.prepare(
      "SELECT 1 AS x FROM space_members m JOIN users u ON u.id = m.user_id " +
        "JOIN sharing_prefs p ON p.space_id = m.space_id AND p.user_id = m.user_id AND p.share_activity = 1 " +
        "WHERE m.space_id = ? AND u.login = ?",
    )
      .bind(found.pod.id, filter)
      .first<{ x: number }>();
    if (shares === null) return jsonError(404, "not_found");
  }

  const rows = await sharedPullRequests(ctx.env.DB, found.pod.id, null);
  const open = rows.filter((row) => row.state === "open");

  // Each member's three most recently active, with repeats of the same change folded together
  // ("and 2 more like this"), exactly as the design reference lays it out.
  const byMember = new Map<string, SharedPrRow[]>();
  for (const row of open) {
    const list = byMember.get(row.login) ?? [];
    list.push(row);
    byMember.set(row.login, list);
  }

  const weekAgo = new Date(Date.parse(ctx.now) - 7 * 86_400_000).toISOString();
  const mergedThisWeek = rows.filter((row) => row.state === "merged" && row.merged_at !== null && row.merged_at >= weekAgo);

  const sharingCount = Number(
    (
      await ctx.env.DB.prepare(
        "SELECT COUNT(*) AS n FROM sharing_prefs WHERE space_id = ? AND share_activity = 1",
      )
        .bind(found.pod.id)
        .first<{ n: number }>()
    )?.n ?? 0,
  );

  // ---- FEAT-AML: the counts, the fortnight, the board and the project colours ---------------
  const nowMs = Date.parse(ctx.now);
  const members = await memberRows(ctx.env.DB, found.pod.id);
  const sharingMembers = members.filter((member) => Number(member.sharing) === 1);
  const projects = await projectsFor(ctx.env.DB, found.pod.id);

  // The legacy `?member=` link narrows every list on the response, the new board included, so a
  // filtered read never names another member (A11, AUD-01).
  const scopedOpen = filter === "" ? open : open.filter((row) => row.login === filter);
  const scopedSharing = filter === "" ? sharingMembers : sharingMembers.filter((member) => member.login === filter);

  const cardsByLogin = new Map<string, ReturnType<typeof boardCard>[]>();
  for (const row of scopedOpen) {
    const list = cardsByLogin.get(row.login) ?? [];
    list.push(boardCard(row, nowMs));
    cardsByLogin.set(row.login, list);
  }
  const boardMembers = scopedSharing.map((member) => {
    // Oldest open first: the card that has waited longest is the one that needs the eye.
    const cards = (cardsByLogin.get(member.login) ?? []).slice().sort((a, b) => a.opened_at.localeCompare(b.opened_at));
    return {
      login: member.login,
      you: member.user_id === ctx.member.id,
      open: cards.length,
      more_count: Math.max(0, cards.length - 5),
      more_display: cards.length > 5 ? `and ${cards.length - 5} more` : "",
      cards,
    };
  });

  const waiting = scopedOpen.filter((row) => boardMove(row) === "waiting").length;
  const authorMove = scopedOpen.filter((row) => boardMove(row) === "your_move").length;
  const scopedMerged7d = filter === "" ? mergedThisWeek : mergedThisWeek.filter((row) => row.login === filter);

  const todayStart = utcDayStart(ctx.now);
  const fortnight: { at: string; label: string; opened: number; merged: number }[] = [];
  for (let offset = 13; offset >= 0; offset -= 1) {
    const startMs = todayStart - offset * DAY_MS;
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(startMs + DAY_MS).toISOString();
    fortnight.push({
      at: startIso,
      label: shortDay(startIso),
      opened: rows.filter((row) => row.opened_at >= startIso && row.opened_at < endIso).length,
      merged: rows.filter((row) => row.merged_at !== null && row.merged_at >= startIso && row.merged_at < endIso).length,
    });
  }

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      open_total: open.length,
      open_total_display: n(open.length),
      // No open pull requests at all is a quiet pod; no open pull requests AND nobody sharing
      // is the normal first state, and the page offers the switch for it instead.
      nobody_sharing: open.length === 0 ? sharingCount === 0 : false,
      // `?member=` narrows the page to one member's whole list; without it, everybody's three
      // most recent groups.
      member_filter: filter === "" ? null : filter,
      members: [...byMember.entries()]
        .filter(([login]) => filter === "" || login === filter)
        .map(([login, list]) => {
          const groups = foldNearIdentical(list);
          const shown = filter === "" ? groups.slice(0, 3) : groups;
          return {
            login,
            open: list.length,
            shown: shown.map((group) => ({
              title: group[0]?.title ?? "",
              url: group[0]?.pr_url ?? "",
              repo: group[0]?.repo_full_name ?? "",
              folded: group.length - 1,
              folded_display: group.length > 1 ? `and ${group.length - 1} more like this` : "",
            })),
            more_display:
              filter === "" && list.length > Math.min(3, groups.length) ? `See all ${list.length}` : "",
          };
        }),
      merged_7d: mergedThisWeek.map((row) => ({
        login: row.login,
        title: row.title,
        url: row.pr_url,
        when_display: nDate(row.merged_at ?? row.updated_at),
      })),
      merged_7d_display: n(mergedThisWeek.length),
      // ---- FEAT-AML (A1, A2) ------------------------------------------------------------
      now: ctx.now,
      members_order: scopedSharing.map((member) => member.login),
      members_sharing: scopedSharing.length,
      members_sharing_display: n(scopedSharing.length),
      counts: {
        open_now: scopedOpen.length,
        open_now_display: n(scopedOpen.length),
        waiting,
        waiting_display: n(waiting),
        author_move: authorMove,
        author_move_display: n(authorMove),
        merged_7d: scopedMerged7d.length,
        merged_7d_display: n(scopedMerged7d.length),
      },
      fortnight,
      board: { members: boardMembers },
      projects,
    },
    { "cache-control": "no-store" },
  );
}

/** One open pull request as a board card: repo, number, title, whose move, age, stuck flag. */
function boardCard(row: SharedPrRow, nowMs: number) {
  const openedMs = Date.parse(row.opened_at);
  const daysOpen = Number.isNaN(openedMs) ? 0 : Math.max(0, Math.floor((nowMs - openedMs) / DAY_MS));
  const stuck = daysOpen >= STUCK_OPEN_DAYS;
  return {
    id: row.id,
    number: Number(row.number),
    title: row.title,
    url: row.pr_url,
    repo: row.repo_full_name,
    move: boardMove(row),
    days_open: daysOpen,
    days_open_display: stuck ? `${daysOpen} days` : `${Math.max(1, daysOpen)}d open`,
    stuck,
    opened_at: row.opened_at,
  };
}

/**
 * Fold a run of near-identical pull requests: same repo, same title once version numbers are
 * removed. The first of the run is the one that counts (D22).
 * @param {SharedPrRow[]} rows
 * @returns {SharedPrRow[][]}
 */
export function foldNearIdentical<T extends { repo_full_name: string; title: string }>(rows: T[]): T[][] {
  const groups: T[][] = [];
  const index = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.repo_full_name}\u0000${normaliseTitle(row.title)}`;
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, groups.length);
      groups.push([row]);
    } else {
      groups[at]?.push(row);
    }
  }
  return groups;
}

/**
 * A title with its version numbers gone, lowercased and whitespace-collapsed: "bump lodash
 * 4.17.20 to 4.17.21" and "bump lodash 4.17.19 to 4.17.20" are the same change.
 *
 * Issue and pull-request references are **kept**, because they are what makes two contributions
 * different (AUD-08): "Fix issue #120" and "Fix issue #123" are two changes in the same repo,
 * and folding them together earned the second one nothing but a "repeat". A version number is
 * noise on the same change; a `#number` is the identity of a different one.
 * @param {string} title
 * @returns {string}
 */
export function normaliseTitle(title: string): string {
  const references = [...title.matchAll(/#\s*(\d+)/g)].map((match) => match[1] ?? "");
  const words = title
    .replace(/#\s*\d+/g, " ")
    .toLowerCase()
    .replace(/\bv?\d+(\.\d+)*\b/g, "")
    .replace(/[^a-z ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (references.length === 0) return words;
  const refs = references.map((reference) => `#${reference}`).join(" ");
  return words === "" ? refs : `${words} ${refs}`;
}

/** GET /api/v1/spaces/:id/metrics - the pod's combined figures, shared members only. */
export async function spacesMetrics(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const rows = await sharedPullRequests(ctx.env.DB, found.pod.id, null);
  const monthAgo = new Date(Date.parse(ctx.now) - 30 * 86_400_000).toISOString();

  const byLogin = new Map<string, SharedPrRow[]>();
  for (const row of rows) {
    const list = byLogin.get(row.login) ?? [];
    list.push(row);
    byLogin.set(row.login, list);
  }

  const members = [...byLogin.entries()]
    .map(([login, list]) => {
      const open = list.filter((row) => row.state === "open").length;
      const merged = list.filter((row) => row.state === "merged" && row.merged_at !== null && row.merged_at >= monthAgo).length;
      const closed = list.filter((row) => row.state === "closed").length;
      return { login, total: list.length, open, merged, closed };
    })
    .sort((a, b) => b.merged - a.merged || a.login.localeCompare(b.login));

  const totals = members.reduce(
    (sum, member) => ({
      total: sum.total + member.total,
      open: sum.open + member.open,
      merged: sum.merged + member.merged,
      closed: sum.closed + member.closed,
    }),
    { total: 0, open: 0, merged: 0, closed: 0 },
  );

  // ---- FEAT-AML (M1-M4): every figure the Metrics tab draws, computed here -------------------
  const nowMs = Date.parse(ctx.now);
  const sharingMembers = (await memberRows(ctx.env.DB, found.pod.id)).filter((member) => Number(member.sharing) === 1);
  const projects = await projectsFor(ctx.env.DB, found.pod.id);
  const slotOf = (repo: string): number => projects.find((project) => project.repo === repo)?.slot ?? 0;

  const windows: Record<string, unknown> = {};
  for (const [key, days, label] of [
    ["30", METRICS_WINDOW_DAYS[0], "Last 30 days"],
    ["90", METRICS_WINDOW_DAYS[1], "Last 90 days"],
    ["all", 0, "All time"],
  ] as [string, number, string][]) {
    const fromIso = days === 0 ? null : new Date(nowMs - days * DAY_MS).toISOString();
    const figures = sharingMembers
      .map((member) => {
        const mine = byLogin.get(member.login) ?? [];
        const openedRows = fromIso === null ? mine : mine.filter((row) => row.opened_at >= fromIso);
        const mergedRows = mine.filter((row) => row.state === "merged" && row.merged_at !== null && (fromIso === null || row.merged_at >= fromIso));
        const closedRows = mine.filter((row) => row.state === "closed" && row.closed_at !== null && (fromIso === null || row.closed_at >= fromIso));
        const openRows = mine.filter((row) => row.state === "open");
        const finished = mergedRows.length + closedRows.length;
        const mergeHours = mergedRows
          .map((row) => (Date.parse(row.merged_at ?? "") - Date.parse(row.opened_at)) / 3_600_000)
          .filter((hours) => Number.isFinite(hours) && hours >= 0);
        const medianDays = median(mergeHours.map((hours) => hours / 24));
        const medianDaysRound = medianDays === null ? null : Math.round(medianDays * 100) / 100;
        const worked = new Set<string>();
        for (const row of mine) {
          const active =
            fromIso === null ||
            row.opened_at >= fromIso ||
            (row.merged_at !== null && row.merged_at >= fromIso) ||
            (row.closed_at !== null && row.closed_at >= fromIso);
          if (active) worked.add(row.repo_full_name);
        }
        const openBreakdown = { waiting: 0, review: 0, your_move: 0 };
        for (const row of openRows) openBreakdown[boardMove(row)] += 1;
        return {
          login: member.login,
          you: member.user_id === ctx.member.id,
          merged: mergedRows.length,
          merged_display: n(mergedRows.length),
          opened: openedRows.length,
          opened_display: n(openedRows.length),
          closed: closedRows.length,
          open_now: openRows.length,
          open_now_display: n(openRows.length),
          rate: finished === 0 ? null : Math.round((mergedRows.length / finished) * 1000) / 1000,
          rate_display: finished === 0 ? "\u2013" : `${Math.round((mergedRows.length / finished) * 100)}%`,
          rate_numerator: mergedRows.length,
          rate_denominator: finished,
          median_days: medianDaysRound,
          median_display: medianDaysRound === null ? "\u2013" : `${medianDaysRound.toFixed(1)}d`,
          first_try: mergedRows.filter(
            (row) => Number(row.reached_review) === 1 && Number(row.rounds) === 0 && Number(row.own_repo) === 0,
          ).length,
          first_try_display: "",
          open_breakdown: openBreakdown,
          projects: [...worked].sort().map((repo) => ({ repo, slot: slotOf(repo) })),
        };
      })
      .sort((a, b) => b.merged - a.merged || a.login.localeCompare(b.login))
      .map((member) => ({ ...member, first_try_display: n(member.first_try) }));

    const pod = {
      merged: figures.reduce((sum, member) => sum + member.merged, 0),
      opened: figures.reduce((sum, member) => sum + member.opened, 0),
      open_now: figures.reduce((sum, member) => sum + member.open_now, 0),
      members_sharing: sharingMembers.length,
    };
    windows[key] = {
      key,
      days,
      label,
      pod: {
        ...pod,
        merged_display: n(pod.merged),
        opened_display: n(pod.opened),
        open_now_display: n(pod.open_now),
        members_sharing_display: n(pod.members_sharing),
      },
      members: figures,
    };
  }

  // Twelve ISO weeks of merged pull requests per member, oldest first, for the sparkline.
  const thisWeek = isoWeek(ctx.now);
  const thisWeekStart = Date.parse(thisWeek.start);
  const weekly: { key: string; label: string; start: string; by: Record<string, number> }[] = [];
  for (let back = METRICS_SPARK_WEEKS - 1; back >= 0; back -= 1) {
    const startMs = thisWeekStart - back * 7 * DAY_MS;
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(startMs + 7 * DAY_MS).toISOString();
    const by: Record<string, number> = {};
    for (const member of sharingMembers) {
      const mine = byLogin.get(member.login) ?? [];
      by[member.login] = mine.filter((row) => row.state === "merged" && row.merged_at !== null && row.merged_at >= startIso && row.merged_at < endIso).length;
    }
    weekly.push({
      key: isoWeek(startIso).key,
      label: back === 0 ? "This wk" : shortDay(startIso),
      start: startIso,
      by,
    });
  }

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      members: members.map((member) => ({
        ...member,
        merged_display: n(member.merged),
        total_display: n(member.total),
        rate_display: pct(member.merged, member.merged + member.closed),
      })),
      totals: {
        ...totals,
        merged_display: n(totals.merged),
        total_display: n(totals.total),
        rate_display: pct(totals.merged, totals.merged + totals.closed),
      },
      members_display: n(members.length),
      // ---- FEAT-AML (M1-M4) -------------------------------------------------------------
      members_order: sharingMembers.map((member) => member.login),
      members_sharing: sharingMembers.length,
      members_sharing_display: n(sharingMembers.length),
      projects,
      windows,
      weekly,
    },
    { "cache-control": "no-store" },
  );
}

/* --------------------------------------------------------------------------- */
/* The leaderboard                                                              */
/* --------------------------------------------------------------------------- */

export interface WeekWindow {
  key: string;
  start: string;
  end: string;
}

/**
 * The ISO week containing `at`: Monday 00:00:00 UTC to the next Monday, and a key like
 * `2026-W49`. Two pull requests merged at 23:59:59 on a Sunday and 00:00:00 on the Monday land
 * in different weeks, which is what the phase accepts and what a naive "last 7 days" misses.
 * @param {string} at ISO timestamp
 * @returns {WeekWindow}
 */
export function isoWeek(at: string): WeekWindow {
  const date = new Date(at);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const weekday = (new Date(midnight).getUTCDay() + 6) % 7; // Monday = 0
  const start = midnight - weekday * 86_400_000;

  // ISO week number: the week of the year's first Thursday.
  const thursday = new Date(start + 3 * 86_400_000);
  const year = thursday.getUTCFullYear();
  const firstThursday = Date.UTC(year, 0, 4);
  const firstWeekday = (new Date(firstThursday).getUTCDay() + 6) % 7;
  const week1 = firstThursday - firstWeekday * 86_400_000;
  const week = Math.floor((start + 3 * 86_400_000 - week1) / (7 * 86_400_000)) + 1;

  return {
    key: `${year}-W${String(week).padStart(2, "0")}`,
    start: new Date(start).toISOString(),
    end: new Date(start + 7 * 86_400_000).toISOString(),
  };
}

/**
 * The window behind a stored week key (`2026-W50`), so a finished week can be recomputed from
 * its key alone. This is what lets the Monday run finalise the week that ended rather than
 * trusting the number it wrote on Sunday morning (AUD-06).
 * @param {string} key
 * @returns {WeekWindow}
 */
export function weekWindow(key: string): WeekWindow {
  const match = /^(\d{4})-W(\d{2})$/.exec(key.trim());
  if (match === null) throw new Error(`not an ISO week key: ${key}`);
  const year = Number(match[1]);
  const week = Number(match[2]);
  const firstThursday = Date.UTC(year, 0, 4);
  const firstWeekday = (new Date(firstThursday).getUTCDay() + 6) % 7;
  const start = firstThursday - firstWeekday * 86_400_000 + (week - 1) * 7 * 86_400_000;
  return {
    key: `${year}-W${String(week).padStart(2, "0")}`,
    start: new Date(start).toISOString(),
    end: new Date(start + 7 * 86_400_000).toISOString(),
  };
}

export interface ScoreBreakdown {
  merged: number;
  first_time: number;
  lessons: number;
  score: number;
  own_repo_excluded: number;
  folded: number;
}

/** A member the fold found nothing for: counted, and worth nothing. */
const NO_SCORE: ScoreBreakdown = { merged: 0, first_time: 0, lessons: 0, score: 0, own_repo_excluded: 0, folded: 0 };

/**
 * Bind a week-scoped query's window, and the pod when the query is narrowed to one.
 * @param {DbStatement} statement
 * @param {{ week: WeekWindow, spaceId?: string }} input
 * @returns {DbStatement}
 */
function bindWeek(statement: DbStatement, input: { week: WeekWindow; spaceId?: string }): DbStatement {
  return input.spaceId === undefined
    ? statement.bind(input.week.start, input.week.end)
    : statement.bind(input.week.start, input.week.end, input.spaceId);
}

/** One merged, confirmed pull request in the window, as the scoring needs it. */
interface ScoreRow {
  space_id: string;
  user_id: string;
  login: string;
  id: string;
  title: string;
  reached_review: number;
  rounds: number;
  merged_at: string;
  repo_owner: string;
  repo_full_name: string;
}

/**
 * Fold one member's rows into a score. The one implementation of the arithmetic: the weekly
 * board, the snapshots and a single member's score all come through here, so no two of them can
 * disagree about what a merge, a fold or a first-time pass is worth.
 *
 * Only confirmed pull requests count, only merged ones, and only those merged in the window. A
 * merge into a repo the member owns is counted in `own_repo_excluded` and scored zero - the
 * platform shows it beside the score rather than pretending it did not happen. A run of
 * near-identical pull requests counts once.
 * @param {ScoreRow[]} rows one member's rows already filtered to the window
 * @param {number} lessons approved lessons in the window
 * @returns {ScoreBreakdown}
 */
function scoreRows(rows: ScoreRow[], lessons: number): ScoreBreakdown {
  let merged = 0;
  let folded = 0;
  let ownRepo = 0;
  let firstTime = 0;
  const seen = new Set<string>();

  for (const row of rows) {
    // A near-identical repeat of the same change in the same repo counts once.
    const key = `${row.repo_full_name}\u0000${normaliseTitle(row.title)}`;
    if (seen.has(key)) {
      folded += 1;
      continue;
    }
    seen.add(key);

    // Merged by the author into their own repo: shown, not scored (tech-spec line 193).
    if (row.repo_owner.toLowerCase() === row.login.toLowerCase()) {
      ownRepo += 1;
      continue;
    }
    merged += 1;
    // A first-time pass is the metric's own definition (src/metrics.ts): merged, reached review,
    // and not one review round - approved on the first look. Own-repo merges are excluded here
    // for the same reason they score nothing above.
    if (Number(row.reached_review) === 1 && Number(row.rounds) === 0) firstTime += 1;
  }

  return {
    merged,
    first_time: firstTime,
    lessons,
    score: merged * WEIGHT_MERGED + firstTime * WEIGHT_FIRST_TIME + lessons * WEIGHT_LESSON,
    own_repo_excluded: ownRepo,
    folded,
  };
}

/**
 * Every merged pull request in the window that a pod's score is built from - one query for the
 * whole pod (AUD-04).
 *
 * The scored loop used to run three queries per member (their merges, their lessons, their
 * first-time passes), which is 60-odd at twenty members: past the free tier's 50 D1 queries per
 * invocation before the snapshot has written anything. One query for the members' rows, one for
 * the lessons, and the folding done here is arithmetic, not I/O.
 * @param {Db} db
 * @param {{ week: WeekWindow, spaceId?: string }} input
 * @returns {Promise<ScoreRow[]>}
 */
async function scoreRowsForWeek(db: Db, input: { week: WeekWindow; spaceId?: string }): Promise<ScoreRow[]> {
  const statement = db.prepare(
    "SELECT m.space_id AS space_id, p.user_id AS user_id, u.login AS login, p.id AS id, p.title AS title, " +
      "p.reached_review AS reached_review, p.merged_at AS merged_at, r.owner AS repo_owner, " +
      "(r.owner || '/' || r.name) AS repo_full_name, " +
      "(SELECT COUNT(*) FROM review_rounds rr WHERE rr.pr_id = p.id) AS rounds " +
      "FROM pull_requests p " +
      "JOIN users u ON u.id = p.user_id " +
      "JOIN repos r ON r.id = p.repo_id " +
      "JOIN space_members m ON m.user_id = p.user_id " +
      "JOIN sharing_prefs s ON s.user_id = p.user_id AND s.space_id = m.space_id AND s.share_activity = 1 " +
      "WHERE p.state = 'merged' AND p.confirmed = 1 AND p.merged_at IS NOT NULL " +
      "AND p.merged_at >= ? AND p.merged_at < ? " +
      (input.spaceId === undefined ? "" : "AND m.space_id = ? ") +
      "ORDER BY m.space_id ASC, p.user_id ASC, p.merged_at ASC",
  );
  return (await bindWeek(statement, input).all<ScoreRow>()).results;
}

/**
 * Approved lessons per member per pod in the window - one query, grouped (AUD-04).
 * @param {Db} db
 * @param {{ week: WeekWindow, spaceId?: string }} input
 * @returns {Promise<Map<string, number>>} keyed `${space_id}\u0000${user_id}`
 */
async function lessonCountsForWeek(db: Db, input: { week: WeekWindow; spaceId?: string }): Promise<Map<string, number>> {
  const statement = db.prepare(
    "SELECT m.space_id AS space_id, l.user_id AS user_id, COUNT(*) AS n FROM lessons l " +
      "JOIN space_members m ON m.user_id = l.user_id " +
      "JOIN sharing_prefs s ON s.user_id = l.user_id AND s.space_id = m.space_id AND s.share_activity = 1 " +
      "WHERE l.approved_at IS NOT NULL AND l.approved_at >= ? AND l.approved_at < ? " +
      (input.spaceId === undefined ? "" : "AND m.space_id = ? ") +
      "GROUP BY m.space_id, l.user_id",
  );
  const rows = (await bindWeek(statement, input).all<{ space_id: string; user_id: string; n: number }>()).results;
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(`${row.space_id}\u0000${row.user_id}`, Number(row.n));
  return counts;
}

/**
 * One member's score in one pod for one week.
 * @param {Db} db
 * @param {{ spaceId: string, userId: string, week: WeekWindow }} input
 * @returns {Promise<ScoreBreakdown>}
 */
export async function memberScore(
  db: Db,
  input: { spaceId: string; userId: string; week: WeekWindow },
): Promise<ScoreBreakdown> {
  const rows = (await scoreRowsForWeek(db, { week: input.week, spaceId: input.spaceId })).filter(
    (row) => row.user_id === input.userId,
  );
  const lessons = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM lessons WHERE user_id = ? AND approved_at IS NOT NULL " +
        "AND approved_at >= ? AND approved_at < ?",
    )
    .bind(input.userId, input.week.start, input.week.end)
    .first<{ n: number }>();
  return scoreRows(rows, Number(lessons?.n ?? 0));
}

/**
 * Every sharing member's score for one pod and one week, in two queries (AUD-04).
 * @param {Db} db
 * @param {{ spaceId: string, week: WeekWindow }} input
 * @returns {Promise<Map<string, ScoreBreakdown>>} keyed by user id
 */
export async function podScores(
  db: Db,
  input: { spaceId: string; week: WeekWindow },
): Promise<Map<string, ScoreBreakdown>> {
  const rows = await scoreRowsForWeek(db, { week: input.week, spaceId: input.spaceId });
  const lessons = await lessonCountsForWeek(db, { week: input.week, spaceId: input.spaceId });

  const byMember = new Map<string, ScoreRow[]>();
  for (const row of rows) {
    const list = byMember.get(row.user_id) ?? [];
    list.push(row);
    byMember.set(row.user_id, list);
  }

  const scores = new Map<string, ScoreBreakdown>();
  for (const [userId, list] of byMember) {
    scores.set(userId, scoreRows(list, lessons.get(`${input.spaceId}\u0000${userId}`) ?? 0));
  }
  return scores;
}

/**
 * GET /api/v1/spaces/:id/leaderboard - members only, shared members only.
 *
 * `week=current` (default) scores this week so far; any other value reads a stored snapshot,
 * because a finished week is frozen and never rewritten (tech-spec "Lifecycle").
 *
 * The payload carries the ranked members and nothing about the ones who are not ranked: no
 * names, no counts (AUD-01, D22). A list of who is *not* sharing is still a list of people, and
 * a count of them is still a number the pod never asked for; the Members tab is where a sharing
 * choice is visible, and that is the only place it appears.
 */
export async function spacesLeaderboard(ctx: RouteContext): Promise<Response> {
  const found = await podFor(ctx.env.DB, ctx.params["id"] ?? "", ctx.member.id);
  if (found === null) return jsonError(404, "not_found");

  const requested = (ctx.url.searchParams.get("week") ?? "current").trim();
  const current = isoWeek(ctx.now);

  if (requested !== "current" && requested !== current.key) {
    const snapshots = (
      await ctx.env.DB.prepare(
        "SELECT s.member_id AS member_id, u.login AS login, s.score AS score, s.frozen AS frozen " +
          "FROM leaderboard_snapshots s JOIN users u ON u.id = s.member_id " +
          "JOIN sharing_prefs p ON p.user_id = s.member_id AND p.space_id = s.space_id AND p.share_activity = 1 " +
          "WHERE s.space_id = ? AND s.week = ? ORDER BY s.score DESC, u.login ASC",
      )
        .bind(found.pod.id, requested)
        .all<{ member_id: string; login: string; score: number; frozen: number }>()
    ).results;

    if (snapshots.length === 0) return jsonError(404, "week_not_found");
    return json(
      200,
      {
        id: found.pod.id,
        name: found.pod.name,
        week: requested,
        frozen: Number(snapshots[0]?.frozen ?? 0) === 1,
        weights: { merged: WEIGHT_MERGED, first_time: WEIGHT_FIRST_TIME, lesson: WEIGHT_LESSON },
        rows: snapshots.map((row, index) => ({
          rank: index + 1,
          login: row.login,
          you: row.member_id === ctx.member.id,
          score: Number(row.score),
          score_display: n(Number(row.score)),
        })),
      },
      { "cache-control": "no-store" },
    );
  }

  // This week: computed live, so a merge shows up at the next page load rather than at 02:00.
  // Two queries for the whole pod, not three per member: at twenty members the per-member loop
  // was 62 D1 queries against a free-tier limit of 50 (AUD-04).
  const members = await memberRows(ctx.env.DB, found.pod.id);
  const sharing = members.filter((member) => Number(member.sharing) === 1);
  const scores = await podScores(ctx.env.DB, { spaceId: found.pod.id, week: current });

  const scored = sharing.map((member) => ({
    login: member.login,
    you: member.user_id === ctx.member.id,
    ...(scores.get(member.user_id) ?? NO_SCORE),
  }));
  scored.sort((a, b) => b.score - a.score || a.login.localeCompare(b.login));

  // ---- FEAT-AML (L1-L4): the season - eight frozen weeks plus this week as it stands --------
  // Built from leaderboard_snapshots (score only; the frozen weeks are never rewritten) and the
  // live score this route already computed. One extra query for the eight frozen weeks, and the
  // members who share are the only names in it. A week the pod did not exist yet is absent.
  const thisMonday = Date.parse(current.start);
  const podCreatedMs = Date.parse(found.pod.created_at);
  const weekWindows: { key: string; start: string; end: string; startMs: number; live: boolean }[] = [];
  for (let back = LEADERBOARD_FROZEN_WEEKS; back >= 0; back -= 1) {
    const startMs = thisMonday - back * 7 * DAY_MS;
    const key = isoWeek(new Date(startMs).toISOString()).key;
    if (startMs + 7 * DAY_MS <= podCreatedMs) continue;
    weekWindows.push({
      key,
      start: new Date(startMs).toISOString(),
      end: new Date(startMs + 7 * DAY_MS).toISOString(),
      startMs,
      live: back === 0,
    });
  }
  const frozenKeys = weekWindows.filter((week) => !week.live).map((week) => week.key);
  const snapshotByWeek = new Map<string, Map<string, number>>();
  if (frozenKeys.length > 0) {
    const snapshotRows = (
      await ctx.env.DB.prepare(
        `SELECT week AS week, member_id AS member_id, score AS score FROM leaderboard_snapshots ` +
          `WHERE space_id = ? AND week IN (${frozenKeys.map(() => "?").join(", ")})`,
      )
        .bind(found.pod.id, ...frozenKeys)
        .all<{ week: string; member_id: string; score: number }>()
    ).results;
    for (const row of snapshotRows) {
      const map = snapshotByWeek.get(row.week) ?? new Map<string, number>();
      map.set(row.member_id, Number(row.score));
      snapshotByWeek.set(row.week, map);
    }
  }

  const liveScoreByLogin = new Map(scored.map((row) => [row.login, row.score]));
  const seasonWeeks = weekWindows.map((week) => {
    const ordered = sharing
      .map((member) => ({
        login: member.login,
        you: member.user_id === ctx.member.id,
        score: week.live ? (liveScoreByLogin.get(member.login) ?? 0) : Number(snapshotByWeek.get(week.key)?.get(member.user_id) ?? 0),
      }))
      .sort((a, b) => b.score - a.score || a.login.localeCompare(b.login));
    // Equal points share a rank, and equal scores are ordered by name so no two rows collide.
    const rows: { login: string; you: boolean; score: number; score_display: string; rank: number }[] = [];
    let previousScore: number | null = null;
    let rank = 0;
    ordered.forEach((entry, index) => {
      if (previousScore === null || entry.score !== previousScore) rank = index + 1;
      previousScore = entry.score;
      rows.push({ ...entry, score_display: n(entry.score), rank });
    });
    return {
      key: week.key,
      label: week.live ? "This week" : shortDay(week.start),
      start: week.start,
      live: week.live,
      rows,
    };
  });

  const seasonMembers = sharing.map((member) => {
    const cells = seasonWeeks.map((week) => {
      const foundRow = week.rows.find((row) => row.login === member.login);
      const score = foundRow?.score ?? 0;
      const rank = foundRow?.rank ?? 0;
      return {
        week: week.key,
        live: week.live,
        score,
        score_display: n(score),
        rank,
        won: !week.live && rank === 1 && score > 0,
      };
    });
    const frozenCells = cells.filter((cell) => !cell.live);
    let streak = 0;
    for (let index = frozenCells.length - 1; index >= 0; index -= 1) {
      if ((frozenCells[index]?.score ?? 0) > 0) streak += 1;
      else break;
    }
    const bestIndex = cells.reduce((at, cell, index) => (cell.score > (cells[at]?.score ?? -1) ? index : at), 0);
    const best = cells[bestIndex]?.score ?? 0;
    const bestYear = seasonWeeks[bestIndex];
    return {
      login: member.login,
      you: member.user_id === ctx.member.id,
      total: cells.reduce((sum, cell) => sum + cell.score, 0),
      total_display: n(cells.reduce((sum, cell) => sum + cell.score, 0)),
      weeks_won: cells.filter((cell) => cell.won).length,
      best,
      best_week: best > 0 && bestYear !== undefined ? bestYear.label : "",
      best_week_key: best > 0 && bestYear !== undefined ? bestYear.key : "",
      streak,
      cells,
    };
  });

  const liveWeek = seasonWeeks[seasonWeeks.length - 1];
  const onBoard = (liveWeek?.rows ?? []).filter((row) => row.score > 0).length;

  return json(
    200,
    {
      id: found.pod.id,
      name: found.pod.name,
      week: current.key,
      week_start_display: nDate(current.start),
      frozen: false,
      weights: { merged: WEIGHT_MERGED, first_time: WEIGHT_FIRST_TIME, lesson: WEIGHT_LESSON },
      rows: scored.map((row, index) => ({
        rank: index + 1,
        login: row.login,
        you: row.you,
        score: row.score,
        score_display: n(row.score),
        merged: row.merged,
        first_time: row.first_time,
        lessons: row.lessons,
        own_repo: row.own_repo_excluded,
        own_repo_display: row.own_repo_excluded === 0 ? "" : `${n(row.own_repo_excluded)} in your own repos, not scored`,
        folded: row.folded,
      })),
      // ---- FEAT-AML (L1-L4) -------------------------------------------------------------
      members_order: sharing.map((member) => member.login),
      day_of_week: ((new Date(ctx.now).getUTCDay() + 6) % 7) + 1,
      days_in_week: 7,
      season: {
        weeks: seasonWeeks.map((week) => ({ key: week.key, label: week.label, start: week.start, live: week.live })),
        chart: seasonWeeks,
        members: seasonMembers,
        on_board: onBoard,
      },
    },
    { "cache-control": "no-store" },
  );
}

/**
 * The nightly snapshot: this week's score for every sharing member of every pod, written with
 * `frozen = 0`, and every week before this one frozen at `1` and never rewritten.
 *
 * A finished week is **finalised**, not merely frozen (AUD-06): the numbers written for it are
 * recomputed from the record as it stands once the week is over, and only then frozen. Freezing
 * what Sunday morning's run happened to see is how a merge at Sunday 13:00 scored 3 on the live
 * leaderboard and 0 for ever in the history - the week it belongs to had already been stamped
 * immutable, so nothing would ever correct it.
 * @param {Db} db
 * @param {string} now
 * @returns {Promise<{ spaces: number, rows: number, frozen: number }>}
 */
export async function snapshotLeaderboards(
  db: Db,
  now: string,
  options: { instanceUrl?: string } = {},
): Promise<{ spaces: number; rows: number; frozen: number }> {
  const current = isoWeek(now);
  // FEAT-PDC (D26): the pod's name and weekly-channel switch ride on this one read (no new query).
  const spaces = (
    await db
      .prepare(
        "SELECT s.id AS id, s.name AS name, c.post_weekly AS post_weekly, c.broken AS channel_broken, " +
          "c.space_id AS channel_space FROM spaces s LEFT JOIN pod_channels c ON c.space_id = s.id",
      )
      .all<{
        id: string;
        name: string;
        post_weekly: number | null;
        channel_broken: number | null;
        channel_space: string | null;
      }>()
  ).results;
  const members = await sharingMembersByPod(db);

  const SCORE_INSERT =
    "INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) " +
    "VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(space_id, week, member_id) DO UPDATE SET " +
    "score = excluded.score, computed_at = excluded.computed_at WHERE leaderboard_snapshots.frozen = 0";

  // One pass over the whole fleet: the members of every pod in one query, the week's rows in
  // another, the lessons in a third, and one batched write. The per-member version was 83 D1
  // queries at twenty members before it had written a row (AUD-04).
  const scoreboard = await podScoresByPod(db, current);
  const writes = [];
  for (const space of spaces) {
    for (const member of members.get(space.id) ?? []) {
      const score = scoreboard.get(`${space.id}\u0000${member.user_id}`)?.score ?? 0;
      writes.push(db.prepare(SCORE_INSERT).bind(space.id, current.key, member.user_id, score, now));
    }
  }
  if (writes.length > 0) await db.batch(writes);

  // Weeks that are over but not yet final: recompute each one as it now stands, then freeze it.
  // This is the run that lands on Monday 02:00 and settles the week that ended on Sunday night,
  // with Sunday afternoon's merges in it.
  const finished = (
    await db
      .prepare(
        "SELECT DISTINCT space_id AS space_id, week AS week FROM leaderboard_snapshots " +
          "WHERE week < ? AND frozen = 0 ORDER BY week ASC",
      )
      .bind(current.key)
      .all<{ space_id: string; week: string }>()
  ).results;

  let frozenRows = 0;
  const byWeek = new Map<string, string[]>();
  for (const row of finished) {
    const pods = byWeek.get(row.week) ?? [];
    pods.push(row.space_id);
    byWeek.set(row.week, pods);
  }

  for (const [week, podIds] of byWeek) {
    const window = weekWindow(week);
    const finalScores = await podScoresByPod(db, window);
    const updates = [];
    let frozenHere = 0;
    for (const spaceId of podIds) {
      for (const member of members.get(spaceId) ?? []) {
        const score = finalScores.get(`${spaceId}\u0000${member.user_id}`)?.score ?? 0;
        updates.push(
          db
            .prepare(
              "UPDATE leaderboard_snapshots SET score = ?, computed_at = ?, frozen = 1 " +
                "WHERE space_id = ? AND week = ? AND member_id = ? AND frozen = 0",
            )
            .bind(score, now, spaceId, week, member.user_id),
        );
        frozenHere += 1;
      }

      // FEAT-PDC (D26): the weekly result is written by the run that freezes the week. Top three
      // sharing members with scores, and how many scored; nobody else is named. Only members who
      // share are in `members`, so D22 holds by construction.
      const pod = spaces.find((entry) => entry.id === spaceId);
      if (pod !== undefined && Number(pod.post_weekly) === 1 && Number(pod.channel_broken) !== 1) {
        const scored: WeeklyEntry[] = (members.get(spaceId) ?? [])
          .map((member) => ({
            login: member.login,
            score: finalScores.get(`${spaceId}\u0000${member.user_id}`)?.score ?? 0,
          }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.login.localeCompare(b.login));
        const link = podLink(options.instanceUrl ?? "", spaceId, "leaderboard");
        const queued = enqueuePostSql({
          spaceId,
          kind: "weekly",
          dedupKey: `weekly:${spaceId}:${week}`,
          body: weeklyBody(pod.name, week, scored.slice(0, 3), scored.length, link),
          createdAt: now,
        });
        updates.push(db.prepare(queued.sql).bind(...queued.values));
      }
    }
    if (updates.length > 0) await db.batch(updates);
    frozenRows += frozenHere;
  }

  // Anything else still holding an older week open is frozen as it stands: a snapshot for a week
  // nobody has data for must not stay writeable for ever.
  frozenRows += affectedRows(
    await db.prepare("UPDATE leaderboard_snapshots SET frozen = 1 WHERE week < ? AND frozen = 0").bind(current.key).run(),
  );

  return { spaces: spaces.length, rows: writes.length + frozenRows, frozen: frozenRows };
}

/**
 * The pod-scoped members who share, for every pod, in one query.
 * @param {Db} db
 * @returns {Promise<Map<string, { user_id: string, login: string }[]>>} keyed by pod id
 */
async function sharingMembersByPod(db: Db): Promise<Map<string, { user_id: string; login: string }[]>> {
  const rows = (
    await db
      .prepare(
        "SELECT m.space_id AS space_id, m.user_id AS user_id, u.login AS login FROM space_members m " +
          "JOIN users u ON u.id = m.user_id " +
          "JOIN sharing_prefs p ON p.space_id = m.space_id AND p.user_id = m.user_id AND p.share_activity = 1 " +
          "ORDER BY m.space_id ASC, m.joined_at ASC, u.login ASC",
      )
      .all<{ space_id: string; user_id: string; login: string }>()
  ).results;

  const byPod = new Map<string, { user_id: string; login: string }[]>();
  for (const row of rows) {
    const list = byPod.get(row.space_id) ?? [];
    list.push({ user_id: row.user_id, login: row.login });
    byPod.set(row.space_id, list);
  }
  return byPod;
}

/**
 * Every sharing member's score in every pod for one week, in two queries (AUD-04).
 * @param {Db} db
 * @param {WeekWindow} week
 * @returns {Promise<Map<string, ScoreBreakdown>>} keyed `${space_id}\u0000${user_id}`
 */
async function podScoresByPod(db: Db, week: WeekWindow): Promise<Map<string, ScoreBreakdown>> {
  const rows = await scoreRowsForWeek(db, { week });
  const lessons = await lessonCountsForWeek(db, { week });

  const grouped = new Map<string, ScoreRow[]>();
  for (const row of rows) {
    const key = `${row.space_id}\u0000${row.user_id}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }

  const scores = new Map<string, ScoreBreakdown>();
  for (const [key, list] of grouped) {
    scores.set(key, scoreRows(list, lessons.get(key) ?? 0));
  }
  return scores;
}

/** Exposed for the nightly run and the tests. */
export type { SharedPrRow };
export type { MemberRow };
