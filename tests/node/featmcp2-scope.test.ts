import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS } from "../../src/mcp.ts";
import { buildWorld, callTool, VALID_ARGS, NO_SPACE_TOOLS, POD, D } from "./featmcp2-helpers.ts";
import type { Person } from "./featmcp2-helpers.ts";

/**
 * FEAT-MCP2 (MCP2-11): the scope matrix.
 *
 * Every tool x {member who shares, member who does not share, pod owner, non-member, a pod id that
 * does not exist}. A non-member and a pod that does not exist answer identically (no existence
 * leak, A4), and a member who does not share (delta) never appears in another member's tool
 * result: the JSON is scanned for delta's login and id.
 */

function withSpace(args: Record<string, unknown>, space: string): Record<string, unknown> {
  return "space" in args ? { ...args, space } : args;
}

test("MCP2-11: a non-member and a pod that does not exist answer identically for every tool", async () => {
  const world = await buildWorld();
  for (const tool of MCP_TOOLS) {
    const args = VALID_ARGS[tool.name] ?? {};
    if (NO_SPACE_TOOLS.includes(tool.name)) continue;
    const outsider = await callTool(world.env, world.tokens.OUT.write.token, tool.name, args);
    const missing = await callTool(world.env, world.tokens.A.write.token, tool.name, withSpace(args, "sp-does-not-exist"));
    assert.equal(outsider.error, undefined, `${tool.name}: ${JSON.stringify(outsider.body)}`);
    assert.equal(missing.error, undefined, `${tool.name}: ${JSON.stringify(missing.body)}`);
    assert.equal(outsider.result.isError, true, `${tool.name} let a non-member through`);
    assert.equal(missing.result.isError, true, `${tool.name}: a missing pod answered a success`);
    assert.equal(
      outsider.result.content[0].text,
      missing.result.content[0].text,
      `${tool.name}: a non-member's refusal differs from a missing pod's (existence leak)`,
    );
    assert.equal(outsider.result.content[0].text, JSON.stringify({ error: "not_found" }), `${tool.name}: unexpected refusal`);
  }
  world.handle.close();
});

test("MCP2-11: a member who shares (and the pod owner) get their own answer for every read tool", async () => {
  const world = await buildWorld();
  world.handle.raw
    .prepare("INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES (?, '2026-W49', ?, 9, ?, 1)")
    .run(POD, world.people.A.id, world.at);
  for (const person of [world.people.A, world.people.B]) {
    const key = person.id === world.people.A.id ? "A" : "B";
    const token = world.tokens[key as "A" | "B"].read.token;
    for (const tool of MCP_TOOLS.filter((entry) => entry.permission === "read")) {
      const args =
        tool.name === "pod_leaderboard" ? { space: POD, week: "2026-W49" } : (VALID_ARGS[tool.name] ?? {});
      const call = await callTool(world.env, token, tool.name, args);
      assert.equal(call.result?.isError, false, `${person.login} / ${tool.name}: ${JSON.stringify(call.body)}`);
    }
  }
  world.handle.close();
});

test("MCP2-11: a member who does not share sees their own rows only and never a pod roster that names them", async () => {
  const world = await buildWorld();
  const credits = await callTool(world.env, world.tokens.D.read.token, "my_credits", { space: POD });
  assert.equal(credits.result?.isError, false, JSON.stringify(credits.body));
  const body = credits.result.structuredContent;
  assert.equal(body.pod.members.some((member: { login: string }) => member.login === D.login), false, "a non-sharing member appeared in the pod's roster");
  assert.equal(body.pod.members.length, 3, "the sharing members are in the roster");
  assert.equal(body.rank, null, "a non-sharing member was ranked");
  assert.ok(body.balances === undefined);
  const reviews = await callTool(world.env, world.tokens.D.read.token, "pod_reviews", { space: POD });
  assert.equal(reviews.result?.isError, false, JSON.stringify(reviews.body));
  assert.equal(reviews.result.structuredContent.sharing, false);
  assert.equal(reviews.result.structuredContent.not_sharing_note !== null, true, "the non-sharing member is not told why");
  // Taking a review would put delta's name on a shared page, so it is refused with the route's reason.
  const take = await callTool(world.env, world.tokens.D.write.token, "pod_review_take", { space: POD, request: "req-b-open" });
  assert.equal(take.result?.isError, true);
  assert.equal(JSON.parse(take.result.content[0].text).error, "sharing_off");
  world.handle.close();
});

test("MCP2-11: a member who does not share appears in no other member's tool result (scan for login and id)", async () => {
  const world = await buildWorld();
  // Give delta a live review request and a merged pull request of their own, so their rows would
  // be the ones a leak would carry.
  world.handle.raw
    .prepare(
      "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, requested_at, lapse_at) " +
        "VALUES ('req-d-open', ?, 'pr-d-open', ?, 'delta private note', 'open', ?, ?)",
    )
    .run(POD, D.id, world.at, world.at);
  world.handle.raw
    .prepare("UPDATE pull_requests SET state = 'merged', merged_at = ? WHERE id = 'pr-d-open'")
    .run(world.at);

  const shareCallers = ["A", "B", "C"] as const;
  for (const key of shareCallers) {
    const token = world.tokens[key].read.token;
    for (const tool of MCP_TOOLS.filter((entry) => entry.permission === "read")) {
      const args = VALID_ARGS[tool.name] ?? {};
      const call = await callTool(world.env, token, tool.name, args);
      const json = JSON.stringify(call.result ?? call.error ?? {});
      assert.ok(!json.includes(D.login), `${key} / ${tool.name} names the non-sharing member's login: ${json.slice(0, 300)}`);
      assert.ok(!json.includes(`"${D.id}"`) && !json.includes(`:${D.id}`), `${key} / ${tool.name} carries the non-sharing member's id: ${json.slice(0, 300)}`);
    }
  }
  // The same scan for the outsider's own (empty) answers.
  for (const tool of MCP_TOOLS.filter((entry) => entry.permission === "read")) {
    const call = await callTool(world.env, world.tokens.OUT.read.token, tool.name, VALID_ARGS[tool.name] ?? {});
    const json = JSON.stringify(call.result ?? call.error ?? {});
    assert.ok(!json.includes(D.login), `an outsider saw the non-sharing member's login via ${tool.name}`);
  }
  world.handle.close();
});

test("MCP2-11: the scope matrix runs every tool for every kind of caller without a crash", async () => {
  const world = await buildWorld();
  const callers: [Person, string][] = [
    [world.people.A, world.tokens.A.write.token],
    [world.people.B, world.tokens.B.write.token],
    [world.people.C, world.tokens.C.write.token],
    [world.people.D, world.tokens.D.write.token],
    [world.people.OUT, world.tokens.OUT.write.token],
  ];
  for (const [person, token] of callers) {
    for (const tool of MCP_TOOLS) {
      const args = VALID_ARGS[tool.name] ?? {};
      const call = await callTool(world.env, token, tool.name, args);
      // Every tool answers a member call as either a result or a protocol error, never a crash:
      // the 500 path would be an HTML/text response rather than a JSON-RPC envelope.
      assert.ok(
        call.result !== undefined || call.error !== undefined,
        `${person.login} / ${tool.name}: the endpoint did not answer a JSON-RPC envelope: ${JSON.stringify(call.body).slice(0, 200)}`,
      );
    }
  }
  world.handle.close();
});
