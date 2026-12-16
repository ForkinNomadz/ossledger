import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb } from "./sqlite-d1.ts";
import { schemaSql } from "./sqlite-d1.ts";

/**
 * The schema is part of the spec (docs/tech-spec.md, "Data model (D1)": "Keys and
 * uniqueness are part of the spec; schema.sql must carry them"). These tests read the
 * real file and assert the constraints exist and bite, rather than trusting the file.
 */

const REQUIRED_TABLES = [
  "alert_prefs",
  "alerts",
  "api_tokens",
  "claims",
  "issues_authored",
  "leaderboard_snapshots",
  "lessons",
  // M3: the member's theme and mode (D21 moved them off the device when accounts arrived).
  // Not in the tech-spec's data model for the same reason as member_pr_state: it is a
  // per-member view, added after the model was written.
  "member_settings",
  // M4: invite-code attempts, so a code cannot be guessed by brute force. Not in the data
  // model because the rate limit arrived with the join route.
  "join_attempts",
  // M4b: which pod was refreshed, when, and whose GitHub connection did it. Not in the data
  // model because the sync-actor record arrived with the open-issue sync; M4b report.
  "pod_issue_sync",
  // M4c: rotation. Per-member standing, the turns offered, and who skipped which repo. Not in the
  // data model because D23 arrived after it; M4c report.
  "rotation_members",
  "rotation_turns",
  "rotation_skips",
  // M8: the credit ledger (one entry per merged pull request) and the task's points/done-when
  // columns. The table is in the M8 section of the data model; this list is the schema test's.
  "credit_entries",
  // FEAT-CR (D23a): a repository's turn length, and what a turn carries beyond its own row
  // (when it was accepted, the extensions it used, whether the quiet flag was written).
  "rotation_repo_settings",
  "rotation_turn_extra",
  // FEAT-1 (D22): followed repos, and the issues one member's own refresh cached for them.
  "followed_repos",
  "followed_issues",
  // D22 (M2u): the per-member snooze/handled state. Not in the tech-spec's data model
  // because D22 added the feature after it; the reason and the rejected alternative
  // (columns on pull_requests) are in docs/tech-spec.md.
  "member_pr_state",
  "open_issues",
  "pr_events",
  "pull_requests",
  "repos",
  "review_rounds",
  "sessions",
  "sharing_prefs",
  "space_members",
  "space_repos",
  "spaces",
  "sync_cursors",
  "sync_runs",
  "tokens",
  "users",
  // Feature lane 2 (FEAT-2): pod review requests, the terms frozen for a claim, and the record of
  // who changed a task's terms. All three are in the data model (the lane's own lines there).
  "pod_review_requests",
  "claim_terms",
  "task_term_changes",
  // FEAT-PDC (D26): the pod's Discord channel and its queued posts. Both are in the data model
  // (the lane's own lines there).
  "pod_channels",
  "pod_channel_posts",
  // FEAT-MCP2 (D18a): the write-call log for the agent endpoint.
  "mcp_calls",
];

test("schema.sql applies to a fresh database and re-applies to an existing one", () => {
  const first = sqliteDb({ schema: false });
  first.exec(schemaSql());
  const second = sqliteDb({ schema: false });
  second.exec(schemaSql());
  second.exec(schemaSql()); // idempotent

  const tables = (second.raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[]).map((row) => row.name);

  for (const table of REQUIRED_TABLES) {
    assert.ok(tables.includes(table), `missing table ${table}`);
  }
  assert.equal(tables.length, REQUIRED_TABLES.length, "a table exists that the spec does not list");

  first.close();
  second.close();
});

test("pull_requests carries UNIQUE(repo_id, number) and the (user_id, state) index", () => {
  const handle = sqliteDb();
  handle.exec(`
    INSERT INTO users VALUES ('u1', '1', 'member', '2026-12-01T00:00:00Z');
    INSERT INTO repos (id, owner, name) VALUES ('r1', 'acme', 'rocket');
  `);

  const insert = handle.raw.prepare(
    "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url) " +
      "VALUES (?, 'u1', 'r1', 1, 'title', 'open', '2026-12-01T00:00:00Z', 'https://example.invalid/1')",
  );
  insert.run("p1");
  assert.throws(() => insert.run("p2"), /UNIQUE/i, "a second row with the same repo+number was accepted");

  const indexes = (handle.raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pull_requests'")
    .all() as { name: string }[]).map((row) => row.name);
  assert.ok(indexes.includes("idx_pull_requests_user_state"), "missing (user_id, state) index");

  handle.close();
});

test("CHECK constraints refuse states and flags the spec does not allow", () => {
  const handle = sqliteDb();
  handle.exec(`
    INSERT INTO users VALUES ('u1', '1', 'member', '2026-12-01T00:00:00Z');
    INSERT INTO repos (id, owner, name) VALUES ('r1', 'acme', 'rocket');
    INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url)
      VALUES ('p1', 'u1', 'r1', 1, 'title', 'open', '2026-12-01T00:00:00Z', 'https://example.invalid/1');
  `);

  assert.throws(
    () =>
      handle.raw
        .prepare(
          "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url) " +
            "VALUES ('p2', 'u1', 'r1', 2, 'title', 'reopened', '2026-12-01T00:00:00Z', 'https://example.invalid/2')",
        )
        .run(),
    /CHECK/i,
  );

  assert.throws(
    () =>
      handle.raw
        .prepare("INSERT INTO api_tokens VALUES ('t1', 'u1', 'h', 'name', 'admin', '2026-12-01', NULL, NULL)")
        .run(),
    /CHECK/i,
  );

  assert.throws(
    () => handle.raw.prepare("INSERT INTO sync_cursors (user_id, phase, cursor, updated_at) VALUES ('u1', 'weekly', '', 'x')").run(),
    /CHECK/i,
  );

  handle.close();
});

test("claims allow one live claim per space+repo+issue and keep finished ones", () => {
  const handle = sqliteDb();
  handle.exec(`
    INSERT INTO users VALUES ('u1', '1', 'member', '2026-12-01T00:00:00Z');
    INSERT INTO repos (id, owner, name) VALUES ('r1', 'acme', 'rocket');
    INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('s1', 'group', 'u1', 'code', '2026-12-01');
    INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, claimed_at, updated_at)
      VALUES ('c1', 's1', 'r1', 7, 'u1', 'claimed', '2026-12-01', '2026-12-01');
  `);

  assert.throws(
    () =>
      handle.raw
        .prepare(
          "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, claimed_at, updated_at) " +
            "VALUES ('c2', 's1', 'r1', 7, 'u1', 'claimed', '2026-12-02', '2026-12-02')",
        )
        .run(),
    /UNIQUE/i,
    "a second live claim on the same issue was accepted",
  );

  handle.raw
    .prepare(
      "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, claimed_at, updated_at) " +
        "VALUES ('c3', 's1', 'r1', 7, 'u1', 'dropped', '2026-12-03', '2026-12-03')",
    )
    .run();

  const live = handle.raw
    .prepare("SELECT id, state FROM claims WHERE space_id = 's1' AND repo_id = 'r1' AND issue_number = 7")
    .all() as { id: string; state: string }[];
  assert.equal(live.length, 2, "history was lost");
  handle.close();
});
