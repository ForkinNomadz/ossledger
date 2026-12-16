import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { ROUTES } from "../../src/routes.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";

/**
 * A13, the table walk: every route in the Worker's real table is called as member B while
 * carrying member A's ids, and must answer as the scope rule says - refused, empty, or acting
 * on B alone.
 *
 * The test is written so that adding a route without deciding what it means FAILS here rather
 * than passing quietly: the expectations list is compared against `ROUTES` in both directions.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };
const ORIGIN = "https://ossledger.test";

interface Expectation {
  key: string;
  /** What the route must answer for B carrying A's ids. */
  status: number;
  /** What must be true afterwards, checked by the caller. */
  check?: (result: { body: unknown; handle: SqliteDb }) => void;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: unknown;
  /** OAuth routes are addressed without a session and with a wrong state on purpose. */
  anonymous?: boolean;
  /**
   * FEAT-1: the one route in the table that resolves a repository against GitHub before it
   * writes. The stub is installed for this call only, so the route's own scope rule is what is
   * being tested rather than the network.
   */
  githubPublic?: { owner: string; name: string; id: number };
  /**
   * FEAT-1: state the route needs before it can be judged on its scope rule - here, that the
   * caller has a GitHub connection of their own. It runs after the fixture and before the call,
   * so no other route's expectation is disturbed by it.
   */
  prepare?: (handle: SqliteDb) => Promise<void>;
}

/** A's world: one PR with an event, a hide row, a token, an alert and an appearance. */
async function fixture(): Promise<{ handle: SqliteDb; prId: string; tokenId: string }> {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, primary_language) VALUES ('5001', 'acme', 'rocket', 'Rust')").run();
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url, move_state, move_reason, move_since, confirmed) " +
        "VALUES ('pr-a', ?, '5001', 11, 'A''s pull request', 'open', '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/11', 'your_move', 'conflicts_with_base', '2026-12-05T00:00:00Z', 1)",
    )
    .run(A.id);
  handle.raw
    .prepare(
      "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES ('ev-a', 'pr-a', 'commented', 'maint', '2026-12-05T00:00:00Z')",
    )
    .run();
  handle.raw
    .prepare("INSERT INTO member_pr_state (user_id, pr_id, mode, hidden_at, seen_event_at) VALUES (?, 'pr-a', 'handled', '2026-12-06T00:00:00Z', '2026-12-05T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO alerts (id, user_id, type, dedup_key, message, created_at, delivery_status) VALUES ('al-a', ?, 'stale', 'k-a', 'A''s alert', '2026-12-06T00:00:00Z', 'not_requested')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO member_settings (user_id, variant, mode, updated_at) VALUES (?, 'ember', 'dark', '2026-12-06T00:00:00Z')")
    .run(A.id);
  // lane B / M5: A has opted in to Discord (so a B write must not touch it) and a webhook that
  // is only ever stored sealed. B must never see either.
  handle.raw
    .prepare("INSERT INTO alert_prefs (user_id, discord_opt_in, webhook_ciphertext, webhook_iv, key_id) VALUES (?, 1, 'sealed', 'iv', '1')")
    .run(A.id);
  handle.raw
    .prepare(
      "INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at) VALUES ('tok-a', ?, 'hash-a', 'A''s panel', 'read', '2026-12-06T00:00:00Z')",
    )
    .run(A.id);
  // lane B / M6: A has one private lesson, offered to the Standard. B must never see it, mark
  // it, or approve it - and A is the instance owner, so B's queue request is the 403 case.
  handle.raw
    .prepare(
      "INSERT INTO lessons (id, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target, draft_body) " +
        "VALUES ('le-a', ?, 'a public repository', 'A''s private lesson', '2026-12-06T00:00:00Z', 1, 'bundle', 'A draft')",
    )
    .run(A.id);
  await storeToken(handle, m3Env(handle), A.id, "gho_a_private_token");
  await sessionCookie(handle, A.id);

  // M4: A owns a pod and shares with it; B is not in it, so every pod route must answer 404.
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-a', 'A pod', ?, 'CODE-A', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-a', ?, 'owner', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-a', 1)")
    .run(A.id);
  handle.raw
    .prepare(
      "INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) " +
        "VALUES ('sp-a', '2026-W48', ?, 9, '2026-12-01T00:00:00Z', 1)",
    )
    .run(A.id);
  // FEAT-1: A follows a repository of their own, with an issue in the cache their own refresh
  // wrote and a label filter on. B must not read it, unfollow it or relabel it.
  handle.raw
    .prepare(
      "INSERT INTO followed_repos (id, user_id, repo_id, labels, added_at, complete_marker, refreshed_at, outcome, open_total, labels_seen) " +
        "VALUES ('fol-a', ?, '5001', '[\"good first issue\"]', '2026-12-06T00:00:00Z', 'm-a', '2026-12-06T00:00:00Z', 'ok', 1, '[\"good first issue\"]')",
    )
    .run(A.id);
  handle.raw
    .prepare(
      "INSERT INTO followed_issues (follow_id, number, title, labels, url, updated_at, seen_at, seen_marker) " +
        "VALUES ('fol-a', 77, 'A''s followed issue', '[\"good first issue\"]', 'https://github.com/acme/rocket/issues/77', '2026-12-05T00:00:00Z', '2026-12-06T00:00:00Z', 'm-a')",
    )
    .run();

  return { handle, prId: "pr-a", tokenId: "tok-a" };
}

/**
 * A's row counts, so a denial can be checked as "and nothing of A's changed".
 * @param {SqliteDb} handle
 */
function aRows(handle: SqliteDb): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [name, sql] of [
    ["pull_requests", "SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = 'u-a'"],
    ["pr_events", "SELECT COUNT(*) AS n FROM pr_events WHERE pr_id = 'pr-a'"],
    ["member_pr_state", "SELECT COUNT(*) AS n FROM member_pr_state WHERE user_id = 'u-a'"],
    ["alerts", "SELECT COUNT(*) AS n FROM alerts WHERE user_id = 'u-a'"],
    ["api_tokens", "SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = 'u-a' AND revoked_at IS NULL"],
    ["tokens", "SELECT COUNT(*) AS n FROM tokens WHERE user_id = 'u-a'"],
    ["sessions", "SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u-a'"],
    ["member_settings", "SELECT COUNT(*) AS n FROM member_settings WHERE user_id = 'u-a'"],
    ["followed_repos", "SELECT COUNT(*) AS n FROM followed_repos WHERE user_id = 'u-a'"],
    ["followed_issues", "SELECT COUNT(*) AS n FROM followed_issues WHERE follow_id = 'fol-a'"],
  ] as [string, string][]) {
    counts[name] = Number((handle.raw.prepare(sql).get() as { n: number }).n);
  }
  return counts;
}

const EXPECTATIONS: Expectation[] = [
  { key: "GET /", path: "/", status: 200, anonymous: true },
  { key: "GET /health", path: "/health", status: 200, anonymous: true },
  { key: "GET /oauth/github/start", path: "/oauth/github/start", status: 302, anonymous: true },
  {
    key: "GET /oauth/github/callback",
    path: "/oauth/github/callback?code=abc&state=wrong",
    status: 302,
    anonymous: true,
  },
  {
    key: "GET /api/v1/contributions",
    path: "/api/v1/contributions",
    status: 200,
    // A1: zero A rows in any response, not just "a 200".
    check: ({ body }) => {
      assert.deepEqual((body as { contributions: unknown[] }).contributions, [], "B's ledger listed rows that are not theirs");
    },
  },
  {
    key: "POST /api/v1/contributions",
    method: "POST",
    path: "/api/v1/contributions",
    status: 201,
    body: { repo: "acme/rocket", number: 12, title: "B's own", url: "https://github.com/acme/rocket/pull/12" },
    check: ({ handle }) => {
      const row = handle.raw.prepare("SELECT user_id FROM pull_requests WHERE number = 12").get() as { user_id: string };
      assert.equal(row.user_id, B.id, "a create route recorded a row for someone other than the caller");
    },
  },
  {
    key: "GET /api/v1/metrics",
    path: "/api/v1/metrics",
    status: 200,
    check: ({ body }) => {
      const totals = (body as { totals: { contribution_count: number } }).totals;
      assert.equal(totals.contribution_count, 0, "B's metrics counted A's pull requests");
    },
  },
  {
    key: "GET /api/v1/prlist",
    path: "/api/v1/prlist",
    status: 200,
    check: ({ body }) => {
      assert.deepEqual((body as { prs: unknown[] }).prs, [], "B's pull-request list held A's rows");
    },
  },
  {
    key: "GET /api/v1/sync",
    path: "/api/v1/sync",
    status: 200,
    check: ({ body }) => {
      assert.equal((body as { imported: number }).imported, 0, "B's sync status counted A's pull requests");
    },
  },
  { key: "POST /api/v1/sync", method: "POST", path: "/api/v1/sync", status: 409 },
  {
    key: "GET /api/v1/overview",
    path: "/api/v1/overview",
    status: 200,
    check: ({ body }) => {
      const overview = body as { tiles: { key: string; value: number }[]; needs: { rows: unknown[] } };
      assert.deepEqual(overview.tiles.map((tile) => tile.value), [0, 0, 0, 0], "B's Overview counted A's work");
      assert.deepEqual(overview.needs.rows, []);
    },
  },
  {
    key: "GET /api/v1/prs",
    path: "/api/v1/prs?group=needs",
    status: 200,
    check: ({ body }) => {
      assert.deepEqual((body as { rows: unknown[] }).rows, [], "B's list page held A's rows");
      assert.deepEqual((body as { counts: Record<string, number> }).counts, {
        needs: 0,
        waiting: 0,
        own: 0,
        finished: 0,
        hidden: 0,
      });
    },
  },
  { key: "GET /api/v1/prs/detail", path: "/api/v1/prs/detail?id=pr-a", status: 404 },
  {
    key: "GET /api/v1/stats",
    path: "/api/v1/stats",
    status: 200,
    check: ({ body }) => {
      const tiles = (body as { tiles: { value: number }[] }).tiles;
      assert.deepEqual(tiles.map((tile) => tile.value), [0, 0, 0, 0], "B's Stats counted A's work");
    },
  },
  { key: "POST /api/v1/prs/snooze", method: "POST", path: "/api/v1/prs/snooze", status: 404, body: { id: "pr-a" } },
  { key: "POST /api/v1/prs/handle", method: "POST", path: "/api/v1/prs/handle", status: 404, body: { id: "pr-a" } },
  { key: "POST /api/v1/prs/restore", method: "POST", path: "/api/v1/prs/restore", status: 404, body: { id: "pr-a" } },
  { key: "POST /api/v1/logout", method: "POST", path: "/api/v1/logout", status: 204 },
  {
    key: "GET /api/v1/me",
    path: "/api/v1/me",
    status: 200,
    check: ({ body }) => {
      const me = body as { user: { login: string } };
      assert.equal(me.user.login, B.login, "/me answered for the wrong member");
    },
  },
  {
    key: "DELETE /api/v1/me",
    method: "DELETE",
    path: "/api/v1/me",
    status: 204,
    check: ({ handle }) => {
      const aStillThere = handle.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u-a'").get() as { n: number };
      const bGone = handle.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u-b'").get() as { n: number };
      assert.equal(Number(aStillThere.n), 1, "B's delete took A's account");
      assert.equal(Number(bGone.n), 0, "B's delete did not delete B");
    },
  },
  {
    key: "DELETE /api/v1/me/github",
    method: "DELETE",
    path: "/api/v1/me/github",
    status: 200,
    check: ({ handle }) => {
      const aToken = handle.raw.prepare("SELECT COUNT(*) AS n FROM tokens WHERE user_id = 'u-a'").get() as { n: number };
      assert.equal(Number(aToken.n), 1, "B's disconnect deleted A's token");
    },
  },
  {
    key: "GET /api/v1/me/appearance",
    path: "/api/v1/me/appearance",
    status: 200,
    check: ({ body }) => {
      const payload = body as { appearance: unknown };
      assert.equal(payload.appearance, null, "B was given A's appearance");
    },
  },
  {
    key: "PUT /api/v1/me/appearance",
    method: "PUT",
    path: "/api/v1/me/appearance",
    status: 200,
    body: { variant: "tide", mode: "light" },
    check: ({ handle }) => {
      const a = handle.raw.prepare("SELECT variant FROM member_settings WHERE user_id = 'u-a'").get() as { variant: string };
      assert.equal(a.variant, "ember", "B's appearance write changed A's");
    },
  },
  {
    key: "GET /api/v1/settings/tokens",
    path: "/api/v1/settings/tokens",
    status: 200,
    check: ({ body }) => {
      const list = body as { tokens: unknown[] };
      assert.deepEqual(list.tokens, [], "B was shown A's tokens");
    },
  },
  {
    key: "POST /api/v1/settings/tokens",
    method: "POST",
    path: "/api/v1/settings/tokens",
    status: 201,
    body: { name: "B's panel", permission: "read" },
    check: ({ handle }) => {
      const rows = handle.raw
        .prepare("SELECT user_id FROM api_tokens WHERE name = 'B''s panel'")
        .all() as { user_id: string }[];
      assert.deepEqual(rows.map((row) => row.user_id), [B.id], "a token was created for the wrong member");
    },
  },
  // ---- M4: pods. Membership is the permission, so every one of these answers 404 to B. ----
  {
    key: "GET /api/v1/spaces",
    path: "/api/v1/spaces",
    status: 200,
    check: ({ body }) => {
      assert.deepEqual((body as { spaces: unknown[] }).spaces, [], "B was shown a pod they are not in");
    },
  },
  {
    key: "POST /api/v1/spaces",
    method: "POST",
    path: "/api/v1/spaces",
    status: 201,
    body: { name: "B's own pod" },
    check: ({ handle }) => {
      const owned = handle.raw.prepare("SELECT owner_id FROM spaces WHERE name = 'B''s own pod'").all() as {
        owner_id: string;
      }[];
      assert.deepEqual(owned.map((row) => row.owner_id), [B.id], "a pod was created for the wrong member");
    },
  },
  { key: "POST /api/v1/spaces/join", method: "POST", path: "/api/v1/spaces/join", status: 200, body: { code: "CODE-A" } },
  { key: "GET /api/v1/spaces/:id/members", path: "/api/v1/spaces/sp-a/members", status: 404 },
  {
    key: "DELETE /api/v1/spaces/:id/members/:userId",
    method: "DELETE",
    path: "/api/v1/spaces/sp-a/members/u-a",
    status: 404,
  },
  { key: "POST /api/v1/spaces/:id/invite/rotate", method: "POST", path: "/api/v1/spaces/sp-a/invite/rotate", status: 404 },
  { key: "PUT /api/v1/spaces/:id/sharing", method: "PUT", path: "/api/v1/spaces/sp-a/sharing", status: 404, body: { share: false } },
  { key: "DELETE /api/v1/spaces/:id", method: "DELETE", path: "/api/v1/spaces/sp-a", status: 404 },
  { key: "GET /api/v1/spaces/:id/activity", path: "/api/v1/spaces/sp-a/activity", status: 404 },
  // FEAT-AML: the pod timeline's cursor read, same membership rule as the rest of the pod.
  { key: "GET /api/v1/spaces/:id/activity/events", path: "/api/v1/spaces/sp-a/activity/events", status: 404 },
  { key: "GET /api/v1/spaces/:id/metrics", path: "/api/v1/spaces/sp-a/metrics", status: 404 },
  { key: "GET /api/v1/spaces/:id/leaderboard", path: "/api/v1/spaces/sp-a/leaderboard", status: 404 },

  // ---- M4b: repos and tasks. Still membership, so still 404 to B. ----
  { key: "GET /api/v1/spaces/:id/repos", path: "/api/v1/spaces/sp-a/repos", status: 404 },
  { key: "POST /api/v1/spaces/:id/repos", method: "POST", path: "/api/v1/spaces/sp-a/repos", status: 404, body: { repo: "acme/rocket" } },
  { key: "DELETE /api/v1/spaces/:id/repos", method: "DELETE", path: "/api/v1/spaces/sp-a/repos?repo=5001", status: 404 },
  { key: "GET /api/v1/spaces/:id/tasks", path: "/api/v1/spaces/sp-a/tasks", status: 404 },
  { key: "POST /api/v1/spaces/:id/tasks/claim", method: "POST", path: "/api/v1/spaces/sp-a/tasks/claim", status: 404, body: { repo: "acme/rocket", issue: 1 } },
  { key: "POST /api/v1/spaces/:id/tasks/release", method: "POST", path: "/api/v1/spaces/sp-a/tasks/release", status: 404, body: { claim: "cl-a" } },
  // ---- M4c: rotation. Membership again, so 404 to an outsider. ----
  { key: "GET /api/v1/spaces/:id/rotation", path: "/api/v1/spaces/sp-a/rotation", status: 404 },
  // ---- M8 and M9: credits, the owner's audit view, and the balances route. ----
  { key: "GET /api/v1/spaces/:id/credits", path: "/api/v1/spaces/sp-a/credits", status: 404 },
  { key: "GET /api/v1/spaces/:id/credits/audit", path: "/api/v1/spaces/sp-a/credits/audit", status: 404 },
  { key: "GET /api/v1/spaces/:id/balances", path: "/api/v1/spaces/sp-a/balances", status: 404 },
  // ---- feature lane 2 (FEAT-2): pod review requests and task terms. B is not in A's pod. ----
  { key: "GET /api/v1/spaces/:id/reviews", path: "/api/v1/spaces/sp-a/reviews", status: 404 },
  {
    key: "POST /api/v1/spaces/:id/reviews",
    method: "POST",
    path: "/api/v1/spaces/sp-a/reviews",
    status: 404,
    // A's own pull request: B must not be able to ask A's pod to review it.
    body: { pr: "pr-a", note: "please" },
    check: ({ handle }) => {
      const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM pod_review_requests").get() as { n: number };
      assert.equal(Number(rows.n), 0, "B's ask put a request in A's pod");
    },
  },
  {
    key: "POST /api/v1/spaces/:id/reviews/withdraw",
    method: "POST",
    path: "/api/v1/spaces/sp-a/reviews/withdraw",
    status: 404,
    body: { request: "rq-a" },
  },
  {
    key: "POST /api/v1/spaces/:id/reviews/take",
    method: "POST",
    path: "/api/v1/spaces/sp-a/reviews/take",
    status: 404,
    body: { request: "rq-a" },
  },
  {
    key: "POST /api/v1/spaces/:id/reviews/done",
    method: "POST",
    path: "/api/v1/spaces/sp-a/reviews/done",
    status: 404,
    body: { request: "rq-a", outcome: "Looks good" },
  },
  {
    key: "POST /api/v1/spaces/:id/reviews/release",
    method: "POST",
    path: "/api/v1/spaces/sp-a/reviews/release",
    status: 404,
    body: { request: "rq-a" },
  },
  {
    key: "PUT /api/v1/spaces/:id/tasks/terms",
    method: "PUT",
    path: "/api/v1/spaces/sp-a/tasks/terms",
    status: 404,
    body: { repo: "acme/rocket", issue: 1, points: 5, done_when: "a test passes" },
  },
  { key: "PUT /api/v1/spaces/:id/rotation/me", method: "PUT", path: "/api/v1/spaces/sp-a/rotation/me", status: 404, body: { opted_in: true } },
  { key: "POST /api/v1/spaces/:id/rotation/next", method: "POST", path: "/api/v1/spaces/sp-a/rotation/next", status: 404 },
  { key: "POST /api/v1/spaces/:id/rotation/accept", method: "POST", path: "/api/v1/spaces/sp-a/rotation/accept", status: 404 },
  { key: "POST /api/v1/spaces/:id/rotation/skip", method: "POST", path: "/api/v1/spaces/sp-a/rotation/skip", status: 404 },
  { key: "POST /api/v1/spaces/:id/rotation/not-now", method: "POST", path: "/api/v1/spaces/sp-a/rotation/not-now", status: 404 },
  // FEAT-CR: an outsider cannot set a repository's turn length, and cannot extend a turn.
  {
    key: "PUT /api/v1/spaces/:id/rotation/repos/:repoId/turn-length",
    method: "PUT",
    path: "/api/v1/spaces/sp-a/rotation/repos/r-1/turn-length",
    status: 404,
    body: { turn_days: 28 },
  },
  { key: "POST /api/v1/spaces/:id/rotation/extend", method: "POST", path: "/api/v1/spaces/sp-a/rotation/extend", status: 404 },
  // The MCP endpoint is token-only: B's session cannot open it, so a browser can never drive it.
  {
    key: "POST /mcp",
    method: "POST",
    path: "/mcp",
    status: 403,
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  },
  {
    key: "DELETE /api/v1/settings/tokens",
    method: "DELETE",
    path: "/api/v1/settings/tokens?id=tok-a",
    status: 404,
    check: ({ handle }) => {
      const row = handle.raw.prepare("SELECT revoked_at FROM api_tokens WHERE id = 'tok-a'").get() as {
        revoked_at: string | null;
      };
      assert.equal(row.revoked_at, null, "B revoked A's token");
    },
  },
  // ---- lane B / M5: alerts and their settings --------------------------------
  // Every one of these is the caller's own data. B carrying A's alert id answers 404, and the
  // two settings routes never read or write another member's row.
  {
    key: "GET /api/v1/alerts",
    path: "/api/v1/alerts",
    status: 200,
    check: ({ body }) => {
      const payload = body as { unread: { id: string }[]; total: number };
      assert.deepEqual(payload.unread, [], "B's alerts included A's unseen alert");
      assert.equal(payload.total, 0, "B's alert total counted A's alerts");
    },
  },
  {
    key: "GET /api/v1/alerts/history",
    path: "/api/v1/alerts/history",
    status: 200,
    check: ({ body }) => {
      assert.deepEqual((body as { rows: unknown[] }).rows, [], "B's history held A's alerts");
    },
  },
  {
    key: "POST /api/v1/alerts/:id/seen",
    method: "POST",
    path: "/api/v1/alerts/al-a/seen",
    status: 404,
    check: ({ handle }) => {
      const row = handle.raw.prepare("SELECT seen_at FROM alerts WHERE id = 'al-a'").get() as { seen_at: string | null };
      assert.equal(row.seen_at, null, "B marked A's alert as seen");
    },
  },
  {
    key: "GET /api/v1/settings/alerts",
    path: "/api/v1/settings/alerts",
    status: 200,
    check: ({ body }) => {
      const payload = body as { discord_opt_in: boolean; webhook_set: boolean };
      assert.equal(payload.discord_opt_in, false, "B was shown A's alert opt-in");
      assert.equal(payload.webhook_set, false, "B was told A's webhook is set");
    },
  },
  {
    key: "PUT /api/v1/settings/alerts",
    method: "PUT",
    path: "/api/v1/settings/alerts",
    status: 200,
    body: { discord_opt_in: false, followup_days: 21 },
    check: ({ handle }) => {
      const a = handle.raw
        .prepare("SELECT discord_opt_in FROM alert_prefs WHERE user_id = 'u-a'")
        .get() as { discord_opt_in: number };
      assert.equal(Number(a.discord_opt_in), 1, "B's alert settings write changed A's opt-in");
      const followup = handle.raw
        .prepare("SELECT followup_days FROM member_settings WHERE user_id = 'u-a'")
        .get() as { followup_days: number };
      assert.equal(Number(followup.followup_days), 14, "B's follow-up threshold overwrote A's");
    },
  },
  // ---- end lane B / M5 ------------------------------------------------------

  // ---- lane B / M6: lessons -------------------------------------------------
  {
    key: "GET /api/v1/lessons",
    path: "/api/v1/lessons",
    status: 200,
    check: ({ body }) => {
      const payload = body as { rows: unknown[]; is_owner: boolean };
      assert.deepEqual(payload.rows, [], "B's lessons included A's private lesson");
      assert.equal(payload.is_owner, false, "B was told they are the instance owner");
    },
  },
  {
    key: "POST /api/v1/lessons",
    method: "POST",
    path: "/api/v1/lessons",
    status: 201,
    body: { text: "B's own lesson", target: "app" },
    check: ({ handle }) => {
      const rows = handle.raw.prepare("SELECT user_id FROM lessons WHERE lesson_text = 'B''s own lesson'").all() as {
        user_id: string;
      }[];
      assert.deepEqual(rows.map((row) => row.user_id), [B.id], "a lesson was recorded for the wrong member");
    },
  },
  {
    key: "POST /api/v1/lessons/:id/optin",
    method: "POST",
    path: "/api/v1/lessons/le-a/optin",
    status: 404,
    body: { opt_in: false },
    check: ({ handle }) => {
      const row = handle.raw.prepare("SELECT opt_in FROM lessons WHERE id = 'le-a'").get() as { opt_in: number };
      assert.equal(Number(row.opt_in), 1, "B withdrew A's offer to the Standard");
    },
  },
  {
    key: "GET /api/v1/lessons/queue",
    path: "/api/v1/lessons/queue",
    status: 403,
    check: ({ body }) => {
      const payload = body as { rows?: unknown[]; error?: string };
      assert.equal(payload.error, "owner_only");
      assert.equal(payload.rows, undefined, "a refused queue still returned drafts");
    },
  },
  {
    key: "POST /api/v1/lessons/queue/:id/approve",
    method: "POST",
    path: "/api/v1/lessons/queue/le-a/approve",
    status: 403,
    check: ({ handle }) => {
      const row = handle.raw.prepare("SELECT approved_at FROM lessons WHERE id = 'le-a'").get() as {
        approved_at: string | null;
      };
      assert.equal(row.approved_at, null, "B approved A's lesson");
    },
  },
  // ---- end lane B / M6 ------------------------------------------------------

  // ---- FEAT-PDC (D26): the pod's Discord channel. Membership again, so 404 to an outsider;
  // the member route reads no webhook and the owner routes write nothing for B. ----
  { key: "GET /api/v1/spaces/:id/channel", path: "/api/v1/spaces/sp-a/channel", status: 404 },
  {
    key: "PUT /api/v1/spaces/:id/channel",
    method: "PUT",
    path: "/api/v1/spaces/sp-a/channel",
    status: 404,
    body: { webhook_url: "https://discord.com/api/webhooks/1/abc" },
    check: ({ handle }) => {
      const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM pod_channels").get() as { n: number };
      assert.equal(Number(rows.n), 0, "B's write put a channel in A's pod");
    },
  },
  {
    key: "POST /api/v1/spaces/:id/channel/test",
    method: "POST",
    path: "/api/v1/spaces/sp-a/channel/test",
    status: 404,
  },
  {
    key: "DELETE /api/v1/spaces/:id/channel",
    method: "DELETE",
    path: "/api/v1/spaces/sp-a/channel",
    status: 404,
  },
  // ---- FEAT-1: followed repositories. A's follows are A's: B reads, unfollows and relabels
  // only B's own rows, and A's id answers exactly as an unknown one does (A31). ----
  {
    key: "GET /api/v1/followed",
    path: "/api/v1/followed",
    status: 200,
    check: ({ body }) => {
      const payload = body as { repos: { full_name: string }[]; issues: { title: string }[]; total: number };
      assert.deepEqual(payload.repos, [], "B's followed list held A's repository");
      assert.deepEqual(payload.issues, [], "B's followed issues held A's issue");
      assert.equal(payload.total, 0, "B's followed total counted A's open issues");
    },
  },
  {
    key: "POST /api/v1/followed",
    method: "POST",
    path: "/api/v1/followed",
    status: 201,
    body: { repo: "acme/beta" },
    githubPublic: { owner: "acme", name: "beta", id: 5002 },
    prepare: async (handle) => {
      // B's own connection: A's token is never the one B's follow is resolved with.
      await storeToken(handle, m3Env(handle), B.id, "gho_b_own_token");
    },
    check: ({ handle }) => {
      const rows = handle.raw.prepare("SELECT user_id FROM followed_repos WHERE repo_id = '5002'").all() as {
        user_id: string;
      }[];
      assert.deepEqual(rows.map((row) => row.user_id), ["u-b"], "a follow was written for the wrong member");
    },
  },
  {
    key: "DELETE /api/v1/followed",
    method: "DELETE",
    path: "/api/v1/followed?id=fol-a",
    status: 404,
    check: ({ handle }) => {
      const row = handle.raw.prepare("SELECT COUNT(*) AS n FROM followed_repos WHERE id = 'fol-a'").get() as { n: number };
      assert.equal(Number(row.n), 1, "B unfollowed A's repository");
      const issues = handle.raw.prepare("SELECT COUNT(*) AS n FROM followed_issues WHERE follow_id = 'fol-a'").get() as {
        n: number;
      };
      assert.equal(Number(issues.n), 1, "B's unfollow deleted A's cached issues");
    },
  },
  {
    key: "PUT /api/v1/followed/:id/labels",
    method: "PUT",
    path: "/api/v1/followed/fol-a/labels",
    status: 404,
    body: { labels: ["help wanted"] },
    check: ({ handle }) => {
      const row = handle.raw.prepare("SELECT labels FROM followed_repos WHERE id = 'fol-a'").get() as { labels: string };
      assert.equal(row.labels, '["good first issue"]', "B changed A's label filter");
    },
  },
];

test("every registered route has an expectation, and every expectation a route", () => {
  const registered = ROUTES.map((route) => `${route.method} ${route.path}`).sort();
  const expected = EXPECTATIONS.map((entry) => entry.key).sort();
  const missing = registered.filter((key) => !expected.includes(key));
  const extra = expected.filter((key) => !registered.includes(key));
  assert.deepEqual(missing, [], `routes with no A13 expectation: ${missing.join(", ")}`);
  assert.deepEqual(extra, [], `expectations for routes that do not exist: ${extra.join(", ")}`);
});

test("A13: each route called as B with A's ids answers as the scope rule says", async () => {
  const results: string[] = [];
  for (const expectation of EXPECTATIONS) {
    const { handle } = await fixture();
    if (expectation.prepare !== undefined) await expectation.prepare(handle);
    const before = aRows(handle);
    const cookie = expectation.anonymous === true ? "" : await sessionCookie(handle, B.id);

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cookie !== "") headers.cookie = cookie;
    if (!expectation.anonymous) headers.origin = ORIGIN;

    // FEAT-1: a route that resolves a repository against GitHub gets a stub for this one call,
    // so the scope rule is what is under test.
    const originalFetch = globalThis.fetch;
    if (expectation.githubPublic !== undefined) {
      const stub = expectation.githubPublic;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes(`/repos/${stub.owner}/${stub.name}`)) {
          return new Response(
            JSON.stringify({ id: stub.id, private: false, full_name: `${stub.owner}/${stub.name}` }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }) as typeof fetch;
    }
    let response: Response;
    try {
      response = await worker.fetch(
        new Request(`${ORIGIN}${expectation.path}`, {
          method: expectation.method ?? "GET",
          headers,
          body: expectation.body === undefined ? undefined : JSON.stringify(expectation.body),
        }),
        m3Env(handle),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    const text = await response.text();
    /** @type {unknown} */
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = text;
    }

    assert.equal(response.status, expectation.status, `${expectation.key} answered ${response.status}: ${text.slice(0, 200)}`);
    if (expectation.check !== undefined) expectation.check({ body, handle });

    // Nothing of A's moved, whatever the route did.
    const after = aRows(handle);
    for (const [table, count] of Object.entries(before)) {
      const expectedCount = expectation.key === "DELETE /api/v1/me" && table === "sessions" ? count - 0 : count;
      assert.equal(
        after[table],
        expectedCount,
        `${expectation.key} changed A's ${table}: ${count} -> ${after[table]}`,
      );
    }
    results.push(`${expectation.key} ${response.status}`);
    handle.close();
  }

  // The transcript the report quotes: one line per route.
  assert.equal(results.length, EXPECTATIONS.length);
});