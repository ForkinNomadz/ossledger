import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { ROUTES, matchRoute } from "../../src/routes.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import type { Env } from "../../src/env.ts";

/**
 * A real SQLite database behind the D1 shape, with the M2 member seeded: the routes
 * added in M2 resolve an identity and read D1, so the M0 stub is no longer enough.
 */
function env(overrides: Partial<Env> = {}): Env {
  const handle = sqliteDb();
  seedMember(handle, { id: "u1", githubId: "1", login: "fixture-user" });
  return {
    DB: handle.db,
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "https://api.github.invalid",
    DEV_USER_GITHUB_ID: "1",
    DEV_USER_LOGIN: "fixture-user",
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
    // Sign-in needs an OAuth app; the routes answer 503 without one, so the table walk gives
    // them the shape a configured instance has.
    OAUTH_CLIENT_ID: "test-client-id",
    OAUTH_CLIENT_SECRET: "test-client-secret",
    GITHUB_OAUTH_BASE: "https://github.invalid",
    INSTANCE_URL: "https://ossledger.test",
    TOKEN_KEY_1: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"), // secret-scan:allow - a generated test key, not a credential
    ...overrides,
  };
}

const AUTH_REQUIREMENTS = new Set([
  "none",
  "session",
  "token:read",
  "token:write",
  "session-or-token:read",
  "session-or-token:write",
]);

test("the route table is machine-readable (the seam test A13 walks in M3)", () => {
  assert.ok(ROUTES.length > 0, "no routes registered");

  for (const route of ROUTES) {
    assert.ok(["GET", "POST", "PUT", "DELETE"].includes(route.method), `bad method ${route.method}`);
    // Segment by segment: a literal, or a `:name` capture from M4 on (a pod id in the path).
    // A capture is one whole segment and can never span a `/`, which is what keeps every route
    // enumerable for A13.
    assert.ok(route.path.startsWith("/"), `bad path ${route.path}`);
    for (const part of route.path.split("/").slice(1).filter((segment) => segment !== "")) {
      assert.match(part, /^(:[A-Za-z][A-Za-z0-9]*|[A-Za-z0-9_.-]+)$/, `bad path segment "${part}" in ${route.path}`);
    }
    assert.ok(AUTH_REQUIREMENTS.has(route.auth), `undeclared scope rule on ${route.method} ${route.path}`);
    assert.equal(typeof route.handler, "function", `${route.method} ${route.path} has no handler`);
  }

  const keys = ROUTES.map((route) => `${route.method} ${route.path}`);
  assert.equal(new Set(keys).size, keys.length, "duplicate route in the table");
});

test("every registered route answers without throwing, in the shape it declares", async () => {
  for (const route of ROUTES) {
    // A fresh database per route: from M3 one of them deletes the caller, and a route must
    // be judged on its own answer rather than on what the route before it left behind.
    const harness = env();
    const res = await worker.fetch(
      new Request(`https://ossledger.test${route.path}`, { method: route.method }),
      harness,
    );
    assert.ok(res.status < 500, `${route.method} ${route.path} answered ${res.status}`);

    if (route.path === "/") {
      // The dashboard shell is the one non-JSON route; it is HTML by design.
      assert.match(res.headers.get("content-type") ?? "", /text\/html/, "/ is not HTML");
      await res.text();
      continue;
    }

    // The two sign-in routes answer with a redirect and a cookie, by design.
    if (route.path.startsWith("/oauth/")) {
      assert.equal(res.status, 302, `${route.path} answered ${res.status}`);
      assert.equal(res.headers.get("location") !== null, true, `${route.path} has no redirect target`);
      await res.text();
      continue;
    }

    // Logout and delete-account answer 204 with a cleared cookie and no body.
    if (res.status === 204) {
      await res.text();
      continue;
    }

    assert.match(res.headers.get("content-type") ?? "", /application\/json/, `${route.path} is not JSON`);
    await res.json();
  }
});

test("unknown paths answer 404 with a machine-readable error code", async () => {
  const res = await worker.fetch(new Request("https://ossledger.test/api/v1/unknown"), env());
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "not_found" });
});

test("a known path with the wrong method answers 405 with an Allow header", async () => {
  const res = await worker.fetch(
    new Request("https://ossledger.test/health", { method: "POST" }),
    env(),
  );
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET");
  assert.deepEqual(await res.json(), { error: "method_not_allowed" });
});

test("matchRoute distinguishes miss from wrong method", () => {
  assert.equal(matchRoute("GET", "/health").kind, "found");
  assert.equal(matchRoute("get", "/health").kind, "found");
  assert.equal(matchRoute("DELETE", "/health").kind, "method_not_allowed");
  assert.equal(matchRoute("GET", "/nope").kind, "not_found");
});

test("dev spike routes are unregistered and 404 unless explicitly switched on", async () => {
  assert.equal(
    ROUTES.some((route) => route.path.startsWith("/__cpu/")),
    false,
    "spike route must not be in the route table",
  );

  const url = "https://ossledger.test/__cpu/timeline";
  const off = await worker.fetch(new Request(url, { method: "POST", body: "[]" }), env());
  assert.equal(off.status, 404);

  const on = await worker.fetch(
    new Request(url, { method: "POST", body: "[]" }),
    env({ ENABLE_SPIKE_ROUTES: "1" }),
  );
  assert.equal(on.status, 200);
});
