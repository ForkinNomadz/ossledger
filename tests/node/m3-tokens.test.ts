import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";

/**
 * A20: a `read` token on a write route is refused, a revoked token is refused everywhere,
 * and a token never satisfies a session-only route.
 *
 * The personal API token is what the desktop panel and a member's agent carry, so this file
 * is about the boundary between "a machine reading your data" and "a machine acting as you".
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  handle.raw
    .prepare("INSERT INTO repos (id, owner, name, primary_language) VALUES ('5001', 'acme', 'rocket', 'Rust')")
    .run();
  return handle;
}

async function createToken(
  handle: SqliteDb,
  permission: "read" | "write",
  name = `${permission} token`,
): Promise<{ id: string; token: string }> {
  const cookie = await sessionCookie(handle, A.id);
  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/settings/tokens", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://ossledger.test" },
      body: JSON.stringify({ name, permission }),
    }),
    m3Env(handle),
  );
  assert.equal(response.status, 201, await response.clone().text());
  const body = (await response.json()) as { id: string; token: string };
  return { id: body.id, token: body.token };
}

function bearer(token: string): RequestInit {
  return { headers: { authorization: `Bearer ${token}` } };
}

test("a token is shown once, stored hashed, and listed without its value", async () => {
  const handle = fresh();
  const created = await createToken(handle, "read", "Hermes panel");
  assert.match(created.token, /^ol_[A-Za-z0-9_-]{40,}$/, "the token does not have the documented shape");

  const stored = handle.raw.prepare("SELECT token_hash, name, permission FROM api_tokens WHERE id = ?").get(created.id) as {
    token_hash: string;
    name: string;
    permission: string;
  };
  assert.equal(stored.token_hash.includes(created.token), false, "the token is stored in clear");
  assert.match(stored.token_hash, /^[0-9a-f]{64}$/);
  assert.equal(stored.name, "Hermes panel");
  assert.equal(stored.permission, "read");

  const list = await worker.fetch(
    new Request("https://ossledger.test/api/v1/settings/tokens", {
      headers: { cookie: await sessionCookie(handle, A.id) },
    }),
    m3Env(handle),
  );
  const body = (await list.json()) as { tokens: { id: string }[] };
  assert.equal(body.tokens.length, 1);
  assert.equal(JSON.stringify(body).includes(created.token), false, "the list gave the token value back");
  handle.close();
});

test("a read token can read, and cannot write", async () => {
  const handle = fresh();
  const { token } = await createToken(handle, "read");

  const read = await worker.fetch(
    new Request("https://ossledger.test/api/v1/prlist", bearer(token)),
    m3Env(handle),
  );
  assert.equal(read.status, 200, "a read token could not read");

  const me = await worker.fetch(new Request("https://ossledger.test/api/v1/me", bearer(token)), m3Env(handle));
  assert.equal(me.status, 200);
  const meBody = (await me.json()) as { via: string; permission: string };
  assert.equal(meBody.via, "token");
  assert.equal(meBody.permission, "read");

  const write = await worker.fetch(
    new Request("https://ossledger.test/api/v1/contributions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ repo: "acme/rocket", number: 7, title: "x", url: "https://github.com/acme/rocket/pull/7" }),
    }),
    m3Env(handle),
  );
  assert.equal(write.status, 403, "a read token recorded a contribution");
  assert.deepEqual(await write.json(), { error: "insufficient_permission" });
  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.equal(Number(rows.n), 0, "the refused write left a row");
  handle.close();
});

test("a write token may record a contribution and run a sync; a read token may not", async () => {
  const handle = fresh();
  const { token } = await createToken(handle, "write");

  const write = await worker.fetch(
    new Request("https://ossledger.test/api/v1/contributions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ repo: "acme/rocket", number: 7, title: "x", url: "https://github.com/acme/rocket/pull/7" }),
    }),
    m3Env(handle),
  );
  assert.equal(write.status, 201, await write.clone().text());

  // A sync spends the member's budget, so it is a write route too.
  const readOnly = await createToken(handle, "read", "panel");
  const sync = await worker.fetch(
    new Request("https://ossledger.test/api/v1/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${readOnly.token}` },
    }),
    m3Env(handle),
  );
  assert.equal(sync.status, 403, "a read token started a sync");
  handle.close();
});

test("a token never satisfies a session-only route, however write it is", async () => {
  const handle = fresh();
  const { token } = await createToken(handle, "write");

  for (const [method, path, body] of [
    ["DELETE", "/api/v1/me", undefined],
    ["DELETE", "/api/v1/me/github", undefined],
    ["POST", "/api/v1/settings/tokens", JSON.stringify({ name: "another", permission: "write" })],
    ["POST", "/api/v1/logout", undefined],
  ] as [string, string, string | undefined][]) {
    const response = await worker.fetch(
      new Request(`https://ossledger.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
      }),
      m3Env(handle),
    );
    assert.equal(response.status, 403, `${method} ${path} answered ${response.status} for a write token`);
  }

  const users = handle.raw.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
  assert.equal(Number(users.n), 2, "a session-only route acted for a token");
  handle.close();
});

test("a revoked token stops working at the next request", async () => {
  const handle = fresh();
  const { id, token } = await createToken(handle, "read");

  const before = await worker.fetch(new Request("https://ossledger.test/api/v1/me", bearer(token)), m3Env(handle));
  assert.equal(before.status, 200);

  const revoke = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/settings/tokens?id=${id}`, {
      method: "DELETE",
      headers: { cookie: await sessionCookie(handle, A.id), origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
  assert.equal(revoke.status, 200);

  const after = await worker.fetch(new Request("https://ossledger.test/api/v1/me", bearer(token)), m3Env(handle));
  assert.equal(after.status, 401, "a revoked token still worked");
  assert.deepEqual(await after.json(), { error: "revoked_token" });
  handle.close();
});

test("one member cannot revoke another's token, and an unknown token is not a token", async () => {
  const handle = fresh();
  const { id, token } = await createToken(handle, "read");

  const attempt = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/settings/tokens?id=${id}`, {
      method: "DELETE",
      headers: { cookie: await sessionCookie(handle, B.id), origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
  assert.equal(attempt.status, 404, "another member could revoke the token");
  const stillValid = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", bearer(token)),
    m3Env(handle),
  );
  assert.equal(stillValid.status, 200, "the refused revoke still disabled the token");

  for (const value of ["ol_not-a-real-token", "nonsense", ""]) {
    const response = await worker.fetch(
      new Request("https://ossledger.test/api/v1/me", { headers: { authorization: `Bearer ${value}` } }),
      m3Env(handle),
    );
    assert.equal(response.status, 401, `"${value}" was accepted as a token`);
  }
  handle.close();
});

test("a bearer request is answered with a wildcard CORS header, and never with credentials", async () => {
  const handle = fresh();
  const { token } = await createToken(handle, "read");

  const response = await worker.fetch(new Request("https://ossledger.test/api/v1/me", bearer(token)), m3Env(handle));
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("access-control-allow-credentials"), null);

  // A session request gets no cross-origin access at all.
  const sessionResponse = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", { headers: { cookie: await sessionCookie(handle, A.id) } }),
    m3Env(handle),
  );
  assert.equal(sessionResponse.headers.get("access-control-allow-origin"), null);

  const preflight = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", {
      method: "OPTIONS",
      headers: { origin: "https://panel.example", "access-control-request-headers": "authorization" },
    }),
    m3Env(handle),
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/);
  handle.close();
});

test("the account surface answers for the signed-in member and nobody else", async () => {
  const handle = fresh();
  const cookie = await sessionCookie(handle, A.id);

  const me = await worker.fetch(new Request("https://ossledger.test/api/v1/me", { headers: { cookie } }), m3Env(handle));
  const body = (await me.json()) as { user: { login: string; github_id: string }; github: { connected: boolean } };
  assert.equal(body.user.login, A.login);
  assert.equal(body.user.github_id, A.githubId);
  assert.equal(body.github.connected, false, "a member with no token reported one");

  await storeToken(handle, m3Env(handle), A.id, "gho_a_token");
  const withToken = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", { headers: { cookie } }),
    m3Env(handle),
  );
  const tokenBody = (await withToken.json()) as { github: { connected: boolean; status: string } };
  assert.equal(tokenBody.github.connected, true);
  assert.equal(tokenBody.github.status, "valid");
  assert.equal(JSON.stringify(tokenBody).includes("gho_a_token"), false, "/me returned the token");
  handle.close();
});

test("B's session never sees A's tokens", async () => {
  const handle = fresh();
  await createToken(handle, "read", "A's panel");

  const list = await worker.fetch(
    new Request("https://ossledger.test/api/v1/settings/tokens", {
      headers: { cookie: await sessionCookie(handle, B.id) },
    }),
    m3Env(handle),
  );
  const body = (await list.json()) as { tokens: unknown[] };
  assert.deepEqual(body.tokens, [], "B saw A's tokens");
  handle.close();
});

test("disconnect deletes the token and keeps the data", async () => {
  const handle = fresh();
  const cookie = await sessionCookie(handle, A.id);
  await storeToken(handle, m3Env(handle), A.id, "gho_a_token");
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url) " +
        "VALUES ('pr-a', ?, '5001', 1, 'x', 'open', '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/1')",
    )
    .run(A.id);

  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me/github", {
      method: "DELETE",
      headers: { cookie, origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
  assert.equal(response.status, 200);
  const tokens = handle.raw.prepare("SELECT COUNT(*) AS n FROM tokens").get() as { n: number };
  const prs = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.equal(Number(tokens.n), 0, "disconnect left the token behind");
  assert.equal(Number(prs.n), 1, "disconnect deleted data");
  handle.close();
});

test("an unauthenticated caller gets no account surface at all", async () => {
  const handle = fresh();
  for (const [method, path] of [
    ["GET", "/api/v1/me"],
    ["DELETE", "/api/v1/me"],
    ["GET", "/api/v1/settings/tokens"],
    ["POST", "/api/v1/settings/tokens"],
    ["GET", "/api/v1/me/appearance"],
  ] as [string, string][]) {
    const response = await worker.fetch(
      new Request(`https://ossledger.test${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      }),
      m3Env(handle),
    );
    assert.equal(response.status, 401, `${method} ${path} answered ${response.status}`);
  }
  handle.close();
});
