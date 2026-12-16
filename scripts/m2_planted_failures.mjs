#!/usr/bin/env node
/**
 * Planted-failure proofs for the M2 acceptance items.
 *
 * "For every acceptance test, a planted-failure proof that it can fail" (build plan
 * M2, acceptance). A test that has never failed is not evidence: it might be
 * asserting something that is always true. So for each acceptance item this script
 * copies the repo to a scratch directory, plants one specific defect that the item is
 * supposed to catch, and shows the matching test fail. The unmutated copy runs first
 * as a control, so a copy that is broken for an unrelated reason cannot be mistaken
 * for a caught defect.
 *
 * Nothing here touches the working tree: the copy lives in the scratch directory and
 * is removed at the end.
 *
 *   node scripts/m2_planted_failures.mjs           # proof run
 *   node scripts/m2_planted_failures.mjs --keep    # leave the copies in place
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");

/** Each entry: the defect, the file it lives in, and the test that must catch it. */
const PLANTS = [
  {
    id: "A10",
    claim: "the same chunk run twice leaves zero duplicate rows",
    file: "src/graphql-timeline.ts",
    find: "      github_event_id: key,",
    replace: "      github_event_id: `${key}:${Math.random()}`, // planted: key not stable",
    test: "tests/node/m2-sync.test.ts",
    expect: "A10: the same sync chunk run twice leaves zero duplicate rows",
  },
  {
    id: "A16",
    claim: "a chunk never spends more than its GitHub call budget",
    file: "src/github.ts",
    find: "    if (options.budget.used >= options.budget.limit) {\n      throw new BudgetExhaustedError(options.budget.limit);\n    }",
    replace: "    if (false) {\n      throw new BudgetExhaustedError(options.budget.limit);\n    }",
    test: "tests/node/m2-sync.test.ts",
    expect: "A16: the call budget binds on its own",
  },
  {
    id: "A17",
    claim: "closed -> reopened -> merged is one row, merged, counted once",
    file: "src/sync.ts",
    find: '  const mergedAt = asString(item.pull_request?.merged_at);\n  if (mergedAt !== "") return "merged";',
    replace: '  const mergedAt = asString(item.pull_request?.merged_at);\n  if (mergedAt !== "" && false) return "merged";',
    test: "tests/node/m2-sync.test.ts",
    expect: "A17: closed -> reopened -> merged",
  },
  {
    id: "A18",
    claim: "a PR authored by someone else stays unconfirmed",
    file: "src/sync.ts",
    find: "export function isAuthored(item: SearchItem, member: Member): boolean {",
    replace:
      "export function isAuthored(item: SearchItem, member: Member): boolean {\n  return true; // planted: everybody looks like the member",
    test: "tests/node/m2-sync.test.ts",
    expect: "A18: a PR authored by someone else stays unconfirmed",
  },
  {
    id: "metrics",
    claim: "metrics equal the hand-computed values for the fixture",
    file: "src/metrics.ts",
    find: '  if (reviewed && row.state === "merged" && Number(row.rounds ?? 0) === 0) target.firstTimePasses += 1;',
    replace: '  if (reviewed && row.state === "merged") target.firstTimePasses += 1; // planted: rounds ignored',
    test: "tests/node/m2-metrics.test.ts",
    expect: "metrics by repo and language equal the hand-computed values",
  },
  {
    id: "Q2",
    claim: "the dashboard queries use an index and read under 2,000 rows",
    file: "src/api.ts",
    find: '  "WHERE p.user_id = ? ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?";',
    replace:
      '  "WHERE p.user_id = ? OR 1 = 1 ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?"; // planted: unscoped',
    test: "tests/node/m2-q2.test.ts",
    expect: "Q2: none of the three dashboard queries scans pull_requests",
  },
  {
    id: "token-origin",
    claim: "the token is never sent off the GitHub API origin",
    file: "src/github.ts",
    find: '    if (!sameOrigin(first)) throw new GithubCrossOriginError(first, apiOrigin);',
    replace: '      if (false) throw new GithubCrossOriginError(first, apiOrigin); // planted: no origin check',
    test: "tests/node/m2-github.test.ts",
    expect: "an absolute URL off the API origin is refused without a request",
  },
  {
    id: "query-budget",
    claim: "the D1 query budget refuses the (limit + 1)th query",
    file: "src/sync.ts",
    find: "    if (used >= limit) throw new QueryBudgetExhaustedError(limit);\n    used += 1;",
    replace: "    if (used >= limit + 5) throw new QueryBudgetExhaustedError(limit);\n    used += 1;",
    test: "tests/node/m2-budget.test.ts",
    expect: "countingDb refuses the (limit + 1)th query",
  },
  {
    id: "config",
    claim: "the committed wrangler.toml ships production, not development",
    file: "wrangler.toml",
    find: 'ENVIRONMENT = "production"',
    replace: 'ENVIRONMENT = "development"',
    test: "tests/node/m2-config.test.ts",
    expect: "the committed wrangler.toml ships production",
  },
  {
    id: "spa",
    claim: "the dashboard shell makes no request that leaves the origin",
    file: "src/spa.ts",
    find: "<title>OSSLedger</title>",
    replace:
      '<title>OSSLedger</title>\n<script src="https://cdn.example.invalid/chart.js"></script>',
    test: "tests/node/m2-q2.test.ts",
    expect: "the dashboard shell makes no request that leaves the origin",
  },

  {
    id: "m3-state",
    claim: "a callback whose state does not match is refused, and nothing is written",
    file: "src/oauth.ts",
    find: '  if (!checkState(request, state)) return failure(env, url, "state_mismatch");',
    replace: '  if (false) return failure(env, url, "state_mismatch"); // planted: no state check',
    test: "tests/node/m3-signin.test.ts",
    expect: "a callback whose state does not match is refused, and nothing is written",
  },
  {
    id: "m3-scopes",
    claim: "a token that comes back with any scope is discarded, never stored, and never used",
    file: "src/oauth.ts",
    find: '  if (scopes !== "" && scopes.toLowerCase() !== "none") return failure(env, url, SCOPES_REFUSED);',
    replace: '  if (false) return failure(env, url, SCOPES_REFUSED); // planted: a scoped token is accepted',
    test: "tests/node/m3-signin.test.ts",
    expect: "a token that comes back with any scope is discarded, never stored, and never used",
  },
  {
    id: "m3-cross-member",
    claim: "A13: each route called as B with A's ids answers as the scope rule says",
    file: "src/api.ts",
    find: '"WHERE p.user_id = ? ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?";',
    replace: '"WHERE (p.user_id = ? OR 1) ORDER BY p.opened_at DESC, p.id DESC LIMIT ? OFFSET ?"; // planted: no member filter',
    test: "tests/node/m3-scope-a13.test.ts",
    expect: "A13: each route called as B with A's ids answers as the scope rule says",
  },
  {
    id: "m3-ciphertext",
    claim: "A22: A's ciphertext in B's row does not decrypt",
    file: "src/crypto.ts",
    find: "        additionalData: new TextEncoder().encode(userId),\n      },\n      key,",
    replace: "        additionalData: new TextEncoder().encode(\"\"), // planted: no member binding\n      },\n      key,",
    test: "tests/node/m3-crypto.test.ts",
    expect: "A22: A's ciphertext in B's row does not decrypt",
  },
  {
    id: "m3-delete",
    claim: "A15: deleting the account leaves zero rows with that id in every table",
    file: "src/account.ts",
    find: '  return (MEMBER_TABLE_DECISIONS[table] ?? "delete") === "delete";',
    replace: '  return table !== "member_settings" && (MEMBER_TABLE_DECISIONS[table] ?? "delete") === "delete"; // planted: one table is left behind',
    test: "tests/node/m3-lifecycle.test.ts",
    expect: "A15: deleting the account leaves zero rows with that id in every table",
  },
  {
    id: "m3-a13-route",
    claim: "every registered route has an expectation, and every expectation a route",
    file: "src/routes.ts",
    find: '  {\n    method: "POST",\n    path: "/api/v1/logout",',
    replace:
      '  {\n    method: "GET",\n    path: "/api/v1/ping",\n    auth: "session",\n    scope: "planted: a route added without deciding what it means for A13",\n    handler: async () => new Response(null, { status: 204 }),\n  },\n  {\n    method: "POST",\n    path: "/api/v1/logout",',
    test: "tests/node/m3-scope-a13.test.ts",
    expect: "every registered route has an expectation, and every expectation a route",
  },

  // ---- M1/M2 of the lane-A resume (merged master, host variables) -------------
  {
    id: "r-upstream-host",
    claim: "the write path in particular takes its host from the helper",
    file: "src/upstream.ts",
    find: "  const base = githubApiBase(deps.env);",
    replace: '  const base = (deps.env.GITHUB_API_BASE ?? "").trim() || "https://api.github.com"; // planted: read directly',
    test: "tests/node/hosts.test.ts",
    expect: "the write path in particular takes its host from the helper",
  },
  {
    id: "r-host-scope",
    claim: "a deployed instance talks to GitHub and Discord, whatever the variables say",
    file: "src/hosts.ts",
    find: "function overridable(env: Env): boolean {\n  return env.ENVIRONMENT === \"development\";\n}",
    replace: 'function overridable(env: Env): boolean {\n  return true; // planted: honoured everywhere\n}',
    test: "tests/node/hosts.test.ts",
    expect: "a deployed instance talks to GitHub and Discord, whatever the variables say",
  },

  {
    id: "r-issue-token-scope",
    claim: "a member's token is never used for a pod they are not in, nor after they leave",
    file: "src/tasks.ts",
    find: "        \"JOIN space_members m ON m.space_id = s.id \" +",
    replace: "        \"LEFT JOIN space_members m ON 1 = 1 \" + // planted: any member of any pod",
    test: "tests/node/m4b-issue-token.test.ts",
    expect: "a member's token is never used for a pod they are not in, nor after they leave",
  },

  // ---- M3/M4 review findings (delete-account) --------------------------------
  {
    id: "r-a15-atomic",
    claim: "A15: a deletion that fails part-way changes nothing at all",
    file: "src/account.ts",
    find: "    await db.batch(plan.map((entry) => db.prepare(entry.sql).bind(...entry.values)));",
    replace:
      "    for (const entry of plan) await db.prepare(entry.sql).bind(...entry.values).run(); // planted: not one transaction",
    test: "tests/node/m3-lifecycle.test.ts",
    expect: "A15: a deletion that fails part-way changes nothing at all",
  },
  {
    id: "r-a15-schema",
    claim: "A15 reads the schema: every table that references a member has a decided fate",
    file: "src/deletion.ts",
    find: "    const route = routeTo(graph, name, root);",
    replace: "    const route = name === \"join_attempts\" ? null : routeTo(graph, name, root); // planted: a member table is not scoped",
    test: "tests/node/m3-lifecycle.test.ts",
    expect: "A15 reads the schema: every table that references a member has a decided fate",
  },

  // ---- M8 (credits, D24) -----------------------------------------------------
  {
    id: "m8-own-repo",
    claim: "A25: own-repo work, a self-merge and a repeat earn nothing, and each says why",
    file: "src/credits.ts",
    find: "    if (row.repo_owner.toLowerCase() === author) reason = \"own_repo\";",
    replace: "    if (false) reason = \"own_repo\"; // planted: your own repo earns",
    test: "tests/node/m8-credits.test.ts",
    expect: "A25: own-repo work, a self-merge and a repeat earn nothing, and each says why",
  },
  {
    id: "m8-self-merge",
    claim: "A25: own-repo work, a self-merge and a repeat earn nothing, and each says why",
    file: "src/credits.ts",
    find: "    else if (merger === author) reason = \"self_merged\";",
    replace: "    else if (false) reason = \"self_merged\"; // planted: a self-merge earns",
    test: "tests/node/m8-credits.test.ts",
    expect: "A25: own-repo work, a self-merge and a repeat earn nothing, and each says why",
  },
  {
    id: "m8-repeat",
    claim: "A25: own-repo work, a self-merge and a repeat earn nothing, and each says why",
    file: "src/credits.ts",
    find: "    else if (repeat) reason = \"repeat\";",
    replace: "    else if (false) reason = \"repeat\"; // planted: repeats earn",
    test: "tests/node/m8-credits.test.ts",
    expect: "A25: own-repo work, a self-merge and a repeat earn nothing, and each says why",
  },
  {
    id: "m8-floor",
    claim: "A26: review rounds are subtracted, and a credit never goes below zero",
    file: "src/credits.ts",
    find: "    const earned = reason === \"earned\" ? Math.max(0, points - rounds * ROUND_PENALTY) : 0;",
    replace: "    const earned = reason === \"earned\" ? points - rounds * ROUND_PENALTY : 0; // planted: a balance can go negative",
    test: "tests/node/m8-credits.test.ts",
    expect: "A26: review rounds are subtracted, and a credit never goes below zero",
  },
  {
    id: "m8-own-entries-only",
    claim: "A27: a member sees their own entries and the pod's totals, and never another member's entries",
    file: "src/credits.ts",
    find: "          \"WHERE c.space_id = ? AND c.user_id = ? ORDER BY c.created_at DESC, p.number DESC\",",
    replace: "          \"WHERE c.space_id = ? AND (? IS NOT NULL) ORDER BY c.created_at DESC, p.number DESC\", // planted: every member's entries",
    test: "tests/node/m8-credits.test.ts",
    expect: "A27: a member sees their own entries and the pod's totals, and never another member's entries",
  },
  {
    id: "m8-idempotent",
    claim: "A28: the ledger is idempotent: one entry per pull request however often it runs",
    file: "src/credits.ts",
    find: '          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(space_id, pr_id) DO UPDATE SET " +',
    replace: '          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING AND 0 SET " + // planted: no per-pod key',
    test: "tests/node/m8-credits.test.ts",
    expect: "A28: the ledger is idempotent: one entry per pull request however often it runs",
  },
  {
    id: "m9-balances-only",
    claim: "M9: the balances route answers with balances only, and only to a member of that pod",
    file: "src/credits.ts",
    find: "      balances: rows.map((row) => ({ login: row.login, balance: Number(row.balance) })),",
    replace:
      "      balances: rows.map((row) => ({ login: row.login, balance: Number(row.balance), entries: [] })), // planted: entries leak",
    test: "tests/node/m8-credits.test.ts",
    expect: "M9: the balances route answers with balances only, and only to a member of that pod",
  },

  // ---- M4c (rotation, D23) ---------------------------------------------------
  {
    id: "m4c-served-once",
    claim: "with three members and three repos, every repo is served once before any is served twice",
    file: "src/rotation.ts",
    find: '      "ORDER BY COALESCE(last_served_at, \'\') ASC, r.id ASC",',
    replace: '      "ORDER BY COALESCE(last_served_at, \'\') DESC, r.id ASC", // planted: most recently served first',
    test: "tests/node/m4c-rotation.test.ts",
    expect: "with three members and three repos, every repo is served once before any is served twice",
  },
  {
    id: "m4c-own-repo",
    claim: "a repo's owner is never offered their own repo",
    file: "src/rotation.ts",
    find: "    login !== context.repoOwner.toLowerCase() &&\n    !(context.writers ?? []).includes(login)",
    replace: "    true // planted: the repo's owner may take their own repo",
    test: "tests/node/m4c-rotation.test.ts",
    expect: "a repo's owner is never offered their own repo",
  },
  {
    id: "m4c-one-turn",
    claim: "a turn's deadline is seven days, and a lapsed turn returns to the queue counting as neither a skip nor a contribution",
    file: "src/rotation.ts",
    find: "  const deadline = daysFrom(input.now, TURN_DAYS);",
    replace: "  const deadline = daysFrom(input.now, TURN_DAYS * 2); // planted: a fourteen-day turn",
    test: "tests/node/m4c-rotation.test.ts",
    expect: "a turn's deadline is seven days, and a lapsed turn returns to the queue counting as neither a skip nor a contribution",
  },
  {
    id: "m4c-lapse-not-skip",
    claim: "a turn's deadline is seven days, and a lapsed turn returns to the queue counting as neither a skip nor a contribution",
    file: "src/rotation.ts",
    find: "    statements.push(db.prepare(\"UPDATE rotation_turns SET state = 'lapsed' WHERE id = ?\").bind(turn.id));",
    replace:
      "    statements.push(db.prepare(\"UPDATE rotation_turns SET state = 'lapsed' WHERE id = ?\").bind(turn.id));\n" +
      "    statements.push(db.prepare(\"INSERT INTO rotation_skips (id, space_id, repo_id, user_id, at) VALUES (?, 'sp-1', 'repo-0', 'u-a', ?)\").bind(crypto.randomUUID(), now)); // planted: a lapse counts as a skip",
    test: "tests/node/m4c-rotation.test.ts",
    expect: "a turn's deadline is seven days, and a lapsed turn returns to the queue counting as neither a skip nor a contribution",
  },
  {
    id: "m4c-skip-oneway",
    claim: "a skip is one-way: the skipper is never offered that repo again until they opt back in",
    file: "src/rotation.ts",
    find: "    !context.skipped.includes(member.user_id) &&",
    replace: "    true && // planted: a skip is ignored",
    test: "tests/node/m4c-rotation.test.ts",
    expect: "a skip is one-way: the skipper is never offered that repo again until they opt back in",
  },
  {
    id: "m4c-not-now-cap",
    claim: "not-now passes a turn, is capped per window, and past the cap the member must take it or skip",
    file: "src/rotation.ts",
    find: "  if (used >= NOT_NOW_CAP) {",
    replace: "  if (false) { // planted: not-now has no cap",
    test: "tests/node/m4c-rotation.test.ts",
    expect: "not-now passes a turn, is capped per window, and past the cap the member must take it or skip",
  },
  {
    id: "m4c-skip-names",
    claim: "the repo owner's view shows a count of skips and no names",
    file: "src/rotation.ts",
    find: '      repos: repos.map((repo) => ({',
    replace: '      repos: repos.map((repo) => ({\n        // planted: the skip counts are joined to the members who made them\n        skipped_by: [] as string[],',
    test: "tests/node/m4c-rotation.test.ts",
    expect: "the repo owner's view shows a count of skips and no names",
  },
  // ---- M4b (pods, sharing, the leaderboard) ----------------------------------
  {
    id: "m4-outsider",
    claim: "A4: an outsider gets 404 from every pod route, never 403",
    file: "src/spaces.ts",
    find: "  if (row === null) return null;\n  return {",
    replace:
      "  // planted: an outsider is treated as a member of the first pod in the database\n" +
      "  const anySpace = await db.prepare(\"SELECT id, name, owner_id, invite_code, created_at FROM spaces LIMIT 1\").first<PodRow>();\n" +
      "  if (anySpace !== null) return { pod: anySpace, role: \"member\" };\n" +
      "  if (row === null) return null;\n  return {",
    test: "tests/node/m4-spaces.test.ts",
    expect: "A4: an outsider gets 404 from every pod route, never 403",
  },
  {
    id: "m4-sharing",
    claim: "A5: a member who stops sharing disappears from the ranking, the activity and the metrics",
    file: "src/spaces.ts",
    find: '"JOIN space_members m ON m.user_id = p.user_id AND m.space_id = ? " +\n      "JOIN sharing_prefs s ON s.user_id = p.user_id AND s.space_id = m.space_id AND s.share_activity = 1 " +',
    replace: '"JOIN space_members m ON m.user_id = p.user_id AND m.space_id = ? " +\n      "JOIN sharing_prefs s ON s.user_id = p.user_id AND s.space_id = m.space_id " + // planted: sharing ignored',
    test: "tests/node/m4-spaces.test.ts",
    expect: "A5: a member who stops sharing disappears from the ranking, the activity and the metrics",
  },
  {
    id: "m4-optin",
    claim: "sharing is opt-in: a member who has not chosen appears in the member list and nowhere else",
    file: "src/spaces.ts",
    find: "  const share = body.share === true;",
    replace: "  const share = body.share !== false; // planted: sharing by default",
    test: "tests/node/m4-spaces.test.ts",
    expect: "sharing is opt-in: a member who has not chosen appears in the member list and nowhere else",
  },
  {
    id: "m4-week",
    claim: "the week boundary: a merge at Sunday 23:59:59 and one at Monday 00:00:00 are different weeks",
    file: "src/spaces.ts",
    find: "  const weekday = (new Date(midnight).getUTCDay() + 6) % 7; // Monday = 0",
    replace: "  const weekday = new Date(midnight).getUTCDay(); // planted: Sunday-based weeks",
    test: "tests/node/m4-spaces.test.ts",
    expect: "the week boundary: a merge at Sunday 23:59:59 and one at Monday 00:00:00 are different weeks",
  },
  {
    id: "m4-ownrepo",
    claim: "a self-merged pull request in the author's own repo scores zero, and is shown beside the score",
    file: "src/spaces.ts",
    find: "    if (row.repo_owner.toLowerCase() === row.login.toLowerCase()) {",
    replace: "    if (false) { // planted: own-repo merges score",
    test: "tests/node/m4-spaces.test.ts",
    expect: "a self-merged pull request in the author's own repo scores zero, and is shown beside the score",
  },
  {
    id: "m4-fold",
    claim: "a run of near-identical pull requests counts once",
    file: "src/spaces.ts",
    find: "    if (seen.has(key)) {",
    replace: "    if (false) { // planted: repeats count",
    test: "tests/node/m4-spaces.test.ts",
    expect: "a run of near-identical pull requests counts once",
  },
  {
    id: "m4-frozen",
    claim: "the nightly snapshot freezes last week and never rewrites it",
    file: "src/spaces.ts",
    find: '"score = excluded.score, computed_at = excluded.computed_at WHERE leaderboard_snapshots.frozen = 0";',
    replace: '"score = excluded.score, computed_at = excluded.computed_at"; // planted: frozen weeks are rewritten',
    test: "tests/node/m4-spaces.test.ts",
    expect: "the nightly snapshot freezes last week and never rewrites it",
  },
  // ---- M2u (the interface) -------------------------------------------------
  {
    id: "m2u-figure",
    claim: "every figure on Overview equals the API's answer for the fixture",
    file: "src/dashboard.ts",
    find: '      key: "needs",\n      label: "Needs you",\n      value: needs.length,\n      display: n(needs.length),',
    replace:
      '      key: "needs",\n      label: "Needs you",\n      value: needs.length,\n      display: n(needs.length + 1), // planted: a figure that is not the count',
    test: "tests/node/m2u-dashboard.test.ts",
    expect: "every Overview figure equals the hand-computed answer for the fixture",
  },
  {
    id: "m2u-scope",
    claim: "one member cannot hide another member's pull request",
    file: "src/hide.ts",
    find: '    .prepare("SELECT id FROM pull_requests WHERE id = ? AND user_id = ?")\n    .bind(prId, member.id)\n    .first<{ id: string }>();\n  if (owned === null) return { ok: false, code: "not_found" };',
    replace:
      '    .prepare("SELECT id FROM pull_requests WHERE id = ? AND ? IS NOT NULL")\n    .bind(prId, member.id)\n    .first<{ id: string }>();\n  if (owned === null) return { ok: false, code: "not_found" }; // planted: no member filter',
    test: "tests/node/m2u-hide.test.ts",
    expect: "one member cannot hide another member's pull request",
  },
  {
    id: "m2u-markup",
    claim: "no client module can turn a string into markup",
    file: "public/app/dom.js",
    find: "  if (text !== undefined) node.textContent = text;",
    replace: '  if (text !== undefined) node.innerHTML = text; // planted: a string becomes markup',
    test: "tests/node/m2u-client.test.ts",
    expect: "no client module can turn a string into markup",
  },
  {
    id: "m2u-sync-stall",
    claim: "a 271-pull-request account finishes its history and the queue empties",
    file: "src/sync.ts",
    find: '"move_since = ?, final_synced_at = ? WHERE id = ?",',
    replace:
      '"move_since = ?, final_synced_at = CASE WHEN state = \'open\' THEN NULL ELSE ? END WHERE id = ?", // planted: an open row never leaves the queue',
    test: "tests/node/m2-sync-stall.test.ts",
    expect: "a 271-pull-request account finishes its history and the queue empties",
  },
  {
    id: "m2u-sync-status",
    claim: "a chunk that stops on its budget is stored as a normal stop, not a failure",
    file: "src/sync.ts",
    find: 'status === "ok" || status === "budget_exhausted" ? "ok" : "failed",',
    replace: 'status === "ok" ? "ok" : "failed", // planted: a budget stop is stored as a failure',
    test: "tests/node/m2-sync-stall.test.ts",
    expect: "a chunk that stops on its budget is stored as a normal stop, not a failure",
  },
  {
    id: "m2u-cap",
    claim: "a handled pull request comes back by itself when a newer event exists",
    file: "src/hide.ts",
    find: "  return lastEventAt === \"\" || lastEventAt <= hide.seen_event_at;",
    replace: "  return true; // planted: a newer event never brings it back",
    test: "tests/node/m2u-hide.test.ts",
    expect: "marking handled hides it, and a newer event brings it back by itself",
  },

  /* ------------------------------------------------------------------------- */
  /* Fix lane A - the audit round (AUD-02/03/21, AUD-01, AUD-04, AUD-06,        */
  /* AUD-08, AUD-10, AUD-23). Added as one separate block so the merge stays    */
  /* small; nothing above is reordered.                                        */
  /* ------------------------------------------------------------------------- */
  {
    id: "aud02-cascade",
    claim: "a pod is deleted whole, including credits, rotation and the issue-sync row",
    file: "src/spaces.ts",
    find: "  const plan = await deletionPlan(db, \"spaces\", found.pod.id);",
    replace:
      "  const plan = (await deletionPlan(db, \"spaces\", found.pod.id)).filter((entry) => !/credit_entries|pod_issue_sync|rotation_/.test(entry.sql)); // planted: the old six-table hand list",
    test: "tests/node/fix-a-deletion.test.ts",
    expect: "AUD-02: a pod is deleted whole",
  },
  {
    id: "a8-audit-link",
    claim: "the audit link opens the audit tab, not the credits tab it was already on",
    file: "public/app/pages/pod-credits.js",
    find: "      link.setAttribute(\"href\", `#/pods/audit?pod=${pod.id}`);",
    replace: "      link.setAttribute(\"href\", `#/pods/credits/audit?pod=${pod.id}`); // planted: the router reads this as the credits tab",
    test: "tests/node/fix-a-audit.test.ts",
    expect: "A8: the router reads the audit link as a tab",
  },
  {
    id: "a11-activity-link",
    claim: "the activity page never points at the caller's own pull-request queue",
    file: "public/app/pages/pod-activity.js",
    find: '    head.appendChild(el("h2", undefined, "In flight, by member"));',
    replace:
      '    head.appendChild(el("h2", undefined, "In flight, by member"));\n    const bad = el("a", "hint", "See all changes");\n    bad.setAttribute("href", "#/prs/needs"); // planted: the caller\'s own queue\n    head.appendChild(bad);',
    test: "tests/node/fix-a-links.test.ts",
    expect: "the activity page still points at the caller's own pull-request page",
  },
  {
    id: "a10-bonus-once",
    claim: "each bonus is awarded once per contribution, not once per row",
    file: "src/spaces.ts",
    find: "  for (const row of rows) {\n    // A near-identical repeat of the same change in the same repo counts once.",
    replace: "  for (const row of rows) {\n    if (Number(row.reached_review) === 1 && Number(row.rounds) === 0) firstTime += 1; // planted: the bonus is counted per row, before the fold\n    // A near-identical repeat of the same change in the same repo counts once.",
    test: "tests/node/fix-a-bonus.test.ts",
    expect: "A10: a folded repeat does not earn the first-time bonus a second time",
  },
  {
    id: "aud23-errors",
    claim: "a failure in one phase does not erase another phase's failure",
    file: "src/nightly.ts",
    find: "    if (result.error === null) result.error = message;",
    replace: "    result.error = message; // planted: the last failure wins, as before",
    test: "tests/node/fix-a-nightly.test.ts",
    expect: "AUD-23: a failure in one phase does not erase another phase's failure",
  },
  {
    id: "aud04-batch",
    claim: "the snapshot writes every member's row in one batch, not one statement at a time",
    file: "src/spaces.ts",
    find: "  if (writes.length > 0) await db.batch(writes);",
    replace: "  for (const write of writes) await write.run(); // planted: one statement per row, as before",
    test: "tests/node/fix-a-budget.test.ts",
    expect: "AUD-04: the snapshot writes every member's row in one batch",
  },
  {
    id: "a4-maintainers",
    claim: "a recorded maintainer of the repo is never offered its turn",
    file: "src/rotation.ts",
    find: "    !(context.writers ?? []).includes(login)",
    replace: "    true // planted: only the repo's owner is excluded, not its maintainers",
    test: "tests/node/fix-a-maintainers.test.ts",
    expect: "A4: a recorded maintainer of the repo is never offered its turn",
  },
  {
    id: "a3-completed-turn",
    claim: "a turn whose claim merged is completed, and never lapses",
    file: "src/rotation.ts",
    find: "        \"UPDATE rotation_turns SET state = 'completed' WHERE state IN ('offered', 'accepted') \" +",
    replace: "        \"UPDATE rotation_turns SET state = 'lapsed' WHERE state IN ('offered', 'accepted') \" + // planted: a finished turn is treated as expired",
    test: "tests/node/fix-a-turns.test.ts",
    expect: "A3: a turn whose claim merged is completed, and never lapses",
  },
  {
    id: "aud17a-skip-names",
    claim: "the repo owner's view shows a count of skips and no names",
    file: "src/rotation.ts",
    find: "        skips: found.role === \"owner\" ? (context.skipped.get(repo.repo_id) ?? []).length : 0,",
    replace:
      "        skips: found.role === \"owner\" ? (context.skipped.get(repo.repo_id) ?? []).length : 0,\n" +
      "        skipped_by: context.skipped.get(repo.repo_id) ?? [], // planted: the names beside the count",
    test: "tests/node/m4c-rotation.test.ts",
    expect: "the repo owner's view shows a count of skips and no names",
  },
  {
    id: "aud10-window",
    claim: "rotation counts turns against the live window at the moment of choosing",
    file: "src/rotation.ts",
    find: "      turnsInLiveWindow(a, repo.now) - turnsInLiveWindow(b, repo.now) ||",
    replace: "      Number(a.turns_in_window) - Number(b.turns_in_window) || // planted: the stored count, stale window and all",
    test: "tests/node/fix-a-window.test.ts",
    expect: "AUD-10: a member whose window rolled over counts as zero against it",
  },
  {
    id: "aud08-numbers",
    claim: "two different issue numbers are two contributions, not a repeat",
    file: "src/spaces.ts",
    find: "  const references = [...title.matchAll(/#\\s*(\\d+)/g)].map((match) => match[1] ?? \"\");",
    replace: "  const references: string[] = []; // planted: the issue number is erased along with the version",
    test: "tests/node/fix-a-fold.test.ts",
    expect: "AUD-08: two different issue numbers are two contributions, not a repeat",
  },
  {
    id: "aud06-finalise",
    claim: "the Monday snapshot finalises the week that ended, with Sunday's work in it",
    file: "src/spaces.ts",
    find: "    const finalScores = await podScoresByPod(db, window);",
    replace: "    const finalScores = new Map(); // planted: the finished week is frozen as Sunday morning left it",
    test: "tests/node/fix-a-snapshot.test.ts",
    expect: "AUD-06: the Monday snapshot freezes the week that ended, with Sunday's work in it",
  },
  {
    id: "aud01-payload",
    claim: "no pod route names a member who has not opted in to sharing",
    file: "src/spaces.ts",
    find: "  const sharing = members.filter((member) => Number(member.sharing) === 1);",
    replace: "  const sharing = members; // planted: members who do not share are ranked too",
    test: "tests/node/fix-a-sharing.test.ts",
    expect: "AUD-01: no pod route names a member who has not opted in to sharing",
  },
  {
    id: "aud01-rotation",
    claim: "the rotation lists only members who share",
    file: "src/rotation.ts",
    find: "  const sharing = standing.filter((member) => Number(member.sharing) === 1);",
    replace: "  const sharing = standing; // planted: every member is listed, sharing or not",
    test: "tests/node/fix-a-sharing.test.ts",
    expect: "AUD-01: the rotation lists only members who share",
  },
  {
    id: "aud03-order",
    claim: "an account with a credit entry can be deleted (children before parents)",
    file: "src/account.ts",
    find: "  const plan = await deletionPlan(db, \"users\", userId);",
    replace: "  const plan = (await deletionPlan(db, \"users\", userId)).reverse(); // planted: children last",
    test: "tests/node/fix-a-deletion.test.ts",
    expect: "AUD-03: an account that has earned a credit can be deleted",
  },
  // ---- fix round, lane B (audit 2026-12-13) -------------------------------------------
  {
    id: "AUD-14-body",
    claim: "the sync stores the pull request's description, so a claim can be linked to the issue it names",
    file: "src/sync.ts",
    find: "        const excerpt = bodyExcerpt(item.body);",
    replace: "        const excerpt = null; // planted: the description is never stored",
    test: "tests/node/fixb-aud14.test.ts",
    expect: "AUD-14: discovery stores the description",
  },
  {
    id: "AUD-14-sha",
    claim: "the sync stores the commit GitHub merged the pull request as",
    file: "src/sync.ts",
    find: "          facts?.mergedCommit ?? null,",
    replace: "          null, // planted: the merge sha is never stored",
    test: "tests/node/fixb-aud14.test.ts",
    expect: "AUD-14: the detail phase records the merge sha",
  },
  {
    id: "AUD-05-terms",
    claim: "a refresh never erases the owner-set points or the 'done when' line",
    file: "src/tasks.ts",
    find: '            "url = excluded.url, updated_at = excluded.updated_at",',
    replace: '            "url = excluded.url, updated_at = excluded.updated_at, points = NULL, done_when = NULL", // planted: the refresh erases the terms',
    test: "tests/node/fixb-aud05.test.ts",
    expect: "AUD-05 refresh: a refresh keeps the owner's points",
  },
  {
    id: "AUD-05-failed",
    claim: "a failed fetch is recorded as failed and never empties the open set",
    file: "src/tasks.ts",
    find: "      if (!collected.ok) {",
    replace: "      if (false) { // planted: a failed fetch is treated as a successful empty one",
    test: "tests/node/fixb-aud05.test.ts",
    expect: "AUD-05 failedFetch: a failed fetch is recorded as failed",
  },
  {
    id: "AUD-05-earnonly",
    claim: "a recompute never lowers an entry that has already earned",
    file: "src/credits.ts",
    find: '          "earned = MAX(credit_entries.earned, excluded.earned), " +',
    replace: '          "earned = excluded.earned, " + // planted: a recompute may lower an earned entry',
    test: "tests/node/fixb-aud05.test.ts",
    expect: "AUD-05 closed: an issue that closes leaves the open set",
  },
  {
    id: "AUD-24-scope",
    claim: "the credits fold is per member and per week, exactly as the leaderboard folds",
    file: "src/credits.ts",
    find: "    const repeat = seen.has(key);",
    replace:
      "    const repeat = seen.has(row.repo_full_name + normaliseTitle(row.title)); // planted: pod-wide, all-time fold",
    test: "tests/node/fixb-aud24.test.ts",
    expect: "AUD-24: one member's earlier work never makes another member's work a repeat",
  },
  {
    id: "AUD-07-actor",
    claim: "D24's self-merge rule is judged from the merge event's actor, in every repo",
    file: "src/credits.ts",
    find: "    else if (merger === author) reason = \"self_merged\";",
    replace: "    else if (row.own_merge === 1) reason = \"self_merged\"; // planted: the own-repo flag decides",
    test: "tests/node/fixb-aud07.test.ts",
    expect: "AUD-07: a member's author-merge into somebody else's repository earns nothing",
  },
  {
    id: "AUD-09-prefix",
    claim: "claim matching uses an exact #N token across every candidate pull request",
    file: "src/tasks.ts",
    find: "    const pr = matches.find((candidate) => candidate.id === claim.pr_id) ?? matches[matches.length - 1] ?? null;",
    replace: "    const pr = candidates.length === 0 ? null : candidates[candidates.length - 1]; // planted: the newest prefix match wins",
    test: "tests/node/fixb-aud09.test.ts",
    expect: "AUD-09: a later '#10' pull request does not shadow the '#1' pull request",
  },
  {
    id: "AUD-01-consent",
    claim: "no credits or balances answer names a member who does not share, or one who has left",
    file: "src/credits.ts",
    find: '        "SELECT m.user_id AS user_id, u.login AS login FROM space_members m JOIN users u ON u.id = m.user_id " +\n          "JOIN sharing_prefs s ON s.user_id = m.user_id AND s.space_id = m.space_id AND s.share_activity = 1 " +\n          "WHERE m.space_id = ?",',
    replace: '        "SELECT m.user_id AS user_id, u.login AS login FROM space_members m JOIN users u ON u.id = m.user_id " +\n          "WHERE m.space_id = ?", // planted: everybody is published',
    test: "tests/node/fixb-aud01.test.ts",
    expect: "AUD-01: the D25 balances route carries no member who does not share",
  },
  {
    id: "AUD-13-issues",
    claim: "authored public issues count toward the contribution metric",
    file: "src/metrics.ts",
    find: "  const issueRows = (\n    start === null ? await issueQuery.bind(member.id).all<AuthoredIssueRow>() : await issueQuery.bind(member.id, start).all<AuthoredIssueRow>()\n  ).results;",
    replace: "  const issueRows: AuthoredIssueRow[] = []; // planted: authored issues contribute nothing",
    test: "tests/node/fixb-aud13.test.ts",
    expect: "AUD-13: an authored public issue counts toward contribution",
  },
  {
    id: "AUD-25-dismissed",
    claim: "a dismissed review is not an outstanding change request",
    file: "src/whose-move.ts",
    find: '  const openChangesRequested = standingReviews(afterPush, "changes_requested");',
    replace:
      '  const openChangesRequested = afterPush.filter((event) => event.type === "reviewed" && event.review_state === "changes_requested"); // planted: dismissals ignored',
    test: "tests/node/fixb-aud25.test.ts",
    expect: "AUD-25: a dismissed 'changes requested' review is no longer an outstanding change request",
  },
  // The three mutants that escaped the 306-test suite in the audit, kept as plants so they cannot
  // escape again quietly.
  {
    id: "mutant-m8-floor",
    claim: "a balance is floored at zero (the auditor's m8-floor mutant)",
    file: "src/credits.ts",
    find: '    const earned = reason === "earned" ? Math.max(0, points - rounds * ROUND_PENALTY) : 0;',
    replace: '    const earned = reason === "earned" ? points + 1 === rounds ? 0 : points - rounds * ROUND_PENALTY : 0; // planted: the floor only covers one case',
    test: "tests/node/fixb-mutants.test.ts",
    expect: "mutant m8-floor",
  },
  {
    id: "mutant-m8-repeat",
    claim: "a run of three near-identical pull requests pays once (the auditor's m8-repeat mutant)",
    file: "src/credits.ts",
    find: "    const repeat = seen.has(key);\n    seen.add(key);",
    replace: "    const repeat = seen.has(key);\n    if (repeat) seen.delete(key); else seen.add(key); // planted: the third of a run earns again",
    test: "tests/node/fixb-mutants.test.ts",
    expect: "mutant m8-repeat",
  },
  {
    id: "mutant-metrics",
    claim: "a reviewed pull request that closed still counts in the reached-review denominator (the auditor's metrics mutant)",
    file: "src/metrics.ts",
    find: "  if (reviewed) target.reachedReviewFinished += 1;",
    replace: '  if (reviewed && row.state === "merged") target.reachedReviewFinished += 1; // planted: closed reviews leave the denominator',
    test: "tests/node/fixb-mutants.test.ts",
    expect: "mutant metrics",
  },
  {
    id: "A12-private",
    claim: "a repository that is not public is never added, and one that turns private is dropped with a reason",
    file: "src/tasks.ts",
    find: '        if (collected.status === 404 || collected.status === 403) {',
    replace: "        if (false) { // planted: a repository that turned private stays in the pod",
    test: "tests/node/fixb-a12.test.ts",
    expect: "A12: a repo that turns private is dropped from the pod",
  },
  {
    id: "A12-add",
    claim: "adding a repository checks with GitHub that it is public",
    file: "src/tasks.ts",
    find: '  if (verification.outcome === "private") return jsonError(409, "private_repo");',
    replace: '  if (false) return jsonError(409, "private_repo"); // planted: a private repository is accepted',
    test: "tests/node/fixb-a12.test.ts",
    expect: "A12: a private repository is refused when it is added",
  },
  {
    id: "A15-call-cap",
    claim: "the live-sync harness stops at or before its stated call cap",
    file: "scripts/live_sync_budget.mjs",
    find: "  return spent + perTickMax <= cap;",
    replace: "  return spent < cap; // planted: the tick's own cost is not reserved",
    test: "tests/node/fixb-a15.test.ts",
    expect: "A15: a cap that is not a whole number of ticks stops BEFORE the cap",
  },
  {
    id: "AUD-04-credits-batch",
    claim: "writing a pod's credit ledger is one batch, not one query per entry",
    file: "src/credits.ts",
    find: "  if (statements.length > 0) await db.batch(statements);",
    replace: "  for (const statement of statements) await statement.run(); // planted: one query per entry",
    test: "tests/node/fixb-aud04-credits.test.ts",
    expect: "AUD-04: writing a pod's ledger is a fixed number of queries",
  },
  {
    id: "A9-paging",
    claim: "the issue refresh reads every page, not just the first 100",
    file: "src/tasks.ts",
    find: "    if (list.length < ISSUE_PAGE_SIZE) return { ok: true, issues: all };",
    replace: "    return { ok: true, issues: all }; // planted: only the first page is ever read",
    test: "tests/node/fixb-aud05.test.ts",
    expect: "A9: the refresh reads every page",
  },
];

function copyRepo() {
  const dir = mkdtempSync(join(tmpdir(), "ossledger-planted-"));
  cpSync(ROOT, dir, {
    recursive: true,
    filter: (source) => {
      const name = source.split("/").pop() ?? "";
      return !["node_modules", ".git", ".wrangler", "docs"].includes(name);
    },
  });
  // The copy needs the same dependencies, without the copy cost.
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  return dir;
}

function runTests(dir, testFile) {
  const result = spawnSync(process.execPath, ["--test", testFile], {
    cwd: dir,
    encoding: "utf8",
    timeout: 180_000,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function plant(dir, entry) {
  const path = join(dir, entry.file);
  const before = readFileSync(path, "utf8");
  const occurrences = before.split(entry.find).length - 1;
  if (occurrences !== 1) {
    return { ok: false, reason: `the anchor appears ${occurrences} times in ${entry.file}` };
  }
  writeFileSync(path, before.replace(entry.find, entry.replace));
  return { ok: true, reason: "" };
}

let failures = 0;

console.log("M2 planted-failure proofs");
console.log(`repo: ${ROOT}`);
console.log("");

// Control: an unmutated copy must be green, or nothing below means anything.
const controlDir = copyRepo();
const controlFiles = [...new Set(PLANTS.map((entry) => entry.test))];
console.log("control - unmutated copy");
let controlOk = true;
for (const file of controlFiles) {
  const result = runTests(controlDir, file);
  const passed = result.status === 0;
  controlOk &&= passed;
  console.log(`  ${passed ? "PASS" : "FAIL"}  ${file} (exit ${result.status})`);
  if (!passed) console.log(result.output.split("\n").filter((line) => line.includes("✖")).slice(0, 5).join("\n"));
}

if (!controlOk) {
  console.log("\nCONTROL FAILED - the copied tree is not green, so no planted failure is evidence.");
  rmSync(controlDir, { recursive: true, force: true });
  process.exit(1);
}

console.log("");
for (const entry of PLANTS) {
  const dir = copyRepo();
  const planted = plant(dir, entry);
  if (!planted.ok) {
    console.log(`FAIL  ${entry.id}: could not plant the defect - ${planted.reason}`);
    failures += 1;
    rmSync(dir, { recursive: true, force: true });
    continue;
  }

  const result = runTests(dir, entry.test);
  const caught = result.status !== 0 && result.output.includes(entry.expect);
  if (!caught) {
    console.log(`FAIL  ${entry.id}: the defect was planted and the test still passed (${entry.expect})`);
    console.log(result.output.split("\n").slice(-15).join("\n"));
    failures += 1;
  } else {
    const named = result.output
      .split("\n")
      .filter((line) => line.includes("✖"))
      .map((line) => line.trim())
      .slice(0, 2)
      .join(" / ");
    console.log(`PASS  ${entry.id}: ${entry.claim}`);
    console.log(`        planted in ${entry.file}; caught by "${entry.expect}" (exit ${result.status})`);
    console.log(`        failing output: ${named}`);
  }

  if (KEEP) console.log(`        copy kept at ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}

rmSync(controlDir, { recursive: true, force: true });

console.log("");
console.log(
  failures === 0
    ? `PLANTED FAILURES: all ${PLANTS.length} defects were caught`
    : `PLANTED FAILURES: ${failures} of ${PLANTS.length} not caught`,
);
process.exit(failures === 0 ? 0 : 1);
