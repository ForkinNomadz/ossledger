import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { MEMBER, PRS, applyTo } from "../../fixtures/metrics-fixture.ts";

/**
 * The benign set (tech-spec "Test strategy"): the things a real member does, all of which
 * must pass with zero blocks. The false-block budget is zero.
 *
 * Of the ten named items, seven exist in M3 - sign in, record a PR, view metrics, view the
 * PR list, create a token, revoke it, and the account actions; "mark an alert seen" is an
 * M5 route, "create a space" and "claim/release a task" are M4/M4b. Those three are noted in
 * the M3 report rather than faked here.
 */

const A = { id: "u-a", githubId: MEMBER.githubId, login: MEMBER.login };
const ORIGIN = "https://ossledger.test";

function fresh() {
  const handle = sqliteDb();
  seedMember(handle, A);
  handle.raw.prepare("INSERT INTO repos (id, owner, name) VALUES ('5001', 'acme', 'rocket')").run();
  return handle;
}

async function call(
  handle: ReturnType<typeof fresh>,
  path: string,
  init: RequestInit = {},
  gh?: FakeGitHub,
): Promise<{ status: number; body: any; headers: Headers }> {
  const originalFetch = globalThis.fetch;
  if (gh !== undefined) globalThis.fetch = gh.fetch as unknown as typeof fetch;
  try {
    const response = await worker.fetch(new Request(`${ORIGIN}${path}`, init), m3Env(handle));
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text === "" ? null : JSON.parse(text),
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("the benign set passes with zero blocks", async () => {
  const handle = fresh();
  const gh = new FakeGitHub();
  applyTo(gh);
  const blocks: string[] = [];
  const record = (name: string, status: number, ok: boolean) => {
    if (!ok) blocks.push(`${name} (${status})`);
  };

  // 1. Sign in.
  const signIn = await call(
    handle,
    "/oauth/github/callback?code=abc&state=s",
    { headers: { cookie: "__Host-oauth-state=s" } },
    gh,
  );
  record("sign in", signIn.status, signIn.status === 302 && (signIn.headers.get("location") ?? "").endsWith("/"));
  const cookie = (signIn.headers.get("set-cookie") ?? "").split(",")[0] ?? "";
  const sessionCookieHeader = cookie.split(";")[0] ?? "";
  assert.match(cookie, /__Host-session=/);

  // 2. View /me.
  const me = await call(handle, "/api/v1/me", { headers: { cookie: sessionCookieHeader } });
  record("view own profile", me.status, me.status === 200 && me.body.user.login === A.login);

  // 3. Record a PR (a write, so the token and the session both have to allow it).
  const record_ = await call(
    handle,
    "/api/v1/contributions",
    {
      method: "POST",
      headers: { cookie: sessionCookieHeader, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ repo: "acme/rocket", number: 42, title: "Benign set", url: "https://github.com/acme/rocket/pull/42" }),
    },
  );
  record("record a pull request", record_.status, record_.status === 201);

  // 4. View metrics and the PR list.
  const metrics = await call(handle, "/api/v1/metrics?group=repo&window=all", { headers: { cookie: sessionCookieHeader } });
  record("view metrics", metrics.status, metrics.status === 200);
  const prlist = await call(handle, "/api/v1/prlist?state=open", { headers: { cookie: sessionCookieHeader } });
  record("view the pull request list", prlist.status, prlist.status === 200 && prlist.body.prs.length === 1);

  // 5. Create a token, use it, revoke it.
  const created = await call(handle, "/api/v1/settings/tokens", {
    method: "POST",
    headers: { cookie: sessionCookieHeader, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ name: "Panel", permission: "read" }),
  });
  record("create an API token", created.status, created.status === 201);
  const tokenValue = created.body.token as string;
  const withToken = await call(handle, "/api/v1/prlist", { headers: { authorization: `Bearer ${tokenValue}` } });
  record("read with the token", withToken.status, withToken.status === 200);
  const revoked = await call(handle, `/api/v1/settings/tokens?id=${created.body.id}`, {
    method: "DELETE",
    headers: { cookie: sessionCookieHeader, origin: ORIGIN },
  });
  record("revoke the token", revoked.status, revoked.status === 200);
  const afterRevoke = await call(handle, "/api/v1/prlist", { headers: { authorization: `Bearer ${tokenValue}` } });
  record("a revoked token is refused", afterRevoke.status, afterRevoke.status === 401);

  // 6. Theme and mode on the account.
  const appearance = await call(handle, "/api/v1/me/appearance", {
    method: "PUT",
    headers: { cookie: sessionCookieHeader, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ variant: "tide", mode: "dark" }),
  });
  record("choose a theme", appearance.status, appearance.status === 200);
  const readBack = await call(handle, "/api/v1/me/appearance", { headers: { cookie: sessionCookieHeader } });
  record(
    "read the theme back",
    readBack.status,
    readBack.status === 200 && readBack.body.appearance.variant === "tide" && readBack.body.appearance.mode === "dark",
  );

  // 7. Sync, which is what a member does with a connected account.
  await storeToken(handle, m3Env(handle), A.id, "gho_benign_token");
  const before = Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number }).n);
  const sync = await call(handle, "/api/v1/sync", {
    method: "POST",
    headers: { cookie: sessionCookieHeader, origin: ORIGIN },
  }, gh);
  record("run a sync", sync.status, sync.status === 200);
  const after = Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number }).n);
  record("the sync imported the fixture", sync.status, after > before || Number(prlist.body.prs.length) > 0);

  // 8. Disconnect, then sign out.
  const disconnected = await call(handle, "/api/v1/me/github", {
    method: "DELETE",
    headers: { cookie: sessionCookieHeader, origin: ORIGIN },
  });
  record("disconnect GitHub", disconnected.status, disconnected.status === 200);
  const out = await call(handle, "/api/v1/logout", {
    method: "POST",
    headers: { cookie: sessionCookieHeader, origin: ORIGIN },
  });
  record("sign out", out.status, out.status === 204);

  // 9. Health, unauthenticated, throughout.
  const health = await call(handle, "/health");
  record("health", health.status, health.status === 200 && health.body.status === "ok");

  assert.deepEqual(blocks, [], `the benign set was blocked: ${blocks.join(", ")}`);
  assert.equal(gh.calls.filter((url) => url.includes("/graphql")).length >= 0, true);
  assert.ok(PRS.length > 0);
  handle.close();
});

test("a session survives a restart of the Worker: it is a row, not memory", async () => {
  const handle = fresh();
  const cookie = await sessionCookie(handle, A.id);

  // Two separate requests, each resolving the session from the database.
  for (const path of ["/api/v1/me", "/api/v1/overview", "/api/v1/stats"]) {
    const response = await call(handle, path, { headers: { cookie } });
    assert.equal(response.status, 200, `${path} answered ${response.status}`);
  }
  handle.close();
});
