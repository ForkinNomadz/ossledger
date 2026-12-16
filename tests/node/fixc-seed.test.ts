import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain .mjs fixtures, no type declarations
import { seedSql, podSql } from "../../fixtures/m2u-seed.mjs";
// @ts-expect-error plain .mjs fixtures, no type declarations
import { laneBSeedSql } from "../../fixtures/laneb-seed.mjs";
// @ts-expect-error plain .mjs fixtures, no type declarations
import { assertSeedValid, seedProblems } from "../../fixtures/seed-check.mjs";

/**
 * Audit gap A14 (fix round, lane C): the browser-run fixtures obey the schema's and the API's
 * own rules, and a fixture that does not stops the run.
 *
 * The rules are in fixtures/seed-check.mjs; this file proves (1) both shipped fixtures pass,
 * (2) each rule can fail, with a small invalid seed per rule, and (3) the two browser runs call
 * the check before they start a Worker, so an invalid row is a loud failure, not a page that
 * repeats it back.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const NOW = "2026-12-13T12:00:00.000Z";

test("A14: the M2u fixture (with its pod) is valid", () => {
  const problems = seedProblems(seedSql(NOW) + podSql(NOW), { now: NOW }) as string[];
  assert.deepEqual(problems, []);
  const failed = seedProblems(seedSql(NOW, { failed: true, pendingDetail: 3 }) + podSql(NOW), { now: NOW }) as string[];
  assert.deepEqual(failed, [], "the forced-failure variant of the fixture is invalid");
});

test("A14: the lane B fixture is valid", () => {
  assert.deepEqual(seedProblems(laneBSeedSql(NOW), { now: NOW }) as string[], []);
});

/** A one-member world to hang a single bad row on. */
const BASE = `
PRAGMA foreign_keys = ON;
INSERT INTO users (id, github_id, login, created_at) VALUES ('u1', '1', 'dev', '2026-01-01T00:00:00Z');
INSERT INTO users (id, github_id, login, created_at) VALUES ('u2', '2', 'other', '2026-01-01T00:00:00Z');
INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('r1', 'acme', 'rocket', 'Rust', '2026-01-01T00:00:00Z');
INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('r2', 'dev', 'mine', 'Rust', '2026-01-01T00:00:00Z');
`;

function pr(id: string, fields: Record<string, string | number | null> = {}): string {
  const row: Record<string, string | number | null> = {
    id,
    user_id: "u1",
    repo_id: "r1",
    number: 1,
    title: "A change",
    state: "open",
    is_draft: 0,
    confirmed: 1,
    self_merged_own_repo: 0,
    reached_review: 0,
    opened_at: "2026-12-01T00:00:00Z",
    closed_at: null,
    merged_at: null,
    base_branch: "main",
    pr_url: `https://github.com/acme/rocket/pull/${id}`,
    final_synced_at: "2026-12-10T00:00:00Z",
    mergeable_state: "clean",
    review_decision: "none",
    ci_state: "unknown",
    move_state: "their_move",
    move_reason: "awaiting_first_response",
    move_since: "2026-12-01T00:00:00Z",
    ...fields,
  };
  const literal = (value: string | number | null) => (value === null ? "NULL" : typeof value === "number" ? String(value) : `'${value.replace(/'/g, "''")}'`);
  return `INSERT INTO pull_requests (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(literal).join(", ")});\n`;
}

test("A14: the control seed is valid, and each rule fails on the row that breaks it", () => {
  const problemsOf = (sql: string) => seedProblems(BASE + sql, { now: NOW }) as string[];
  assert.deepEqual(problemsOf(pr("ok")), [], "the control seed is not valid, so the cases below prove nothing");

  const cases: [string, string, RegExp][] = [
    ["a merged pull request with no close time", pr("m", { state: "merged", merged_at: "2026-12-05T00:00:00Z", move_state: null, move_reason: null, move_since: null }), /merged but its close time is not its merge time/],
    ["an open pull request with a merge time", pr("o", { merged_at: "2026-12-05T00:00:00Z" }), /open but has a close or merge time/],
    ["a closed pull request that also merged", pr("c", { state: "closed", closed_at: "2026-12-05T00:00:00Z", merged_at: "2026-12-05T00:00:00Z", move_state: null, move_reason: null, move_since: null }), /closed without a merge but has a merge time/],
    ["an own-repo flag on somebody else's repo", pr("f", { self_merged_own_repo: 1 }), /says own-repo 1 but the repo belongs to acme/],
    ["a conflicts reason with no conflict", pr("x", { move_state: "your_move", move_reason: "conflicts_with_base" }), /stored as your_move\/conflicts_with_base but its own facts and events give their_move\/awaiting_first_response/],
    ["a finished pull request that still has a move", pr("d", { state: "closed", closed_at: "2026-12-05T00:00:00Z" }), /finished but still has a move state/],
    [
      "a credit for a pull request somebody else wrote",
      pr("w", { user_id: "u2", state: "merged", closed_at: "2026-12-05T00:00:00Z", merged_at: "2026-12-05T00:00:00Z", move_state: null, move_reason: null, move_since: null }) +
        "INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('s1', 'Pod', 'u1', 'CODE', '2026-12-01T00:00:00Z');\n" +
        "INSERT INTO credit_entries (id, space_id, user_id, pr_id, points, rounds, earned, reason, week, created_at) VALUES ('c1', 's1', 'u1', 'w', 5, 1, 4, 'earned', '2026-W49', '2026-12-06T00:00:00Z');\n",
      /credits u1 for a pull request u2 wrote/,
    ],
    [
      "a credit for a pull request that is still open",
      pr("p") +
        "INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('s1', 'Pod', 'u1', 'CODE', '2026-12-01T00:00:00Z');\n" +
        "INSERT INTO credit_entries (id, space_id, user_id, pr_id, points, rounds, earned, reason, week, created_at) VALUES ('c1', 's1', 'u1', 'p', 5, 1, 4, 'earned', '2026-W49', '2026-12-06T00:00:00Z');\n",
      /for a pull request that is open, not merged/,
    ],
    [
      "a credit whose earned does not follow its points and rounds",
      pr("e", { state: "merged", closed_at: "2026-12-05T00:00:00Z", merged_at: "2026-12-05T00:00:00Z", move_state: null, move_reason: null, move_since: null }) +
        "INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('s1', 'Pod', 'u1', 'CODE', '2026-12-01T00:00:00Z');\n" +
        "INSERT INTO credit_entries (id, space_id, user_id, pr_id, points, rounds, earned, reason, week, created_at) VALUES ('c1', 's1', 'u1', 'e', 5, 1, 5, 'earned', '2026-W49', '2026-12-06T00:00:00Z');\n",
      /earned 5 but its own points and rounds say 4/,
    ],
    [
      "turns in a rotation window that has no start",
      "INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('s1', 'Pod', 'u1', 'CODE', '2026-12-01T00:00:00Z');\n" +
        "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) VALUES ('s1', 'u1', 1, 0, 0, NULL, 2, '2026-12-01T00:00:00Z');\n",
      /2 turns in a window that has no start/,
    ],
  ];
  for (const [label, sql, expected] of cases) {
    const problems = problemsOf(sql);
    assert.ok(problems.some((problem) => expected.test(problem)), `${label}: the check did not report it (got ${JSON.stringify(problems)})`);
  }
});

test("A14: assertSeedValid throws, with every problem listed", () => {
  assert.throws(
    () => assertSeedValid(BASE + pr("a", { number: 1, self_merged_own_repo: 1 }) + pr("b", { number: 2, merged_at: "2026-12-05T00:00:00Z" }), "test", { now: NOW }),
    (error: Error) => /the test fixture is invalid/.test(error.message) && /own-repo/.test(error.message) && /open but has a close or merge time/.test(error.message),
  );
  assert.throws(() => assertSeedValid("INSERT INTO nowhere VALUES (1);", "test", { now: NOW }), /the seed does not apply/);
});

test("A14: both browser runs check their fixture before a Worker starts", () => {
  for (const script of ["m2u_e2e.mjs", "laneb_e2e.mjs"]) {
    const source = readFileSync(join(ROOT, "scripts", script), "utf8");
    assert.match(source, /assertSeedValid\(/, `${script} does not check its fixture`);
    assert.match(source, /fixtures\/seed-check\.mjs/, `${script} does not import the seed check`);
  }
});
