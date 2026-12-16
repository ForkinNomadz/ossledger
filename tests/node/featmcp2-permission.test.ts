import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS } from "../../src/mcp.ts";
import { buildWorld, callTool, rpc, VALID_ARGS, NO_SPACE_TOOLS } from "./featmcp2-helpers.ts";

/**
 * FEAT-MCP2 (MCP2-10): the permission matrix, generated from MCP_TOOLS.
 *
 * Every tool x {no token, read token, write token, revoked token, another member's token}:
 *   - no token or a revoked token: HTTP 401, refused at the endpoint's door;
 *   - a read token: read tools reach their route, write tools are refused with -32003;
 *   - a write token: every tool reaches its route (a route-level refusal of the member's own
 *     action is still an allowed call, not a permission refusal);
 *   - another member's token (an outsider): reaches its route like any member's, and is refused
 *     by the route's scope exactly as a pod that does not exist is refused.
 */

test("MCP2-10: every tool is refused with no token and with a revoked token", async () => {
  const world = await buildWorld();
  const revoked = await world.tokenFor(world.people.A, "write");
  world.handle.raw.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(world.at, revoked.id);

  for (const tool of MCP_TOOLS) {
    const args = VALID_ARGS[tool.name] ?? {};
    const anonymous = await rpc(world.env, null, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.name, arguments: args } });
    assert.equal(anonymous.status, 401, `${tool.name} answered without a token (HTTP ${anonymous.status})`);
    assert.equal(anonymous.body.error, "auth_required", `${tool.name}: ${JSON.stringify(anonymous.body)}`);
    const dead = await rpc(world.env, revoked.token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.name, arguments: args } });
    assert.equal(dead.status, 401, `${tool.name} answered with a revoked token (HTTP ${dead.status})`);
    assert.equal(dead.body.error, "revoked_token", `${tool.name}: ${JSON.stringify(dead.body)}`);
  }
  world.handle.close();
});

test("MCP2-10: a read token reaches every read tool and is refused every write tool with -32003", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.read.token;
  for (const tool of MCP_TOOLS) {
    const args = VALID_ARGS[tool.name] ?? {};
    const call = await callTool(world.env, token, tool.name, args);
    if (tool.permission === "read") {
      assert.equal(call.error, undefined, `read tool ${tool.name} answered a JSON-RPC error to a read token: ${JSON.stringify(call.body)}`);
      assert.equal(call.result?.isError, false, `read tool ${tool.name} refused a valid call: ${JSON.stringify(call.body)}`);
    } else {
      assert.equal(call.error?.code, -32003, `write tool ${tool.name} was not -32003 for a read token: ${JSON.stringify(call.body)}`);
      assert.match(call.error?.message ?? "", /insufficient_permission/);
    }
  }
  world.handle.close();
});

test("MCP2-10: a write token reaches every tool", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.write.token;
  for (const tool of MCP_TOOLS) {
    const call = await callTool(world.env, token, tool.name, VALID_ARGS[tool.name] ?? {});
    assert.equal(call.error, undefined, `${tool.name} answered a protocol error to a write token: ${JSON.stringify(call.body)}`);
    assert.ok(call.result !== undefined && typeof call.result.isError === "boolean", `${tool.name}: no tool result`);
    // A route-level refusal (e.g. "not your turn", "not holding that request") is still an
    // allowed call: permission refusals are JSON-RPC errors, and there is none above.
  }
  world.handle.close();
});

test("MCP2-10: another member's token reaches its route and the route's own scope refuses it", async () => {
  const world = await buildWorld();
  const token = world.tokens.OUT.write.token; // oscar is in no pod
  for (const tool of MCP_TOOLS) {
    const args = VALID_ARGS[tool.name] ?? {};
    const call = await callTool(world.env, token, tool.name, args);
    assert.equal(call.error, undefined, `${tool.name} answered a protocol error to another member's token: ${JSON.stringify(call.body)}`);
    if (NO_SPACE_TOOLS.includes(tool.name)) {
      // Own rows only: the outsider's own empty answer, never the fixture's data.
      assert.equal(call.result.isError, false, `${tool.name}: ${JSON.stringify(call.body)}`);
      const json = call.result.structuredContent;
      assert.equal(json.spaces?.length ?? json.prs?.length ?? json.alerts?.length ?? 0, 0, `${tool.name} showed another member's rows`);
    } else {
      assert.equal(call.result.isError, true, `${tool.name} let an outsider into the pod`);
      const refusal = JSON.parse(call.result.content[0].text);
      assert.equal(refusal.error, "not_found", `${tool.name}: ${JSON.stringify(refusal)}`);
    }
  }
  world.handle.close();
});
