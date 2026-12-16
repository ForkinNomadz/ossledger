import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import { MEMBER } from "../../fixtures/metrics-fixture.ts";
import type { Env } from "../../src/env.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";

/**
 * What the scope check means when there is no X-OAuth-Scopes header at all.
 *
 * Production sign-in uses OAuth tokens, which always carry the header: present and
 * empty means "no scopes", and that is the only thing a deployed Worker accepts.
 * Fine-grained personal access tokens send no header at all - the owner's live-test
 * token is one - so a missing header is a different fact, not the same one. It is
 * accepted only by the development harness, through a path that production cannot reach,
 * rather than by quietly reading "no header" as "no scopes" everywhere.
 */

function envFor(handle: ReturnType<typeof sqliteDb>, overrides: Partial<Env> = {}): Env {
  return {
    DB: handle.db,
    ENVIRONMENT: overrides.ENVIRONMENT ?? "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "http://fake.local",
    DEV_USER_GITHUB_ID: MEMBER.githubId,
    DEV_USER_LOGIN: MEMBER.login,
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
    ...overrides,
  };
}

async function syncWithToken(
  handle: ReturnType<typeof sqliteDb>,
  gh: FakeGitHub,
  token: string,
  overrides: Partial<Env> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch as unknown as typeof fetch;
  try {
    const response = await worker.fetch(
      new Request("https://ossledger.test/api/v1/sync", { method: "POST" }),
      envFor(handle, { OSSLEDGER_TEST_GITHUB_TOKEN: token, ...overrides }),
    );
    const text = await response.text();
    return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function fakeWithNoScopesHeader(): FakeGitHub {
  const gh = new FakeGitHub();
  // `scopes: null` means "the token answered without an X-OAuth-Scopes header", which is
  // what GitHub returns for a fine-grained personal access token.
  gh.scopes = null;
  return gh;
}

test("the scope rule refuses an unreadable token outside development, and only there", async () => {
  const { scopeRefusal } = await import("../../src/api.ts");

  const absent = { ok: true, scopes: [], headerPresent: false };
  const empty = { ok: true, scopes: [], headerPresent: true };
  const scoped = { ok: false, scopes: ["repo"], headerPresent: true };

  assert.equal(scopeRefusal(absent, "production")?.error, "token_scopes_unknown");
  assert.equal(scopeRefusal(absent, "development"), null);
  assert.equal(scopeRefusal(empty, "production"), null);
  assert.equal(scopeRefusal(empty, "development"), null);
  assert.equal(scopeRefusal(scoped, "production")?.error, "token_has_scopes");
  assert.equal(scopeRefusal(scoped, "development")?.error, "token_has_scopes");
});

test("a scoped token is refused before any data call, with the scopes named", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER);
  const gh = new FakeGitHub();
  gh.scopes = "repo, read:user";

  const result = await syncWithToken(handle, gh, "scoped-test-token", { ENVIRONMENT: "development" });
  assert.equal(result.status, 403, `expected a refusal, got ${result.status}`);
  assert.equal(result.body["error"], "token_has_scopes");
  assert.equal(gh.calls.length, 1, "the refused token was used for more than the scope probe");
  assert.match(gh.calls[0] ?? "", /\/rate_limit$/);
  handle.close();
});

test("development accepts a fine-grained token explicitly, and syncs", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER);
  const gh = fakeWithNoScopesHeader();

  const result = await syncWithToken(handle, gh, "finegrained-b", { ENVIRONMENT: "development" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(
    result.body["status"] === "ok" || result.body["status"] === "budget_exhausted",
    `the fine-grained token did not reach the sync: ${JSON.stringify(result.body)}`,
  );
  assert.ok(gh.calls.length > 1, "the token was probed but never used for data");
  handle.close();
});

test("production never syncs on a token from the environment: only the member's own", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER);
  const gh = new FakeGitHub();
  gh.scopes = "";

  // M3: the environment token is a development bridge. In production a signed-in member with
  // no stored token has nothing to sync with, and the route says so instead of borrowing the
  // instance's own credential.
  const cookie = await sessionCookie(handle, MEMBER.id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch as unknown as typeof fetch;
  try {
    const response = await worker.fetch(
      new Request("https://ossledger.test/api/v1/sync", { method: "POST", headers: { cookie, origin: "https://ossledger.test" } }),
      { ...m3Env(handle, { ENVIRONMENT: "production" }), OSSLEDGER_TEST_GITHUB_TOKEN: "not-a-real-token" },
    );
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body["error"], "github_token_missing", JSON.stringify(body));
    assert.equal(gh.calls.length, 0, "the environment token was used on a deployed instance");
  } finally {
    globalThis.fetch = originalFetch;
  }
  handle.close();
});

test("a stored token that reports scopes is refused before any data call", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER);
  const gh = new FakeGitHub();
  gh.scopes = "repo, read:user";

  const cookie = await sessionCookie(handle, MEMBER.id);
  await storeToken(handle, m3Env(handle), MEMBER.id, "oauth-token-with-scopes");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch as unknown as typeof fetch;
  try {
    const response = await worker.fetch(
      new Request("https://ossledger.test/api/v1/sync", { method: "POST", headers: { cookie, origin: "https://ossledger.test" } }),
      m3Env(handle),
    );
    const body = (await response.json()) as Record<string, unknown>;
    // Defence in depth: sign-in refuses a scoped token, and so does the moment before use.
    assert.equal(body["error"], "token_has_scopes", JSON.stringify(body));
    const dataCalls = gh.calls.filter((url) => url.includes("/search/") || url.includes("/graphql"));
    assert.deepEqual(dataCalls, [], "a scoped token was used for a data call");
  } finally {
    globalThis.fetch = originalFetch;
  }
  handle.close();
});
