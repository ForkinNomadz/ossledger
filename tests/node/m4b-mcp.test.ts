import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { MCP_TOOLS } from "../../src/mcp.ts";

/**
 * The MCP endpoint (D18): a token-only door for a member's agent, tools that each call the
 * same handler its REST route calls.
 *
 * A20 across the whole endpoint: a `read` token lists and is refused the two write tools; a
 * `write` token claims. And no session can drive it at all - the resolver refuses a cookie on a
 * token-only route, because a machine's door must not be openable by a browser.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('5001', 'acme', 'rocket', 0)").run();
  return handle;
}

/** A pod owned by A that B is in, with one repo and two open issues. */
async function setup(handle: SqliteDb): Promise<{ podId: string }> {
  const cookie = await sessionCookie(handle, A.id);
  const create = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://ossledger.test" },
      body: JSON.stringify({ name: "Pod" }),
    }),
    m3Env(handle),
  );
  const pod = (await create.json()) as { id: string; invite_code: string };

  const add = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/spaces/${pod.id}/repos`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://ossledger.test" },
      body: JSON.stringify({ repo: "acme/rocket" }),
    }),
    m3Env(handle),
  );
  assert.equal(add.status, 201, await add.clone().text());

  // B joins, so a claim by B is a member's claim.
  const bCookie = await sessionCookie(handle, B.id);
  await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/join", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bCookie, origin: "https://ossledger.test" },
      body: JSON.stringify({ code: pod.invite_code }),
    }),
    m3Env(handle),
  );

  for (const [number, title] of [
    [1, "Fix the parser"],
    [2, "Add a cache"],
  ] as [number, string][]) {
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('5001', ?, ?, '[]', ?, '2026-12-11T00:00:00Z')")
      .run(number, title, `https://github.com/acme/rocket/issues/${number}`);
  }

  return { podId: pod.id };
}

/** @param {SqliteDb} handle @param {string} userId @param {"read" | "write"} permission */
async function tokenFor(handle: SqliteDb, userId: string, permission: "read" | "write"): Promise<string> {
  const cookie = await sessionCookie(handle, userId);
  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/settings/tokens", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://ossledger.test" },
      body: JSON.stringify({ name: `${permission} token`, permission }),
    }),
    m3Env(handle),
  );
  const body = (await response.json()) as { token: string };
  return body.token;
}

/**
 * One JSON-RPC call over POST /mcp.
 * @param {SqliteDb} handle
 * @param {string | null} token
 * @param {{ method: string, params?: unknown, id?: number }} message
 */
async function rpc(
  handle: SqliteDb,
  token: string | null,
  message: { method: string; params?: unknown; id?: number },
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const response = await worker.fetch(
    new Request("https://ossledger.test/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: message.id ?? 1, method: message.method, params: message.params }),
    }),
    m3Env(handle),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

test("an MCP client lists the tools, and only a token gets in", async () => {
  const handle = fresh();
  const token = await tokenFor(handle, A.id, "read");

  const listed = await rpc(handle, token, { method: "tools/list" });
  assert.equal(listed.status, 200);
  const names = listed.body.result.tools.map((tool: { name: string }) => tool.name).sort();
  assert.deepEqual(names, MCP_TOOLS.map((tool) => tool.name).sort());
  // M4b shipped ten task tools. FEAT-MCP2 (D18a, 2026-12-15) extends the same endpoint to every
  // member action, so the list is the length of MCP_TOOLS itself; the ten are all still there.
  assert.equal(names.length, MCP_TOOLS.length);
  for (const tool of ["rotation_next", "rotation_accept", "rotation_skip", "rotation_not_now"] as const) {
    assert.ok(names.includes(tool), `${tool} is missing from the tool list`);
  }

  const init = await rpc(handle, token, { method: "initialize" });
  assert.equal(init.body.result.serverInfo.name, "ossledger");
  assert.equal(init.body.result.capabilities.tools !== undefined, true);

  // No credential at all.
  const anonymous = await rpc(handle, null, { method: "tools/list" });
  assert.equal(anonymous.status, 401, "an unauthenticated caller reached the MCP endpoint");

  // A session cookie is not a token: the endpoint is a machine's door.
  const sessionOnly = await worker.fetch(
    new Request("https://ossledger.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: await sessionCookie(handle, A.id),
        origin: "https://ossledger.test",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    m3Env(handle),
  );
  assert.equal(sessionOnly.status, 403, "a browser session drove the MCP endpoint");
  const body = (await sessionOnly.json()) as { error: string };
  assert.equal(body.error, "token_required");
  handle.close();
});

test("an agent lists tasks and claims one with a write token, and is refused with a read token", async () => {
  const handle = fresh();
  const { podId } = await setup(handle);
  const readToken = await tokenFor(handle, B.id, "read");
  const writeToken = await tokenFor(handle, B.id, "write");

  const tasks = await rpc(handle, readToken, {
    method: "tools/call",
    params: { name: "list_open_tasks", arguments: { space: podId } },
  });
  assert.equal(tasks.status, 200, JSON.stringify(tasks.body));
  assert.equal(tasks.body.result.isError, false);
  const listed = JSON.parse(tasks.body.result.content[0].text) as { tasks: { issue_number: number }[] };
  assert.deepEqual(listed.tasks.map((task) => task.issue_number), [1, 2]);

  // The read token cannot claim.
  const refused = await rpc(handle, readToken, {
    method: "tools/call",
    params: { name: "claim_task", arguments: { space: podId, repo: "acme/rocket", issue: 1 } },
  });
  assert.equal(refused.body.error.code, -32003, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /insufficient_permission/);
  const claimsAfterRefusal = handle.raw.prepare("SELECT COUNT(*) AS n FROM claims").get() as { n: number };
  assert.equal(Number(claimsAfterRefusal.n), 0, "a read token claimed a task");

  // The write token can, and the claim is real.
  const claimed = await rpc(handle, writeToken, {
    method: "tools/call",
    params: { name: "claim_task", arguments: { space: podId, repo: "acme/rocket", issue: 1 } },
  });
  assert.equal(claimed.body.result.isError, false, JSON.stringify(claimed.body));
  const claimBody = JSON.parse(claimed.body.result.content[0].text) as { state: string; claim_id: string };
  assert.equal(claimBody.state, "claimed");
  const row = handle.raw.prepare("SELECT user_id, state FROM claims WHERE id = ?").get(claimBody.claim_id) as {
    user_id: string;
    state: string;
  };
  assert.equal(row.user_id, B.id);
  assert.equal(row.state, "claimed");

  // A second claim on the same issue answers 409 inside the JSON-RPC result, which is how an
  // agent sees a refusal without the transport breaking.
  const again = await rpc(handle, writeToken, {
    method: "tools/call",
    params: { name: "claim_task", arguments: { space: podId, repo: "acme/rocket", issue: 1 } },
  });
  assert.equal(again.body.result.isError, true);
  assert.match(again.body.result.content[0].text, /already_claimed/);

  // list_claims shows only what is claimed; release frees it.
  const claims = await rpc(handle, readToken, {
    method: "tools/call",
    params: { name: "list_claims", arguments: { space: podId } },
  });
  const claimedList = JSON.parse(claims.body.result.content[0].text) as { tasks: { issue_number: number }[] };
  assert.deepEqual(claimedList.tasks.map((task) => task.issue_number), [1]);

  const released = await rpc(handle, writeToken, {
    method: "tools/call",
    params: { name: "release_task", arguments: { space: podId, claim: claimBody.claim_id } },
  });
  assert.equal(released.body.result.isError, false, JSON.stringify(released.body));
  const afterRelease = handle.raw.prepare("SELECT state FROM claims WHERE id = ?").get(claimBody.claim_id) as {
    state: string;
  };
  assert.equal(afterRelease.state, "dropped");
  handle.close();
});

test("my_prs and my_alerts answer for the caller only", async () => {
  const handle = fresh();
  const token = await tokenFor(handle, A.id, "read");

  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url) VALUES ('pr-a', ?, '5001', 5, 'Mine', 'open', 1, '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/5')",
    )
    .run(A.id);
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url) VALUES ('pr-b', ?, '5001', 6, 'Theirs', 'open', 1, '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/6')",
    )
    .run(B.id);
  handle.raw
    .prepare("INSERT INTO alerts (id, user_id, type, dedup_key, message, created_at, delivery_status) VALUES ('al-a', ?, 'stale', 'k', 'Yours', '2026-12-10T00:00:00Z', 'not_requested')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO alerts (id, user_id, type, dedup_key, message, created_at, delivery_status) VALUES ('al-b', ?, 'stale', 'k2', 'Not yours', '2026-12-10T00:00:00Z', 'not_requested')")
    .run(B.id);

  const prs = await rpc(handle, token, { method: "tools/call", params: { name: "my_prs", arguments: { state: "open" } } });
  const prsBody = JSON.parse(prs.body.result.content[0].text) as { prs: { title: string }[] };
  assert.deepEqual(prsBody.prs.map((pr) => pr.title), ["Mine"], "the tool answered with another member's pull requests");

  const alerts = await rpc(handle, token, { method: "tools/call", params: { name: "my_alerts", arguments: {} } });
  const alertsBody = JSON.parse(alerts.body.result.content[0].text) as { alerts: { message: string }[] };
  assert.deepEqual(alertsBody.alerts.map((alert) => alert.message), ["Yours"]);
  handle.close();
});

test("a revoked token is refused by the MCP endpoint like anywhere else", async () => {
  const handle = fresh();
  const token = await tokenFor(handle, A.id, "read");
  const before = await rpc(handle, token, { method: "tools/list" });
  assert.equal(before.status, 200);

  // Revoke it.
  const cookie = await sessionCookie(handle, A.id);
  const list = await worker.fetch(
    new Request("https://ossledger.test/api/v1/settings/tokens", { headers: { cookie } }),
    m3Env(handle),
  );
  const listed = (await list.json()) as { tokens: { id: string }[] };
  await worker.fetch(
    new Request(`https://ossledger.test/api/v1/settings/tokens?id=${listed.tokens[0]?.id ?? ""}`, {
      method: "DELETE",
      headers: { cookie, origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );

  const after = await rpc(handle, token, { method: "tools/list" });
  assert.equal(after.status, 401, "a revoked token still reached the MCP endpoint");
  assert.equal(after.body.error, "revoked_token");
  handle.close();
});

test("an unknown tool and an unknown method are refusals, not crashes", async () => {
  const handle = fresh();
  const token = await tokenFor(handle, A.id, "read");

  const tool = await rpc(handle, token, { method: "tools/call", params: { name: "delete_everything", arguments: {} } });
  assert.equal(tool.body.error.code, -32602);

  const method = await rpc(handle, token, { method: "resources/list" });
  assert.equal(method.body.error.code, -32601);

  // FEAT-MCP2 (D18a): schema violations are JSON-RPC invalid params (-32602), not tool results.
  const noSpace = await rpc(handle, token, { method: "tools/call", params: { name: "list_open_tasks", arguments: {} } });
  assert.equal(noSpace.body.error.code, -32602, "a tool missing a required argument was not invalid params");
  assert.match(noSpace.body.error.message, /space/);
  handle.close();
});
