import test from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { counted } from "./count-queries.ts";
import { m3Env } from "./m3-helpers.ts";
import { createToken } from "../../src/tokens.ts";
import { MCP_TOOLS } from "../../src/mcp.ts";
import { callTool, restWithToken } from "./featmcp2-helpers.ts";
import type { Env } from "../../src/env.ts";
import { runNightly } from "../../src/nightly.ts";

/**
 * FEAT-MCP2 (MCP2-6, T6): the D1 query budgets.
 *
 * Every new tool call is measured at 20 sharing members and pinned to the exact number of
 * statements it makes. The tool must never exceed its own REST route's pinned count + 2 (the
 * token check and, for a write, the call log). The nightly run with the 30-day log drop stays at
 * its pinned 49 queries for 20 members across 3 pods - the drop is one statement inside the
 * batch the rotation pass already runs.
 */

const MEMBERS = 20;
const POD = "sp-big";

/** A pod with 20 sharing members and enough rows that every read has data to answer. */
async function bigWorld(): Promise<{
  handle: SqliteDb;
  env: Env;
  readToken: string;
  writeToken: string;
  tokens: { read0: string; write0: string; read1: string; write1: string };
}> {
  const handle = sqliteDb();
  const at = new Date().toISOString();
  const members = Array.from({ length: MEMBERS }, (_, index) => ({ id: `u-${index}`, githubId: `70${index}`, login: `member${index}` }));
  for (const member of members) seedMember(handle, member);
  const raw = handle.raw;
  raw.prepare("INSERT INTO repos (id, owner, name, primary_language, is_private) VALUES ('r-big', 'acme', 'rocket', 'TypeScript', 0)").run();
  raw.prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, 'Big Pod', 'u-0', 'BIGCODE', ?)").run(POD, at);
  for (const [index, member] of members.entries()) {
    raw.prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)").run(POD, member.id, index === 0 ? "owner" : "member", at);
    raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, POD);
    raw.prepare("INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES (?, ?, 1, 0, ?)").run(POD, member.id, at);
    raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
          "VALUES (?, ?, 'r-big', ?, ?, 'merged', 1, 1, ?, ?, ?)",
      )
      .run(`pr-${index}`, member.id, index + 1, `Member ${index} work`, at, at, `https://github.com/acme/rocket/pull/${index + 1}`);
    raw
      .prepare(
        "INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) " +
          "VALUES (?, ?, ?, ?, 'c', 5, 0, 5, 'earned', '2026-W50', ?)",
      )
      .run(`ce-${index}`, POD, member.id, `pr-${index}`, at);
    raw
      .prepare("INSERT INTO alerts (id, user_id, type, dedup_key, message, created_at, delivery_status) VALUES (?, ?, 'needs_you', ?, 'Hi', ?, 'not_requested')")
      .run(`al-${index}`, member.id, `al-${index}`, at);
  }
  raw.prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, 'r-big', 'u-0', ?)").run(POD, at);
  for (const number of [1, 2, 3]) {
    raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('r-big', ?, ?, '[]', ?, ?)")
      .run(number, `Issue ${number}`, `https://github.com/acme/rocket/issues/${number}`, at);
  }
  raw
    .prepare(
      "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) VALUES ('t-big', ?, 'r-big', 'u-1', 'offered', NULL, ?, ?)",
    )
    .run(POD, at, new Date(Date.now() + 6 * 86_400_000).toISOString());
  raw
    .prepare(
      "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, requested_at, lapse_at) VALUES ('req-big', ?, 'pr-1', 'u-1', 'Look', 'open', ?, ?)",
    )
    .run(POD, at, new Date(Date.now() + 6 * 86_400_000).toISOString());
  // Open pull requests for the two actors the success scenarios use (u-0 for ask, u-1 for the
  // turn's linked work).
  for (const [memberId, number] of [["u-0", 50], ["u-1", 51]] as [string, number][]) {
    raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
          "VALUES (?, ?, 'r-big', ?, ?, 'open', 1, 1, ?, NULL, ?)",
      )
      .run(`pr-open-${memberId}`, memberId, number, `Open work ${memberId}`, at, `https://github.com/acme/rocket/pull/${number}`);
  }

  const makeToken = async (member: (typeof members)[number], permission: "read" | "write") =>
    createToken(handle.db, member, { name: `${member.login} ${permission}`, permission }, at);
  const read0 = await makeToken(members[0]!, "read");
  const write0 = await makeToken(members[0]!, "write");
  const read1 = await makeToken(members[1]!, "read");
  const write1 = await makeToken(members[1]!, "write");
  return {
    handle,
    env: m3Env(handle),
    readToken: read0.token,
    writeToken: write0.token,
    tokens: { read0: read0.token, write0: write0.token, read1: read1.token, write1: write1.token },
  };
}

/** Put a world into the state a successful call needs, before anything is counted. */
function prepare(world: Awaited<ReturnType<typeof bigWorld>>, name: string): void {
  const raw = world.handle.raw;
  const at = new Date().toISOString();
  if (name === "pod_review_finish" || name === "pod_review_release") {
    raw.prepare("UPDATE pod_review_requests SET state = 'taken', reviewer_id = 'u-0', taken_at = ? WHERE id = 'req-big'").run(at);
  }
  if (name === "rotation_extend") {
    // u-1 holds an accepted turn whose claim carries an open pull request.
    raw.prepare("INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) VALUES ('cl-big', ?, 'r-big', 1, 'u-1', 'pr_opened', 'pr-open-u-1', ?, ?)").run(POD, at, at);
    raw.prepare("UPDATE rotation_turns SET state = 'accepted', claim_id = 'cl-big' WHERE id = 't-big'").run();
    raw.prepare("INSERT INTO rotation_turn_extra (turn_id, space_id, accepted_at) VALUES ('t-big', ?, ?)").run(POD, at);
  }
}

/** Which member's token the scenario uses: u-1 holds the turn and asked for the review. */
function actorFor(name: string): "0" | "1" {
  return name === "rotation_extend" || name === "pod_review_withdraw" ? "1" : "0";
}

/** Tool arguments at the big world, and the REST body (if any) its route takes. */
const ARGS: Record<string, { args: Record<string, unknown>; method: string; path: string; body?: unknown }> = {
  my_pods: { args: {}, method: "GET", path: "/api/v1/spaces" },
  pod_activity: { args: { space: POD }, method: "GET", path: `/api/v1/spaces/${POD}/activity/events` },
  pod_metrics: { args: { space: POD }, method: "GET", path: `/api/v1/spaces/${POD}/metrics` },
  pod_leaderboard: { args: { space: POD }, method: "GET", path: `/api/v1/spaces/${POD}/leaderboard` },
  my_credits: { args: { space: POD }, method: "GET", path: `/api/v1/spaces/${POD}/credits` },
  my_credit_statement: {
    args: { space: POD, show: "all", from: "all", page: 1, per_page: 25 },
    method: "GET",
    path: `/api/v1/spaces/${POD}/credits?show=all&from=all&page=1&per_page=25`,
  },
  rotation_status: { args: { space: POD }, method: "GET", path: `/api/v1/spaces/${POD}/rotation` },
  pod_reviews: { args: { space: POD }, method: "GET", path: `/api/v1/spaces/${POD}/reviews` },
  rotation_extend: { args: { space: POD }, method: "POST", path: `/api/v1/spaces/${POD}/rotation/extend` },
  rotation_set_turn_length: {
    args: { space: POD, repo: "r-big", turn_days: 14 },
    method: "PUT",
    path: `/api/v1/spaces/${POD}/rotation/repos/r-big/turn-length`,
    body: { turn_days: 14 },
  },
  pod_review_ask: { args: { space: POD, pr: "pr-open-u-0" }, method: "POST", path: `/api/v1/spaces/${POD}/reviews`, body: { pr: "pr-open-u-0" } },
  pod_review_take: { args: { space: POD, request: "req-big" }, method: "POST", path: `/api/v1/spaces/${POD}/reviews/take`, body: { request: "req-big" } },
  pod_review_finish: {
    args: { space: POD, request: "req-big", outcome: "Good" },
    method: "POST",
    path: `/api/v1/spaces/${POD}/reviews/done`,
    body: { request: "req-big", outcome: "Good" },
  },
  pod_review_release: {
    args: { space: POD, request: "req-big" },
    method: "POST",
    path: `/api/v1/spaces/${POD}/reviews/release`,
    body: { request: "req-big" },
  },
  pod_review_withdraw: {
    args: { space: POD, request: "req-big" },
    method: "POST",
    path: `/api/v1/spaces/${POD}/reviews/withdraw`,
    body: { request: "req-big" },
  },
};

/**
 * The pinned query count of each new tool call at 20 sharing members. Measured, not guessed:
 * each figure is printed by the test's diagnostic and the test asserts equality, so a change in
 * a handler or the log shows up here and whoever changed it has to say why.
 */
const PINS: Record<string, number> = {
  my_pods: 3,
  // Added at the merge with FEAT-AML: the same 5 queries as the timeline route itself, measured.
  pod_activity: 5,
  // Merge of FEAT-AML: the metrics route reads its new figures in 4 queries, so the tool is 6.
  pod_metrics: 6,
  pod_leaderboard: 6,
  my_credits: 8,
  my_credit_statement: 8,
  rotation_status: 14,
  pod_reviews: 12,
  rotation_extend: 6,
  rotation_set_turn_length: 6,
  pod_review_ask: 8,
  pod_review_take: 8,
  // Merge of FEAT-PDC: finishing a review also queues the pod's channel post (one query).
  pod_review_finish: 9,
  pod_review_release: 7,
  pod_review_withdraw: 6,
};

for (const name of Object.keys(PINS)) {
  test(`MCP2-6 budget: ${name} makes a pinned number of D1 queries at ${MEMBERS} sharing members, within its route's count + 2`, async (t) => {
    const toolWorld = await bigWorld();
    const routeWorld = await bigWorld();
    prepare(toolWorld, name);
    prepare(routeWorld, name);
    const tool = MCP_TOOLS.find((entry) => entry.name === name);
    assert.ok(tool !== undefined);
    const tokenFor = (world: Awaited<ReturnType<typeof bigWorld>>) => {
      const one = actorFor(name) === "1";
      if (tool.permission === "read") return one ? world.tokens.read1 : world.readToken;
      return one ? world.tokens.write1 : world.writeToken;
    };
    const spec = ARGS[name]!;

    const toolCounter = counted(toolWorld.handle);
    const call = await callTool({ ...toolWorld.env, DB: toolCounter.db }, tokenFor(toolWorld), name, spec.args);
    const toolQueries = toolCounter.queries();
    t.diagnostic(`${name}: tool ${toolQueries} D1 queries (pinned ${PINS[name]})`);
    assert.equal(call.error, undefined, `${name}: ${JSON.stringify(call.body)}`);
    assert.equal(toolQueries, PINS[name], `${name} made ${toolQueries} D1 queries, pinned ${PINS[name]}`);

    const routeCounter = counted(routeWorld.handle);
    const response = await restWithToken(
      { ...routeWorld.handle, db: routeCounter.db } as unknown as SqliteDb,
      tokenFor(routeWorld),
      spec.method,
      spec.path,
      spec.body,
    );
    assert.ok(response.status < 500, `route ${spec.path} answered ${response.status}`);
    const routeQueries = routeCounter.queries();
    t.diagnostic(`${name}: route ${routeQueries} D1 queries, ceiling ${routeQueries + 2}`);
    assert.ok(toolQueries <= routeQueries + 2, `${name}: ${toolQueries} tool queries exceeds its route's ${routeQueries} + 2`);

    // A read tool calls the route's handler exactly; a write tool adds the one log INSERT.
    assert.ok(toolQueries <= routeQueries + 3, `${name}: more than the route plus a log`);
    toolWorld.handle.close();
    routeWorld.handle.close();
  });
}

test("MCP2-6: the nightly with the log drop stays at its pinned 49 queries (20 members, 3 pods)", async (t) => {
  const handle = sqliteDb();
  const members = Array.from({ length: 20 }, (_, index) => ({ id: `u-${index}`, githubId: `90${index}`, login: `member${index}` }));
  for (const member of members) seedMember(handle, member);
  for (let pod = 0; pod < 3; pod += 1) {
    const owner = members[pod]!;
    handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(`sp-${pod}`, `Pod ${pod}`, owner.id, `CODE${pod}`);
    handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, 'acme', ?, 0)").run(`r-${pod}`, `rocket${pod}`);
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(`sp-${pod}`, `r-${pod}`, owner.id);
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, 1, 'An issue', '[]', 'u1', '2026-12-01T00:00:00Z')")
      .run(`r-${pod}`);
    for (const [index, member] of members.entries()) {
      handle.raw
        .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
        .run(`sp-${pod}`, member.id, index === pod ? "owner" : "member");
      handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, `sp-${pod}`);
      for (const number of [1, 2]) {
        handle.raw
          .prepare(
            "INSERT OR IGNORE INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
              "VALUES (?, ?, ?, ?, ?, 'merged', 1, 1, '2026-12-07T00:00:00Z', '2026-12-08T10:00:00Z', 'x')",
          )
          .run(`pr-${index}-${pod}-${number}`, member.id, `r-${pod}`, index * 100 + pod * 10 + number, `Work ${index} ${pod} ${number}`);
      }
    }
  }
  // A revoked token with a call row old enough to drop: the drop runs inside the nightly batch.
  handle.raw.prepare("INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at, revoked_at) VALUES ('tok-old', 'u-0', 'h', 'old', 'write', '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z')").run();
  handle.raw
    .prepare("INSERT INTO mcp_calls (id, token_id, user_id, tool, space_id, outcome, at) VALUES ('call-old', 'tok-old', 'u-0', 'claim_task', NULL, 'ok', '2026-11-02T00:00:00Z')")
    .run();

  const counter = counted(handle);
  const result = await runNightly({ ...m3Env(handle), DB: counter.db }, "2026-12-12T02:00:00.000Z");
  const whole = counter.queries();
  t.diagnostic(`nightly with log drop: ${whole} D1 queries`);
  assert.equal(result.error, null, `the nightly reported an error: ${result.error}`);
  assert.equal(whole, 49, `the nightly made ${whole} D1 queries (pinned 49)`);
  const left = handle.raw.prepare("SELECT COUNT(*) AS n FROM mcp_calls WHERE id = 'call-old'").get() as { n: number };
  assert.equal(Number(left.n), 0, "the 30-day drop did not run inside the nightly");
  handle.close();
});

test("MCP2-6: every new tool has a pinned budget, and the pin table names only real tools", () => {
  const newTools = [
    "my_pods",
    "pod_activity",
    "pod_metrics",
    "pod_leaderboard",
    "my_credits",
    "my_credit_statement",
    "rotation_status",
    "pod_reviews",
    "rotation_extend",
    "rotation_set_turn_length",
    "pod_review_ask",
    "pod_review_take",
    "pod_review_finish",
    "pod_review_release",
    "pod_review_withdraw",
  ];
  const names = new Set(MCP_TOOLS.map((tool) => tool.name));
  for (const name of newTools) {
    assert.ok(PINS[name] !== undefined, `no pinned query count for ${name}`);
    assert.ok(names.has(name), `${name} is not a tool`);
    assert.ok((PINS[name] ?? -1) > 0, `the pinned count for ${name} was never measured`);
  }
  assert.deepEqual(
    Object.keys(PINS).sort(),
    [...newTools].sort(),
    "the pin table and the new-tool list have drifted apart",
  );
  assert.equal(ARGS["my_pods"] !== undefined, true);
});
