import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS } from "../../src/mcp.ts";
import { sealForMember } from "../../src/crypto.ts";
import { buildWorld, callTool, rpc, VALID_ARGS, POD, A, B, countRows } from "./featmcp2-helpers.ts";

/**
 * FEAT-MCP2 (MCP2-5, T3, T5): no secret in any answer, error or log row; and the write-call log.
 *
 * Every write tool call writes exactly one `mcp_calls` row with the outcome the route gave (`ok`
 * only when the route succeeded; `refused` or `error` otherwise), and a read call writes none.
 */

const WEBHOOK = ["https://discord.com/api/webhooks/", "100000000000000001/", "w".repeat(30)].join("");

/** Every token value the fixture made, for scanning. */
function everyToken(world: Awaited<ReturnType<typeof buildWorld>>): string[] {
  const out: string[] = [];
  for (const key of ["A", "B", "C", "D", "OUT"] as const) {
    out.push(world.tokens[key].read.token, world.tokens[key].write.token);
  }
  return out;
}

test("MCP2-5: no response, error or log row contains a token, a webhook, SQL or a stack", async () => {
  const world = await buildWorld();
  const sealed = await sealForMember(world.env, A.id, WEBHOOK);
  world.handle.raw
    .prepare("INSERT INTO alert_prefs (user_id, discord_opt_in, webhook_ciphertext, webhook_iv, key_id) VALUES (?, 1, ?, ?, ?)")
    .run(A.id, sealed.ciphertext, sealed.iv, sealed.key_id);

  const tokens = everyToken(world);
  const bodies: string[] = [];
  for (const tool of MCP_TOOLS) {
    const token = tool.permission === "write" ? world.tokens.A.write.token : world.tokens.A.read.token;
    const call = await callTool(world.env, token, tool.name, VALID_ARGS[tool.name] ?? {});
    bodies.push(call.body === undefined ? "" : JSON.stringify(call.body));
  }
  // A protocol error whose own message would carry a token if nothing scrubbed it.
  const echoed = await rpc(world.env, world.tokens.A.read.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: `delete_${world.tokens.A.read.token}`, arguments: {} },
  });
  bodies.push(JSON.stringify(echoed.body));
  // Malformed JSON that contains the token must not be echoed back either.
  const malformed = await rpc(world.env, world.tokens.A.read.token, null, `{"token":"${world.tokens.A.write.token}"`);
  bodies.push(JSON.stringify(malformed.body));

  const log = world.handle.raw.prepare("SELECT * FROM mcp_calls").all() as Record<string, unknown>[];
  bodies.push(JSON.stringify(log));
  const all = bodies.join("\n");
  for (const token of tokens) {
    assert.ok(!all.includes(token), "a response, error or log row contained a token");
  }
  assert.ok(!all.includes(WEBHOOK), "a response or log row contained the webhook address");
  assert.ok(!all.includes("discord.com/api/webhooks"), "a response or log row contained a webhook address");
  assert.ok(!/\bSELECT\b|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b/i.test(all), "an answer contained SQL");
  assert.ok(!/\n\s+at\s+[\w$.]+\s+\(/.test(all), "an answer contained a stack trace");
  world.handle.close();
});

test("MCP2-5: read tool calls are never logged; every write tool call writes exactly one row with its outcome", async () => {
  const world = await buildWorld();
  const tokenA = world.tokens.A.write.token;

  for (const tool of MCP_TOOLS.filter((entry) => entry.permission === "read")) {
    await callTool(world.env, world.tokens.A.read.token, tool.name, VALID_ARGS[tool.name] ?? {});
  }
  assert.equal(countRows(world.handle, "mcp_calls"), 0, "a read tool call was logged");

  for (const tool of MCP_TOOLS.filter((entry) => entry.permission === "write")) {
    const before = countRows(world.handle, "mcp_calls");
    const call = await callTool(world.env, tokenA, tool.name, VALID_ARGS[tool.name] ?? {});
    assert.equal(countRows(world.handle, "mcp_calls"), before + 1, `${tool.name} did not write exactly one log row`);
    const row = world.handle.raw.prepare("SELECT * FROM mcp_calls ORDER BY rowid DESC LIMIT 1").get() as Record<string, unknown>;
    assert.equal(row["tool"], tool.name);
    assert.equal(row["user_id"], A.id);
    assert.equal(row["token_id"], world.tokens.A.write.id);
    assert.equal(row["space_id"], POD);
    assert.equal(typeof row["at"], "string");
    assert.ok(["ok", "refused", "error"].includes(row["outcome"] as string));
    const refused = call.result?.isError === true;
    assert.equal(row["outcome"] === "ok", !refused, `${tool.name}: outcome ${row["outcome"]} disagrees with isError ${String(refused)}`);
  }
  world.handle.close();
});

test("MCP2-5: a failed action is logged refused or error, never ok - including a permission refusal and a schema violation", async () => {
  const world = await buildWorld();

  // A route refusal: beta cannot set the turn length (not the repository's owner or the pod's).
  const refused = await callTool(world.env, world.tokens.B.write.token, "rotation_set_turn_length", {
    space: POD,
    repo: "r-rocket",
    turn_days: 14,
  });
  assert.equal(refused.result.isError, true);
  let last = world.handle.raw.prepare("SELECT tool, outcome, space_id, user_id FROM mcp_calls ORDER BY rowid DESC LIMIT 1").get() as Record<string, unknown>;
  assert.equal(last["tool"], "rotation_set_turn_length");
  assert.equal(last["outcome"], "refused", "a refused route action was logged ok");
  assert.equal(last["space_id"], POD);
  assert.equal(last["user_id"], B.id);

  // A permission refusal: a read token calling a write tool.
  const before = countRows(world.handle, "mcp_calls");
  const denied = await callTool(world.env, world.tokens.A.read.token, "claim_task", { space: POD, repo: "acme/rocket", issue: 3 });
  assert.equal(denied.error?.code, -32003);
  assert.equal(countRows(world.handle, "mcp_calls"), before + 1, "a read-token write attempt was not logged");
  last = world.handle.raw.prepare("SELECT tool, outcome, space_id FROM mcp_calls ORDER BY rowid DESC LIMIT 1").get() as Record<string, unknown>;
  assert.equal(last["tool"], "claim_task");
  assert.equal(last["outcome"], "refused");

  // A schema violation on a write tool.
  const invalid = await callTool(world.env, world.tokens.A.write.token, "my_pods", { bogus: 1 });
  assert.equal(invalid.error?.code, -32602);
  const readCount = countRows(world.handle, "mcp_calls", "tool = ?", "my_pods");
  assert.equal(readCount, 0, "a read tool's schema violation was logged");

  const badWrite = await callTool(world.env, world.tokens.A.write.token, "claim_task", { space: POD, repo: "acme/rocket", issue: "three" });
  assert.equal(badWrite.error?.code, -32602);
  last = world.handle.raw.prepare("SELECT tool, outcome FROM mcp_calls ORDER BY rowid DESC LIMIT 1").get() as Record<string, unknown>;
  assert.equal(last["tool"], "claim_task");
  assert.equal(last["outcome"], "refused", "a schema-violating write was logged ok");

  // Never an ok for a failed call: every row written above is a refusal.
  const rows = world.handle.raw.prepare("SELECT tool, outcome FROM mcp_calls").all() as { tool: string; outcome: string }[];
  assert.ok(rows.length >= 3);
  assert.deepEqual(rows.filter((row) => row.outcome === "ok"), [], "a failed action was logged ok");
  world.handle.close();
});

test("MCP2-5: a successful write logs ok, and a handler that throws logs error (never ok)", async () => {
  const world = await buildWorld();
  const ok = await callTool(world.env, world.tokens.A.write.token, "claim_task", { space: POD, repo: "acme/rocket", issue: 3 });
  assert.equal(ok.result.isError, false);
  const row = world.handle.raw.prepare("SELECT outcome, tool, space_id FROM mcp_calls ORDER BY rowid DESC LIMIT 1").get() as Record<string, unknown>;
  assert.equal(row["outcome"], "ok");
  assert.equal(row["tool"], "claim_task");
  assert.equal(row["space_id"], POD);

  // A handler that throws (the database fails on any statement touching `claims`) answers a
  // JSON-RPC internal error and logs `error`, never `ok`; the message names neither the SQL nor
  // the underlying error text.
  const broken = await buildWorld();
  const inner = broken.env.DB;
  const failing = {
    ...broken.env,
    DB: {
      prepare(sql: string) {
        if (/claims/i.test(sql)) throw new Error("db exploded at SELECT claims");
        return inner.prepare(sql);
      },
      batch: (statements: Parameters<typeof inner.batch>[0]) => inner.batch(statements),
    },
  };
  const crashed = await callTool(failing, broken.tokens.A.write.token, "claim_task", { space: POD, repo: "acme/rocket", issue: 3 });
  assert.equal(crashed.error?.code, -32603, JSON.stringify(crashed.body));
  const crashedRow = broken.handle.raw.prepare("SELECT outcome, tool FROM mcp_calls ORDER BY rowid DESC LIMIT 1").get() as Record<string, unknown>;
  assert.equal(crashedRow["outcome"], "error");
  assert.equal(crashedRow["tool"], "claim_task");
  assert.ok(!JSON.stringify(crashed.body).includes("claims"), "the internal error named the SQL table");
  assert.ok(!JSON.stringify(crashed.body).includes("exploded"), "the internal error carried the underlying message");
  broken.handle.close();
  world.handle.close();
});
