import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS, MCP_LATEST_VERSION, MCP_MAX_BODY_BYTES } from "../../src/mcp.ts";
import { buildWorld, callTool, rpc, POD } from "./featmcp2-helpers.ts";

/**
 * FEAT-MCP2 (MCP2-3, MCP2-4): the JSON-RPC protocol and lifecycle.
 *
 * Transport: one JSON-RPC message per HTTP POST, stateless (no SSE, no session). A protocol
 * problem is a JSON-RPC error with the standard code; a member's refusal is a tool result with
 * isError: true and the route's reason.
 */

test("MCP2-4: initialize negotiates the protocol version", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.read.token;
  const latest = await rpc(world.env, token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(latest.body.result.protocolVersion, "2025-06-18");
  assert.equal(latest.body.result.serverInfo.name, "ossledger");
  assert.deepEqual(latest.body.result.capabilities, { tools: {} });

  for (const older of ["2025-03-26", "2024-11-05"]) {
    const answered = await rpc(world.env, token, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: older } });
    assert.equal(answered.body.result.protocolVersion, older, `an older supported version (${older}) was not echoed`);
  }

  // An unsupported version is answered with the server's own latest, as the lifecycle requires.
  const unknown = await rpc(world.env, token, { jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(unknown.body.result.protocolVersion, MCP_LATEST_VERSION);
  const none = await rpc(world.env, token, { jsonrpc: "2.0", id: 4, method: "initialize", params: {} });
  assert.equal(none.body.result.protocolVersion, MCP_LATEST_VERSION);
  world.handle.close();
});

test("MCP2-4: notifications get HTTP 202 with no body, and ping answers {}", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.read.token;
  const initialized = await rpc(world.env, token, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(initialized.status, 202);
  assert.equal(initialized.text, "", "a notification was answered with a body");
  const other = await rpc(world.env, token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  assert.equal(other.status, 202);
  assert.equal(other.text, "");
  // A request with an id but a notification method is still a notification: no body.
  const odd = await rpc(world.env, token, { jsonrpc: "2.0", id: 9, method: "notifications/initialized" });
  assert.equal(odd.status, 202);
  assert.equal(odd.text, "");

  const ping = await rpc(world.env, token, { jsonrpc: "2.0", id: 5, method: "ping" });
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.body, { jsonrpc: "2.0", id: 5, result: {} });
  world.handle.close();
});

test("MCP2-4: tools/list is stable, complete, and carries each tool's schemas", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.read.token;
  const first = await rpc(world.env, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const second = await rpc(world.env, token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(first.body.result.tools, second.body.result.tools, "tools/list changed between two calls");
  assert.deepEqual(
    first.body.result.tools.map((tool: { name: string }) => tool.name),
    MCP_TOOLS.map((tool) => tool.name),
    "tools/list order or set differs from MCP_TOOLS",
  );
  for (const [index, tool] of first.body.result.tools.entries()) {
    const source = MCP_TOOLS[index]!;
    assert.deepEqual(tool.inputSchema, source.inputSchema, `${tool.name}: inputSchema differs from MCP_TOOLS`);
    assert.deepEqual(tool.outputSchema, source.outputSchema, `${tool.name}: outputSchema differs from MCP_TOOLS`);
    assert.equal(tool.description, source.description);
  }
  world.handle.close();
});

test("MCP2-3: protocol problems are JSON-RPC errors with the standard codes", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.read.token;

  const parse = await rpc(world.env, token, null, "{not json");
  assert.equal(parse.body.error?.code, -32700, JSON.stringify(parse.body));

  const missingVersion = await rpc(world.env, token, { id: 1, method: "ping" });
  assert.equal(missingVersion.body.error?.code, -32600);
  const wrongVersion = await rpc(world.env, token, { jsonrpc: "1.0", id: 1, method: "ping" });
  assert.equal(wrongVersion.body.error?.code, -32600);
  const noMethod = await rpc(world.env, token, { jsonrpc: "2.0", id: 1 });
  assert.equal(noMethod.body.error?.code, -32600);
  const batch = await rpc(world.env, token, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
  assert.equal(batch.body.error?.code, -32600, "a batch body was accepted");

  const unknownMethod = await rpc(world.env, token, { jsonrpc: "2.0", id: 7, method: "resources/list" });
  assert.equal(unknownMethod.body.error?.code, -32601);
  assert.equal(unknownMethod.body.id, 7);

  const unknownTool = await rpc(world.env, token, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "delete_everything", arguments: {} } });
  assert.equal(unknownTool.body.error?.code, -32602);
  const badParams = await rpc(world.env, token, { jsonrpc: "2.0", id: 9, method: "tools/call", params: "nope" });
  assert.equal(badParams.body.error?.code, -32602);
  const badArgs = await rpc(world.env, token, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "my_pods", arguments: [] } });
  assert.equal(badArgs.body.error?.code, -32602);
  world.handle.close();
});

test("MCP2-4: a request body over the size cap is refused before parsing", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.write.token;
  const huge = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "pod_review_ask", arguments: { space: POD, pr: "pr-a-open", note: "x".repeat(MCP_MAX_BODY_BYTES + 10) } },
  });
  assert.ok(huge.length > MCP_MAX_BODY_BYTES);
  const response = await rpc(world.env, token, null, huge);
  assert.equal(response.status, 413, `an oversized body answered HTTP ${response.status}`);
  assert.equal(response.body.error?.code, -32600);
  assert.match(response.body.error?.message ?? "", /too large/);
  world.handle.close();
});

test("MCP2-4: a body sent without a length is refused once it passes the cap, without reading the rest", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.write.token;
  const CHUNK = 16 * 1024;
  const TOTAL = 4 * 1024 * 1024;
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= TOTAL) {
        controller.close();
        return;
      }
      pulled += CHUNK;
      controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
    },
  });
  const { default: worker } = await import("../../src/index.ts");
  const response = await worker.fetch(
    new Request("https://ossledger.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
      body,
      // @ts-expect-error Node's fetch needs this for a streamed request body; the DOM type lacks it.
      duplex: "half",
    }),
    world.env,
  );
  const parsed = JSON.parse(await response.text());
  assert.equal(response.status, 413, `a streamed oversized body answered HTTP ${response.status}`);
  assert.equal(parsed.error?.code, -32600);
  assert.ok(
    pulled <= MCP_MAX_BODY_BYTES + 2 * CHUNK,
    `the server read ${pulled} bytes of a ${TOTAL}-byte body; it must stop just past the ${MCP_MAX_BODY_BYTES}-byte cap`,
  );
  world.handle.close();
});

test("MCP2-3: a member's refusal is a tool result with isError true, not a JSON-RPC error", async () => {
  const world = await buildWorld();
  // beta already has the only open turn; offering it again is the route's 409 refusal.
  const refused = await callTool(world.env, world.tokens.B.write.token, "rotation_next", { space: POD });
  assert.equal(refused.error, undefined, "a refusal was returned as a JSON-RPC error");
  assert.equal(refused.result.isError, true);
  const reason = JSON.parse(refused.result.content[0].text);
  assert.equal(typeof reason.error, "string");
  assert.equal(typeof reason.detail, "string");
  assert.equal(refused.result.structuredContent, undefined, "a refusal carried structuredContent");

  // The second claim on the same issue is the route's 409 already_claimed inside the result.
  const claimed = await callTool(world.env, world.tokens.A.write.token, "claim_task", { space: POD, repo: "acme/rocket", issue: 2 });
  assert.equal(claimed.error, undefined);
  assert.equal(claimed.result.isError, true);
  assert.equal(JSON.parse(claimed.result.content[0].text).error, "already_claimed");
  world.handle.close();
});
