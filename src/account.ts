import { json, jsonError } from "./http.ts";
import type { Env } from "./env.ts";
import type { Db } from "./d1.ts";
import type { Member } from "./sync.ts";
import type { Caller } from "./session.ts";
import { SESSION_COOKIE, clearedCookie, deleteSession } from "./session.ts";
import { listTokens, createToken, revokeToken, type TokenPermission } from "./tokens.ts";
import { syncView } from "./dashboard.ts";
import { syncProgress } from "./sync.ts";
import { deletionPlan } from "./deletion.ts";
// feature lane 2 (FEAT-2): a pod review request names two members, the one who asked and the one
// who took it. Delete-account settles the reviewer's side first (F2-R9, F2-R13).
import { detachReviewerStatements } from "./reviews-lifecycle.ts";

/**
 * The member's own account surface: profile and token status, the two personal-token
 * actions, disconnect, delete, and the appearance choice that moved off the device in M3.
 *
 * Every route here is session-only (`S` in the route table) except listing tokens, which is
 * also open to a read token so an agent can check its own credential. A delete is the one
 * destructive action in the product, and it is the member's alone: another member's id
 * cannot reach it because the id is never in the path.
 */

export interface AccountContext {
  request: Request;
  env: Env;
  url: URL;
  member: Member;
  now: string;
  caller: Caller;
}

/**
 * GET /api/v1/me - profile, GitHub connection state and sync state. The token itself is
 * never part of any answer; only whether one exists, its status and when it was made.
 * @param {AccountContext} ctx
 * @returns {Promise<Response>}
 */
export async function meGet(ctx: AccountContext): Promise<Response> {
  const row = await ctx.env.DB.prepare(
    "SELECT status, last_verified_at, created_at FROM tokens WHERE user_id = ?",
  )
    .bind(ctx.member.id)
    .first<{ status: string; last_verified_at: string | null; created_at: string }>();

  const sync = syncView(await syncProgress(ctx.env.DB, ctx.member));

  return json(
    200,
    {
      user: { login: ctx.member.login, github_id: ctx.member.githubId },
      github: {
        connected: row !== null,
        status: row?.status ?? "none",
        last_verified_at: row?.last_verified_at ?? null,
        connected_at: row?.created_at ?? null,
      },
      sync,
      // Which credential the request arrived on, so the interface can tell a session from a
      // token without guessing.
      via: ctx.caller.via,
      permission: ctx.caller.permission,
    },
    { "cache-control": "no-store" },
  );
}

/**
 * PUT /api/v1/me/appearance - theme and mode, on the account (D21: the choice belongs to the
 * member; M3 moves it off the device).
 * @param {AccountContext} ctx
 * @returns {Promise<Response>}
 */
export async function appearancePut(ctx: AccountContext): Promise<Response> {
  let body: { variant?: unknown; mode?: unknown };
  try {
    body = (await ctx.request.json()) as { variant?: unknown; mode?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }

  const variant = typeof body.variant === "string" ? body.variant : "";
  const mode = typeof body.mode === "string" ? body.mode : "";
  if (!["riso", "ember", "tide"].includes(variant)) return jsonError(400, "invalid_variant");
  if (!["dark", "light"].includes(mode)) return jsonError(400, "invalid_mode");

  await ctx.env.DB.prepare(
    "INSERT INTO member_settings (user_id, variant, mode, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(user_id) DO UPDATE SET variant = excluded.variant, mode = excluded.mode, updated_at = excluded.updated_at",
  )
    .bind(ctx.member.id, variant, mode, ctx.now)
    .run();

  return json(200, { variant, mode }, { "cache-control": "no-store" });
}

/**
 * GET /api/v1/me/appearance - the account's choice, or null when the member has never
 * made one (the interface then keeps the device value).
 * @param {AccountContext} ctx
 * @returns {Promise<Response>}
 */
export async function appearanceGet(ctx: AccountContext): Promise<Response> {
  const row = await ctx.env.DB.prepare("SELECT variant, mode FROM member_settings WHERE user_id = ?")
    .bind(ctx.member.id)
    .first<{ variant: string; mode: string }>();
  return json(200, { appearance: row === null ? null : { variant: row.variant, mode: row.mode } }, {
    "cache-control": "no-store",
  });
}

/**
 * DELETE /api/v1/me/github - disconnect. The stored token goes, the data stays, the sync
 * stops because there is nothing left to make it with (tech-spec "Lifecycle").
 * @param {AccountContext} ctx
 * @returns {Promise<Response>}
 */
export async function disconnectGithub(ctx: AccountContext): Promise<Response> {
  await ctx.env.DB.prepare("DELETE FROM tokens WHERE user_id = ?").bind(ctx.member.id).run();
  return json(200, { connected: false }, { "cache-control": "no-store" });
}

/**
 * Every table in the schema that holds a reference to a member, and what delete-account does
 * about it. The A15 test reads this AND the schema, so a table added without a decision fails
 * the test rather than leaving rows behind (review finding b).
 *
 * Three fates are not "delete", and they are the only three:
 *  - `spaces` outlives its owner (handed over, or deleted when nobody is left);
 *  - `space_repos` is attribution on a pod that stays (it moves to that pod's owner);
 *  - `repos` is keyed on GitHub's repo id and another member may track the same repo.
 *
 * Everything else is deleted, and *which* tables those are is read from the schema at delete
 * time rather than listed here (AUD-02/AUD-03/AUD-21): the list below decides the three
 * exceptions, `deletionPlan` decides the work. A table added to the schema tomorrow is deleted
 * without an edit here, and the A15 test fails if it is pod-scoped and unhandled.
 */
export const MEMBER_TABLE_DECISIONS: Record<
  string,
  "delete" | "transfer-to-successor" | "reassign-to-pod-owner" | "shared"
> = {
  users: "delete",
  sessions: "delete",
  api_tokens: "delete",
  tokens: "delete",
  pull_requests: "delete",
  pr_events: "delete",
  review_rounds: "delete",
  member_pr_state: "delete",
  issues_authored: "delete",
  alerts: "delete",
  alert_prefs: "delete",
  member_settings: "delete",
  sharing_prefs: "delete",
  leaderboard_snapshots: "delete",
  space_members: "delete",
  join_attempts: "delete",
  sync_cursors: "delete",
  sync_runs: "delete",
  claims: "delete",
  lessons: "delete",
  // A pod outlives its owner: the pod itself is handed to the longest-standing member, or
  // deleted when there is nobody to hand it to.
  spaces: "transfer-to-successor",
  // Which member added a repo to a pod's list is attribution, not ownership: the pod still
  // tracks the repo, so the attribution passes to the pod's owner rather than the repo being
  // quietly untracked for everybody else.
  space_repos: "reassign-to-pod-owner",
  // The record of a pod's last issue refresh names the member whose connection did it. It goes
  // with that member: the pod's next refresh re-creates it with whoever's turn it is.
  pod_issue_sync: "delete",
  // M8: a member's credit ledger goes with them. A pod's totals are recomputed from who is left,
  // and the pod owner's audit view never invents an entry for somebody who has gone.
  credit_entries: "delete",
  // M4c: a member's standing in a pod's rotation, the turns offered to them, and the skips they
  // recorded. All three go with the member; the pod's queue is rebuilt from who is left.
  rotation_members: "delete",
  rotation_turns: "delete",
  rotation_skips: "delete",
  // feature lane 2 (FEAT-2). A pod review request names two members: the requester's rows go with
  // the plan, and the rows where the member is the reviewer are settled first by
  // `detachReviewerStatements` (a held request goes back to the pool; a finished one keeps its
  // outcome for the member who asked, with the reviewer's name taken off it).
  pod_review_requests: "delete",
  // The terms in force when a claim was made, and the record of who changed a task's terms. The
  // first goes with its claim; the second is the member's own act, recorded with their id.
  claim_terms: "delete",
  task_term_changes: "delete",
  // The turn length a repository's owner set belongs to the pod's tracking of that repository, not
  // to the member: it stays, and the attribution moves to the pod's owner with the rest of the
  // attribution. Deleting the row instead would silently reset the turn length to a week for
  // everybody still in the pod.
  rotation_repo_settings: "reassign-to-pod-owner",
  // FEAT-MCP2 (D18a): the write-call log goes with the member at once: deleting the account drops
  // every row of it with the tokens and rows it names.
  mcp_calls: "delete",
  // FEAT-1: what a member follows, and the issues their own refresh cached, are theirs alone -
  // nothing about them is shown to anybody else, so there is nothing to hand on.
  followed_repos: "delete",
  followed_issues: "delete",
  // Repos are keyed on GitHub's repo id, not on a member, and another member may track the
  // same one.
  repos: "shared",
};

/**
 * The statements that take a member's own rows out, in an order the foreign keys accept.
 *
 * Read from the schema (`deletionPlan`), so `credit_entries` is emptied before `pull_requests`
 * because it points at one, and a table nobody remembered to list is still handled. The old
 * hand-ordered list deleted the member's pull requests before their credit entries and answered
 * 500 for every member the credits feature had given anything to (AUD-03).
 * @param {Db} db
 * @param {string} userId
 * @returns {Promise<{ sql: string, values: unknown[] }[]>}
 */
async function memberDeleteStatements(
  db: Db,
  userId: string,
): Promise<{ sql: string; values: unknown[] }[]> {
  const plan = await deletionPlan(db, "users", userId);
  return plan.filter((entry) => {
    const table = /^DELETE FROM (\w+)/.exec(entry.sql)?.[1] ?? "";
    return (MEMBER_TABLE_DECISIONS[table] ?? "delete") === "delete";
  });
}

/**
 * DELETE /api/v1/me - delete the account and every row that holds the member's id.
 *
 * **All or nothing.** The statements run as one D1 batch, which is a transaction: if any of
 * them fails, none of them happened and the account is exactly as it was. That is the fix for
 * the review's finding (a) - the previous version ran the deletes one at a time, so a missing
 * table left the member's pull requests, tokens, sessions and memberships gone while the
 * account itself survived.
 *
 * Spaces this member owns pass to the longest-standing remaining member, or are deleted when
 * they have none (tech-spec "Lifecycle"). Repos are shared rows keyed on GitHub's repo id and
 * carry no user id, so they stay.
 */
export async function deleteAccount(ctx: AccountContext): Promise<Response> {
  const db = ctx.env.DB;
  const userId = ctx.member.id;

  /** @type {{ sql: string, values: unknown[] }[]} */
  const plan: { sql: string; values: unknown[] }[] = [];

  // 1. Read first: which pods they own, and who takes each one.
  const owned = (await db.prepare("SELECT id FROM spaces WHERE owner_id = ?").bind(userId).all<{ id: string }>())
    .results;

  for (const space of owned) {
    const successor = await db
      .prepare("SELECT user_id FROM space_members WHERE space_id = ? AND user_id != ? ORDER BY joined_at ASC LIMIT 1")
      .bind(space.id, userId)
      .first<{ user_id: string }>();

    if (successor === null) {
      // Nobody to hand it to: the pod goes, with every table scoped to it (from the schema).
      plan.push(...(await deletionPlan(db, "spaces", space.id)));
      plan.push({ sql: "DELETE FROM spaces WHERE id = ?", values: [space.id] });
    } else {
      plan.push({ sql: "UPDATE spaces SET owner_id = ? WHERE id = ?", values: [successor.user_id, space.id] });
      plan.push({
        sql: "UPDATE space_members SET role = 'owner' WHERE space_id = ? AND user_id = ?",
        values: [space.id, successor.user_id],
      });
    }
  }

  // 2. Attribution on other pods' repo lists moves to those pods' owners, so the pods keep
  // tracking the repos and no row is left pointing at a member who is about to go.
  plan.push({
    sql:
      "UPDATE space_repos SET added_by = (SELECT s.owner_id FROM spaces s WHERE s.id = space_repos.space_id) " +
      "WHERE added_by = ?",
    values: [userId],
  });
  // FEAT-CR: same rule for a repository's turn length, which is the pod's setting rather than the
  // member's - the pod keeps the length it was given, and the row stops naming a member who is
  // about to be gone.
  plan.push({
    sql:
      "UPDATE rotation_repo_settings SET set_by = (SELECT s.owner_id FROM spaces s WHERE s.id = rotation_repo_settings.space_id) " +
      "WHERE set_by = ?",
    values: [userId],
  });

  // feature lane 2 (FEAT-2): the pod review requests where this member is the REVIEWER. The plan
  // below follows the requester and removes the member's own requests; these run first, in the
  // same transaction, so no row is left naming a member who is about to be gone (F2-R9).
  plan.push(...detachReviewerStatements(userId, ctx.now));

  // 3. Their own rows, in the order the foreign keys require: read from the schema, so a credit
  // entry goes before the pull request it points at and a table added later is not missed.
  plan.push(...(await memberDeleteStatements(db, userId)));
  plan.push({ sql: "DELETE FROM users WHERE id = ?", values: [userId] });

  try {
    // One transaction. D1 runs a batch atomically, so a failure here changes nothing.
    await db.batch(plan.map((entry) => db.prepare(entry.sql).bind(...entry.values)));
  } catch (error) {
    return json(
      500,
      {
        error: "delete_failed",
        detail:
          "Nothing was deleted: the whole deletion is one transaction, so your account is exactly as it was. " +
          "This is a fault in the product, not something you did.",
        reason: error instanceof Error ? error.message : String(error),
      },
      { "cache-control": "no-store" },
    );
  }

  return new Response(null, {
    status: 204,
    headers: { "set-cookie": clearedCookie(SESSION_COOKIE), "cache-control": "no-store" },
  });
}

/* --------------------------------------------------------------------------- */
/* Personal API tokens                                                           */
/* --------------------------------------------------------------------------- */

/** @param {AccountContext} ctx @returns {Promise<Response>} */
export async function tokensGet(ctx: AccountContext): Promise<Response> {
  const rows = await listTokens(ctx.env.DB, ctx.member);
  // FEAT-MCP2 (D18a): the last 20 write calls made through the member's tokens, for the token
  // card's transparency list ("rotation_extend in Rocket Pod, 2 hours ago, ok"). Only the
  // caller's own rows; the tool name, the pod's name (when it still exists) and the outcome.
  const calls = (
    await ctx.env.DB.prepare(
      "SELECT c.id AS id, c.tool AS tool, c.space_id AS space_id, s.name AS space_name, c.outcome AS outcome, c.at AS at " +
        "FROM mcp_calls c LEFT JOIN spaces s ON s.id = c.space_id WHERE c.user_id = ? " +
        "ORDER BY c.at DESC, c.id DESC LIMIT 20",
    )
      .bind(ctx.member.id)
      .all<{ id: string; tool: string; space_id: string | null; space_name: string | null; outcome: string; at: string }>()
  ).results;
  return json(
    200,
    {
      tokens: rows.map((row) => ({
        id: row.id,
        name: row.name,
        permission: row.permission,
        created_at: row.created_at,
        last_used_at: row.last_used_at,
        revoked_at: row.revoked_at,
      })),
      recent_calls: calls.map((call) => ({
        id: call.id,
        tool: call.tool,
        space_id: call.space_id,
        space_name: call.space_name,
        outcome: call.outcome,
        at: call.at,
      })),
    },
    { "cache-control": "no-store" },
  );
}

/**
 * POST /api/v1/settings/tokens - create one, return it once.
 * @param {AccountContext} ctx
 * @returns {Promise<Response>}
 */
export async function tokensPost(ctx: AccountContext): Promise<Response> {
  let body: { name?: unknown; permission?: unknown };
  try {
    body = (await ctx.request.json()) as { name?: unknown; permission?: unknown };
  } catch {
    return jsonError(400, "invalid_body");
  }

  const name = (typeof body.name === "string" ? body.name : "").trim().slice(0, 60) || "Unnamed token";
  const permission: TokenPermission = body.permission === "write" ? "write" : "read";

  const created = await createToken(ctx.env.DB, ctx.member, { name, permission }, ctx.now);
  return json(201, { token: created.token, id: created.id, name: created.name, permission: created.permission, created_at: created.created_at }, {
    "cache-control": "no-store",
  });
}

/**
 * DELETE /api/v1/settings/tokens?id= - revoke one of the caller's own.
 * @param {AccountContext} ctx
 * @returns {Promise<Response>}
 */
export async function tokensDelete(ctx: AccountContext): Promise<Response> {
  const id = (ctx.url.searchParams.get("id") ?? "").trim();
  if (id === "") return jsonError(400, "missing_id");
  const revoked = await revokeToken(ctx.env.DB, ctx.member, id, ctx.now);
  if (!revoked) return jsonError(404, "not_found");
  return json(200, { id, revoked: true }, { "cache-control": "no-store" });
}

/**
 * POST /api/v1/logout - end this session. Idempotent: no session, no complaint.
 * @param {AccountContext} ctx
 * @returns {Promise<Response>}
 */
export async function logoutPost(ctx: AccountContext): Promise<Response> {
  if (ctx.caller.sessionIdHash !== null) await deleteSession(ctx.env.DB, ctx.caller.sessionIdHash);
  return new Response(null, { status: 204, headers: { "set-cookie": clearedCookie(SESSION_COOKIE) } });
}
