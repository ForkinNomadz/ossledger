import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS } from "../../src/mcp.ts";
import { buildWorld, callTool, restWithToken, POD, POD_NAME, A, B } from "./featmcp2-helpers.ts";
import type { World } from "./featmcp2-helpers.ts";

/**
 * FEAT-MCP2 (MCP2-8): parity for every read tool.
 *
 * Each read tool's `structuredContent` equals the REST route's JSON for the same member, pod and
 * arguments, on the shared seeded fixture - because the tool calls the route's own handler. The
 * table below is keyed by tool name and the test is generated from MCP_TOOLS, so a read tool
 * added without a parity entry fails the suite ("a new tool without a parity test").
 */

interface ParityCase {
  args: Record<string, unknown>;
  path: (w: World) => string;
  /** Compare, or throw. The default is strict deep equality. */
  compare?: (tool: any, rest: any) => void;
}

const PARITY: Record<string, ParityCase> = {
  my_pods: { args: {}, path: () => "/api/v1/spaces" },
  list_open_tasks: { args: { space: POD }, path: () => `/api/v1/spaces/${POD}/tasks` },
  list_claims: {
    args: { space: POD },
    path: () => `/api/v1/spaces/${POD}/tasks`,
    // The tool is the tasks route with only its claimed rows kept: the route has no such filter,
    // so parity is against the route's JSON filtered the same way.
    compare: (tool: any, rest: any) => {
      assert.deepEqual(tool, { ...rest, tasks: rest.tasks.filter((task: { claim_id: string | null }) => task.claim_id !== null) });
      assert.equal(tool.tasks.length, 1, "the fixture has one claimed task to filter");
    },
  },
  my_prs: {
    args: { state: "open" },
    path: () => "/api/v1/prlist?state=open",
    // The existing tool's contract is its own row shape ({url}, count). Parity is that its rows
    // are the route's open rows, in the same set, with the same fields.
    compare: (tool: any, rest: any) => {
      const projected = rest.prs
        .map((row: any) => ({
          number: row.number,
          title: row.title,
          state: row.state,
          url: row.pr_url,
          repo: row.repo,
          opened_at: row.opened_at,
          merged_at: row.merged_at,
        }))
        .sort((a: any, b: any) => a.number - b.number);
      assert.deepEqual([...tool.prs].sort((a: any, b: any) => a.number - b.number), projected);
      assert.equal(tool.count, tool.prs.length);
    },
  },
  my_alerts: {
    args: {},
    path: () => "/api/v1/alerts/history?limit=50",
    // Same rows as the alerts history route (newest first), in the existing tool's shape: the
    // route names an alert's words `text` and its time `at`, the tool keeps `message` and
    // `created_at`, and both carry the same id, type and seen state.
    compare: (tool: any, rest: any) => {
      const project = (rows: any[]) =>
        rows
          .map((row) => ({ id: row.id, type: row.type, message: row.message ?? row.text, created_at: row.created_at ?? row.at }))
          .sort((a, b) => a.id.localeCompare(b.id));
      assert.deepEqual(project(tool.alerts), project(rest.rows));
      // And only the caller's: alpha's own alert is there, delta's is not.
      assert.deepEqual(tool.alerts.map((alert: any) => alert.id), ["al-a-1"]);
    },
  },
  pod_activity: {
    args: { space: POD, kinds: "work" },
    path: () => `/api/v1/spaces/${POD}/activity/events?kinds=work`,
    // The route stamps its answer with the request's own clock; two calls a few milliseconds apart
    // differ there and nowhere else.
    compare: (tool: any, rest: any) => {
      assert.equal(typeof tool.now, "string");
      assert.deepEqual({ ...tool, now: undefined }, { ...rest, now: undefined });
    },
  },
  pod_metrics: { args: { space: POD, period: "30d" }, path: () => `/api/v1/spaces/${POD}/metrics?period=30d` },
  pod_leaderboard: { args: { space: POD, week: "2026-W49" }, path: () => `/api/v1/spaces/${POD}/leaderboard?week=2026-W49` },
  my_credits: { args: { space: POD }, path: () => `/api/v1/spaces/${POD}/credits` },
  my_credit_statement: {
    args: { space: POD, show: "counted", from: "all", page: 1, per_page: 2 },
    path: () => `/api/v1/spaces/${POD}/credits?show=counted&from=all&page=1&per_page=2`,
  },
  rotation_status: { args: { space: POD }, path: () => `/api/v1/spaces/${POD}/rotation` },
  pod_reviews: { args: { space: POD }, path: () => `/api/v1/spaces/${POD}/reviews` },
};

const READ_TOOLS = MCP_TOOLS.filter((tool) => tool.permission === "read");

test("MCP2-8: every read tool has a parity case, and the table names no tool that does not exist", () => {
  const names = new Set(READ_TOOLS.map((tool) => tool.name));
  const missing = READ_TOOLS.filter((tool) => PARITY[tool.name] === undefined).map((tool) => tool.name);
  assert.deepEqual(missing, [], `read tools with no parity test: ${missing.join(", ")}`);
  const extra = Object.keys(PARITY).filter((name) => !names.has(name));
  assert.deepEqual(extra, [], `parity cases for tools that are not read tools: ${extra.join(", ")}`);
});

for (const tool of READ_TOOLS) {
  const parity = PARITY[tool.name];
  test(`MCP2-8 parity: ${tool.name} answers exactly what its REST route answers`, async () => {
    assert.ok(parity !== undefined, `no parity case for read tool ${tool.name}`);
    const world = await buildWorld();
    // A leaderboard snapshot for the past-week case.
    world.handle.raw
      .prepare(
        "INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES (?, '2026-W49', ?, 9, ?, 1)",
      )
      .run(POD, A.id, world.at);
    const token = world.tokens.A.read.token;
    const call = await callTool(world.env, token, tool.name, parity.args);
    assert.equal(call.error, undefined, `tool ${tool.name} answered a JSON-RPC error: ${JSON.stringify(call.body)}`);
    assert.equal(call.result.isError, false, `tool ${tool.name} refused a valid call: ${JSON.stringify(call.body)}`);
    assert.ok(call.result.structuredContent !== undefined, "a successful tool result has no structuredContent");
    assert.deepEqual(JSON.parse(call.result.content[0].text), call.result.structuredContent, "the text item and structuredContent differ");

    const rest = await restWithToken(world.handle, token, "GET", parity.path(world));
    assert.equal(rest.status, 200, `REST ${parity.path(world)} answered ${rest.status}: ${JSON.stringify(rest.body)}`);
    if (parity.compare === undefined) {
      assert.deepEqual(call.result.structuredContent, rest.body);
    } else {
      parity.compare(call.result.structuredContent, rest.body);
    }
    world.handle.close();
  });
}

test("MCP2-8: parity holds for a pod owner and a plain member too, not only the fixture's first member", async () => {
  const world = await buildWorld();
  for (const person of [A, B]) {
    const token = world.tokens[person.login === "alpha" ? "A" : "B"].read.token;
    const call = await callTool(world.env, token, "my_credits", { space: POD });
    const rest = await restWithToken(world.handle, token, "GET", `/api/v1/spaces/${POD}/credits`);
    assert.equal(call.result.isError, false);
    assert.deepEqual(call.result.structuredContent, rest.body, `${person.login}'s credits differ between the tool and the route`);
  }
  // The pod's name travels in the route's own JSON, not invented by the tool.
  const mine = await callTool(world.env, world.tokens.A.read.token, "my_pods", {});
  assert.equal(mine.result.structuredContent.spaces[0].name, POD_NAME);
  world.handle.close();
});
