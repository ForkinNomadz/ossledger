import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { buildWorld, callTool, restAs, POD, B, countRows } from "./featmcp2-helpers.ts";
import { runNightly } from "../../src/nightly.ts";

/**
 * FEAT-MCP2 (MCP2-13, MCP2-5): the call log's lifecycle and the schema's safety.
 *
 *   - revoking a token refuses it at once and keeps its log; the nightly drops the log after 30
 *     days, in the existing batch (one statement, no extra query);
 *   - deleting the account drops the member's call log at once (the schema-derived plan);
 *   - schema.sql is additive only and applying it twice to a populated database loses nothing.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url).toString());
const SCHEMA = readFileSync(join(ROOT, "schema.sql"), "utf8");
const MARKER = "-- ---------------------------------------------------------------------------\n-- FEAT-MCP2: the agent endpoint, extended (D18a)";

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

test("MCP2-5: a revoked token is refused at once, writes no new log row, and its log survives until 30 days after revocation", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.write;

  // One successful write call, so the token has a log row.
  const ok = await callTool(world.env, token.token, "claim_task", { space: POD, repo: "acme/rocket", issue: 3 });
  assert.equal(ok.result.isError, false);
  assert.equal(countRows(world.handle, "mcp_calls", "token_id = ?", token.id), 1);

  // Revoke it.
  world.handle.raw.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), token.id);
  const before = countRows(world.handle, "mcp_calls");
  const refused = await callTool(world.env, token.token, "claim_task", { space: POD, repo: "acme/rocket", issue: 1 });
  assert.equal(refused.body.error, "revoked_token");
  assert.equal(countRows(world.handle, "mcp_calls"), before, "a revoked token's call was logged");

  // 29 days after revocation the nightly keeps the log: the call is not dropped.
  world.handle.raw.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(daysFromNow(-29), token.id);
  await runNightly(world.env, new Date().toISOString());
  assert.equal(countRows(world.handle, "mcp_calls", "token_id = ?", token.id), 1, "a log row was dropped before 30 days");

  // 31 days after revocation the next nightly drops it.
  world.handle.raw.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(daysFromNow(-31), token.id);
  await runNightly(world.env, new Date().toISOString());
  assert.equal(countRows(world.handle, "mcp_calls", "token_id = ?", token.id), 0, "a revoked token's log survived 30 days");
  world.handle.close();
});

test("MCP2-5: an active token's log is never dropped by the nightly", async () => {
  const world = await buildWorld();
  const token = world.tokens.A.write;
  const ok = await callTool(world.env, token.token, "claim_task", { space: POD, repo: "acme/rocket", issue: 3 });
  assert.equal(ok.result.isError, false);
  const before = countRows(world.handle, "mcp_calls", "token_id = ?", token.id);
  await runNightly(world.env, daysFromNow(400));
  assert.equal(countRows(world.handle, "mcp_calls", "token_id = ?", token.id), before, "an active token's log was dropped");
  world.handle.close();
});

test("MCP2-5: deleting the account drops its call log at once", async () => {
  const world = await buildWorld();
  // Beta makes one successful write call, so beta has a log row.
  const ok = await callTool(world.env, world.tokens.B.write.token, "claim_task", { space: POD, repo: "acme/rocket", issue: 3 });
  assert.equal(ok.result.isError, false);
  assert.ok(countRows(world.handle, "mcp_calls", "user_id = ?", B.id) >= 1);

  const deleted = await restAs(world.handle, B, "DELETE", "/api/v1/me");
  assert.ok(deleted.status === 200 || deleted.status === 204, JSON.stringify(deleted.body));
  assert.equal(countRows(world.handle, "mcp_calls", "user_id = ?", B.id), 0, "the deleted account's call log survived");
  assert.equal(countRows(world.handle, "api_tokens", "user_id = ?", B.id), 0);
  world.handle.close();
});

test("MCP2-13: schema.sql is additive only and the FEAT-MCP2 block is the last one", () => {
  const cut = SCHEMA.indexOf(MARKER);
  assert.ok(cut > 0, "the FEAT-MCP2 block is not in schema.sql");
  assert.ok(SCHEMA.slice(cut).includes("mcp_calls"), "the marker does not start the mcp_calls block");
  assert.doesNotMatch(SCHEMA, /ALTER\s+TABLE/i, "schema.sql alters a table");
  assert.doesNotMatch(SCHEMA, /DROP\s+TABLE/i, "schema.sql drops a table");
  assert.doesNotMatch(SCHEMA, /CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i, "a CREATE without IF NOT EXISTS");
  assert.doesNotMatch(SCHEMA, /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/i, "an index CREATE without IF NOT EXISTS");
});

test("MCP2-13: applying schema.sql twice to a populated database loses nothing and keeps the log rows", () => {
  const cut = SCHEMA.indexOf(MARKER);
  const before = SCHEMA.slice(0, cut);
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(before);
  const at = "2026-12-01T00:00:00.000Z";
  db.exec(`
    INSERT INTO users (id, github_id, login, created_at) VALUES ('u1', 1001, 'alice', '${at}');
    INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at) VALUES ('tok1', 'u1', 'hash1', 'agent', 'write', '${at}');
    INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp1', 'Rocket Pod', 'u1', 'ROCKET', '${at}');
  `);
  const counts = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const table of ["users", "api_tokens", "spaces"]) {
      out[table] = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    }
    return out;
  };
  const seeded = counts();

  assert.doesNotThrow(() => db.exec(SCHEMA), "the new schema did not apply to a database with rows");
  assert.doesNotThrow(() => db.exec(SCHEMA), "the new schema did not apply twice");
  assert.deepEqual(counts(), seeded, "applying the schema lost or duplicated a row");

  // The new table is there, constrained, and its rows survive another apply.
  db.exec(`INSERT INTO mcp_calls (id, token_id, user_id, tool, space_id, outcome, at) VALUES ('call-1', 'tok1', 'u1', 'claim_task', 'sp1', 'ok', '${at}')`);
  assert.doesNotThrow(() => db.exec(SCHEMA), "a database holding a call row could not re-apply the schema");
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM mcp_calls").get() as { n: number }).n), 1);
  assert.throws(
    () => db.exec(`INSERT INTO mcp_calls (id, token_id, user_id, tool, space_id, outcome, at) VALUES ('call-2', 'tok1', 'u1', 'claim_task', 'sp1', 'maybe', '${at}')`),
    /CHECK|constraint/i,
    "an outcome outside ok/refused/error was accepted",
  );
  // Deleting the token removes its log rows through the foreign key.
  db.exec("DELETE FROM api_tokens WHERE id = 'tok1'");
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM mcp_calls").get() as { n: number }).n), 0, "deleting a token left its call log behind");
  db.close();
});

test("MCP2-5: the token card's read carries the last 20 write calls, newest first, and never a token value", async () => {
  const world = await buildWorld();
  for (let index = 0; index < 22; index += 1) {
    world.handle.raw
      .prepare("INSERT INTO mcp_calls (id, token_id, user_id, tool, space_id, outcome, at) VALUES (?, ?, ?, 'claim_task', ?, 'ok', ?)")
      .run(`call-${index}`, world.tokens.A.write.id, world.people.A.id, POD, new Date(Date.now() - index * 60_000).toISOString());
  }
  const listed = await restAs(world.handle, world.people.A, "GET", "/api/v1/settings/tokens");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.recent_calls.length, 20, "the token card does not stop at the last 20 calls");
  assert.equal(listed.body.recent_calls[0].tool, "claim_task");
  assert.equal(listed.body.recent_calls[0].space_name, "Rocket Pod");
  assert.equal(listed.body.recent_calls[0].outcome, "ok");
  const times = listed.body.recent_calls.map((call: { at: string }) => call.at);
  assert.deepEqual(times, [...times].sort().reverse(), "the calls are not newest first");
  const text = JSON.stringify(listed.body);
  assert.ok(!text.includes(world.tokens.A.write.token) && !text.includes(world.tokens.A.read.token));
  world.handle.close();
});
