import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { readCookie } from "../../src/session.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";

/**
 * A3 (state check and the empty scope) and the session rules.
 *
 * The sign-in flow is the only place a credential enters the system, so these tests look at
 * the URL that leaves, the header that comes back, and what is (and is not) written down.
 */

const MEMBER = { id: "u-a", githubId: "1001", login: "alpha" };

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, MEMBER);
  return handle;
}

/** Run one request with the fake GitHub standing in for both github.com and api.github.com. */
async function call(
  handle: SqliteDb,
  gh: FakeGitHub,
  path: string,
  init: RequestInit = {},
  overrides: Parameters<typeof m3Env>[1] = {},
): Promise<Response> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch as unknown as typeof fetch;
  try {
    return await worker.fetch(new Request(`https://ossledger.test${path}`, init), m3Env(handle, overrides));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("the authorise URL asks for no permissions, and carries a state this browser issued", async () => {
  const handle = fresh();
  const gh = new FakeGitHub();
  const response = await call(handle, gh, "/oauth/github/start");

  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location") ?? "");
  assert.equal(location.host, "fake.local");
  assert.equal(location.pathname, "/login/oauth/authorize");

  // A3: the scope parameter is present and empty. Not absent - present and empty, so a
  // reader can see that no permission is requested.
  assert.equal(location.searchParams.get("scope"), "");
  assert.match(location.search ?? "", /[?&]scope=(&|$)/, `the scope is not an empty parameter: ${location.search}`);

  const state = location.searchParams.get("state") ?? "";
  assert.ok(state.length >= 32, "the state is too short to be unguessable");

  const setCookie = response.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /__Host-oauth-state=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=600/);
  assert.ok(setCookie.includes(state), "the cookie does not carry the state that was sent");

  assert.equal(location.searchParams.get("redirect_uri"), "https://ossledger.test/oauth/github/callback");
  assert.equal(gh.calls.length, 0, "the start route called GitHub");
  handle.close();
});

test("a callback whose state does not match is refused, and nothing is written", async () => {
  const handle = fresh();
  const gh = new FakeGitHub();

  const attempts: Record<string, string>[] = [{}, { cookie: "__Host-oauth-state=a-different-value" }];
  for (const headers of attempts) {
    const response = await call(handle, gh, "/oauth/github/callback?code=abc&state=not-the-one", { headers });
    assert.equal(response.status, 302);
    assert.match(response.headers.get("location") ?? "", /\?signin_error=state_mismatch/);
    assert.match(response.headers.get("set-cookie") ?? "", /Max-Age=0/, "the state cookie was not cleared");
  }

  assert.equal(gh.calls.length, 0, "a refused callback still talked to GitHub");
  const tokens = handle.raw.prepare("SELECT COUNT(*) AS n FROM tokens").get() as { n: number };
  const sessions = handle.raw.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
  assert.equal(Number(tokens.n), 0, "a refused callback stored a token");
  assert.equal(Number(sessions.n), 0, "a refused callback opened a session");
  handle.close();
});

test("a token that comes back with any scope is discarded, never stored, and never used", async () => {
  const handle = fresh();
  const gh = new FakeGitHub();
  gh.oauthScopes = "repo, read:user";

  const response = await call(handle, gh, "/oauth/github/callback?code=abc&state=s", {
    headers: { cookie: "__Host-oauth-state=s" },
  });

  assert.equal(response.status, 302);
  assert.match(response.headers.get("location") ?? "", /\?signin_error=scopes_present/);
  const tokens = handle.raw.prepare("SELECT COUNT(*) AS n FROM tokens").get() as { n: number };
  assert.equal(Number(tokens.n), 0, "a token that carries a scope was stored");

  // The profile is never even read with it, and no member row is created for it.
  assert.equal(gh.calls.some((url) => url.includes("/user")), false, "the scoped token was used");
  const users = handle.raw.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
  assert.equal(Number(users.n), 1, "a refused sign-in created a member");
  handle.close();
});

test("a clean sign-in opens a session, seals the token, and lands on the dashboard", async () => {
  const handle = fresh();
  const gh = new FakeGitHub();
  gh.oauthScopes = "";
  gh.oauthUser = { id: 1001, login: MEMBER.login };

  const response = await call(handle, gh, "/oauth/github/callback?code=abc&state=s", {
    headers: { cookie: "__Host-oauth-state=s" },
  });

  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get("location") ?? "").pathname, "/");

  const setCookie = response.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /__Host-session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=2592000/, "the session is not 30 days");

  const cookie = setCookie.split(",")[0] ?? "";
  const sessionValue = /__Host-session=([^;]+)/.exec(cookie)?.[1] ?? "";
  assert.ok(sessionValue.length >= 32);

  // The database holds a hash of the session id, not the id.
  const sessionRow = handle.raw.prepare("SELECT id_hash FROM sessions").get() as { id_hash: string };
  assert.notEqual(sessionRow.id_hash, sessionValue, "the session id was stored in clear");
  assert.match(sessionRow.id_hash, /^[0-9a-f]{64}$/);

  // The token row is sealed: the plaintext is nowhere in the row.
  const tokenRow = handle.raw
    .prepare("SELECT ciphertext, iv, key_id, status FROM tokens")
    .get() as { ciphertext: string; iv: string; key_id: string; status: string };
  assert.equal(tokenRow.status, "valid");
  assert.equal(tokenRow.key_id, "1");
  assert.notEqual(tokenRow.ciphertext, gh.oauthToken);
  assert.notEqual(tokenRow.ciphertext, Buffer.from(gh.oauthToken).toString("base64"));
  assert.equal(JSON.stringify(tokenRow).includes(gh.oauthToken), false, "the token is in the row in clear");

  // The session works: /me answers with the member.
  const me = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", { headers: { cookie: `__Host-session=${sessionValue}` } }),
    m3Env(handle),
  );
  const body = (await me.json()) as { user: { login: string }; github: { connected: boolean } };
  assert.equal(me.status, 200);
  assert.equal(body.user.login, MEMBER.login);
  assert.equal(body.github.connected, true);
  handle.close();
});

test("a deployed instance talks to GitHub and nowhere else, whatever the host variables say", async () => {
  // Finding (c): both hosts carry credentials - the client secret on the exchange, the member's
  // token on the profile read - so an environment that is not development must ignore them.
  const handle = fresh();
  const gh = new FakeGitHub();

  const requests: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return gh.fetch(input as Request);
  }) as typeof fetch;

  try {
    // The authorise URL: production must send the browser to github.com even when the var says
    // "somewhere else".
    const start = await worker.fetch(
      new Request("https://ossledger.test/oauth/github/start"),
      m3Env(handle, { ENVIRONMENT: "production", GITHUB_OAUTH_BASE: "https://attacker.example" }),
    );
    assert.equal(start.status, 302);
    assert.match(
      start.headers.get("location") ?? "",
      /^https:\/\/github\.com\/login\/oauth\/authorize\?/,
      `the browser was sent to ${(start.headers.get("location") ?? "").split("/")[2]}`,
    );

    // The exchange and the profile read: production must not call the other host at all. The
    // stand-in server answers on any host, so what is checked here is where the requests went,
    // not what came back.
    const before = requests.length;
    const callback = await worker.fetch(
      new Request("https://ossledger.test/oauth/github/callback?code=abc&state=s", {
        headers: { cookie: "__Host-oauth-state=s" },
      }),
      m3Env(handle, {
        ENVIRONMENT: "production",
        GITHUB_OAUTH_BASE: "https://attacker.example",
        GITHUB_API_BASE: "https://attacker.example",
      }),
    );
    assert.equal(callback.status, 302);
    const outbound = requests.slice(before).map((url) => new URL(url).host);
    assert.deepEqual(
      outbound.filter((host) => host === "attacker.example"),
      [],
      "a deployed instance sent a credential to the host named in a variable",
    );
    // Every outbound call in the sign-in flow went to GitHub itself.
    for (const host of outbound) {
      assert.ok(
        host === "github.com" || host === "api.github.com",
        `a deployed instance called ${host} during sign-in`,
      );
    }
    assert.ok(outbound.length > 0, "the callback made no outbound call at all, so nothing was proven");

    // Development is the one place the variables are honoured, which is what the fake server
    // in every other test relies on.
    const dev = await worker.fetch(
      new Request("https://ossledger.test/oauth/github/start"),
      m3Env(handle, { GITHUB_OAUTH_BASE: "http://fake.local" }),
    );
    assert.match(dev.headers.get("location") ?? "", /^http:\/\/fake\.local\//);
  } finally {
    globalThis.fetch = originalFetch;
  }
  handle.close();
});

test("sign-out deletes the session row, so the cookie is worthless afterwards", async () => {
  const handle = fresh();
  const cookie = await sessionCookie(handle, MEMBER.id);

  const out = await worker.fetch(
    new Request("https://ossledger.test/api/v1/logout", {
      method: "POST",
      headers: { cookie, origin: "https://ossledger.test" },
    }),
    m3Env(handle),
  );
  assert.equal(out.status, 204);
  assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);

  const after = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", { headers: { cookie } }),
    m3Env(handle),
  );
  assert.equal(after.status, 401, "the session still worked after sign-out");
  const sessions = handle.raw.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
  assert.equal(Number(sessions.n), 0);
  handle.close();
});

test("a state-changing request on a session must carry this instance's Origin", async () => {
  const handle = fresh();
  const cookie = await sessionCookie(handle, MEMBER.id);

  const attempt = async (headers: Record<string, string>) =>
    (
      await worker.fetch(
        new Request("https://ossledger.test/api/v1/me/appearance", {
          method: "PUT",
          headers: { "content-type": "application/json", cookie, ...headers },
          body: JSON.stringify({ variant: "ember", mode: "dark" }),
        }),
        m3Env(handle),
      )
    ).status;

  assert.equal(await attempt({}), 403, "a session write with no Origin was allowed");
  assert.equal(await attempt({ origin: "https://evil.example" }), 403, "a foreign Origin was allowed");
  assert.equal(await attempt({ origin: "https://ossledger.test" }), 200);

  const row = handle.raw.prepare("SELECT variant, mode FROM member_settings").get() as {
    variant: string;
    mode: string;
  };
  assert.deepEqual({ ...row }, { variant: "ember", mode: "dark" });
  handle.close();
});

test("the session cookie is read from the header, and a forged one is not a session", async () => {
  const handle = fresh();
  const request = new Request("https://ossledger.test/", {
    headers: { cookie: "other=1; __Host-session=forged-value; another=2" },
  });
  assert.equal(readCookie(request, "__Host-session"), "forged-value");

  const me = await worker.fetch(request, m3Env(handle));
  assert.equal(me.status, 200); // "/" is public
  const api = await worker.fetch(
    new Request("https://ossledger.test/api/v1/me", {
      headers: { cookie: "other=1; __Host-session=forged-value; another=2" },
    }),
    m3Env(handle),
  );
  assert.equal(api.status, 401, "a made-up session id was accepted");
  handle.close();
});
