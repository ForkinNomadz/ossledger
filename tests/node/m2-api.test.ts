import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { MEMBER, NOW, PRS, applyTo } from "../../fixtures/metrics-fixture.ts";
import type { Env } from "../../src/env.ts";

/**
 * The M2 routes: the dev-only identity seam, the ledger POST/GET, metrics and prlist
 * parameters, and the sync trigger's two refusals (no token, scoped token).
 *
 * Every refusal is checked for the thing that makes it a refusal rather than a
 * message: a scoped token must never be used for a data call, and the token value
 * must never appear in a response.
 */

const MEMBER_ROW = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };

function envFor(handle: SqliteDb, overrides: Partial<Env> = {}): Env {
  return {
    DB: handle.db,
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "http://fake.local",
    DEV_USER_GITHUB_ID: MEMBER.githubId,
    DEV_USER_LOGIN: MEMBER.login,
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
    ...overrides,
  };
}

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  handle.exec(`
    INSERT INTO repos (id, owner, name, primary_language) VALUES ('5001', 'acme', 'rocket', 'Rust');
  `);
  return handle;
}

async function call(
  handle: SqliteDb,
  path: string,
  init: RequestInit = {},
  overrides: Partial<Env> = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const response = await worker.fetch(
    new Request(`https://ossledger.test${path}`, init),
    envFor(handle, overrides),
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
    headers: response.headers,
  };
}

test("a deployed instance refuses every scoped route without a session or token", async () => {
  const handle = fresh();
  // M3 changed the answer, not the rule. In M2 there was no sign-in at all, so a deployed
  // instance said "auth_not_configured"; now there is real auth, and a caller with neither
  // a session cookie nor a bearer token is simply unauthenticated. The dev identity header
  // is ignored here, which is the part that matters: production cannot be entered by naming
  // a GitHub id.
  for (const path of ["/api/v1/contributions", "/api/v1/metrics", "/api/v1/prlist", "/api/v1/sync"]) {
    const result = await call(handle, path, {}, { ENVIRONMENT: "production" });
    assert.equal(result.status, 401, `${path} answered ${result.status} in production`);
    assert.deepEqual(result.body, { error: "auth_required" });
  }

  const withDevHeader = await worker.fetch(
    new Request("https://ossledger.test/api/v1/metrics", {
      headers: { "x-ossledger-dev-github-id": "1001", "x-ossledger-dev-login": "fixture-dev" },
    }),
    { ...envFor(handle), ENVIRONMENT: "production" },
  );
  assert.equal(withDevHeader.status, 401, "the development seam answered in production");

  const health = await call(handle, "/health", {}, { ENVIRONMENT: "production" });
  assert.equal(health.status, 200, "/health must stay public");
  handle.close();
});

test("development without a configured identity refuses rather than guessing", async () => {
  const handle = fresh();
  // Development but with no identity configured and no header: nobody is named, so the
  // answer is the same 401 any unauthenticated caller gets. Guessing an owner is the thing
  // this must never do.
  const result = await call(handle, "/api/v1/metrics", {}, { DEV_USER_GITHUB_ID: "", DEV_USER_LOGIN: "" });
  assert.equal(result.status, 401);
  assert.deepEqual(result.body, { error: "auth_required" });
  const users = handle.raw.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
  assert.equal(Number(users.n), 1, "a refused call created a user row");
  handle.close();
});

test("a dev header can select a second member, and their data stays separate", async () => {
  const handle = fresh();
  const other = await call(handle, "/api/v1/contributions", {
    headers: { "x-ossledger-dev-github-id": "2002", "x-ossledger-dev-login": "someone-else" },
  });
  assert.equal(other.status, 200);
  assert.deepEqual(other.body, { contributions: [] });

  const users = handle.raw.prepare("SELECT github_id FROM users ORDER BY github_id").all() as { github_id: string }[];
  assert.deepEqual(users.map((row) => row.github_id), ["1001", "2002"]);
  handle.close();
});

test("POST /contributions records an unconfirmed row and is idempotent", async () => {
  const handle = fresh();
  const body = {
    repo: "acme/rocket",
    number: 12,
    title: "Add a benchmark harness",
    url: "https://github.com/acme/rocket/pull/12",
    opened_at: "2026-12-02T00:00:00Z",
  };

  const created = await call(handle, "/api/v1/contributions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(created.status, 201);
  const pr = created.body["pr"] as Record<string, unknown>;
  assert.equal(pr["confirmed"], 0, "a posted PR must start unconfirmed");

  const again = await call(handle, "/api/v1/contributions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(again.status, 200);
  assert.equal(again.body["created"], false);

  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.equal(Number(rows.n), 1, "the duplicate POST created a second row");

  const metrics = await call(handle, "/api/v1/metrics?group=repo&window=all");
  assert.equal(
    (metrics.body["totals"] as { contribution_count: number }).contribution_count,
    0,
    "an unconfirmed row counted toward metrics",
  );
  handle.close();
});

test("POST /contributions refuses bad input and an untracked repo", async () => {
  const handle = fresh();
  const cases: [Record<string, unknown>, number, string][] = [
    [{ repo: "acme/rocket", number: 1, title: "t", url: "http://insecure.example/x" }, 400, "invalid_url"],
    [{ repo: "not-a-repo", number: 1, title: "t", url: "https://github.com/a/b/pull/1" }, 400, "invalid_repo"],
    [{ repo: "acme/rocket", number: 0, title: "t", url: "https://github.com/a/b/pull/1" }, 400, "invalid_number"],
    [{ repo: "acme/rocket", number: 2, title: "", url: "https://github.com/a/b/pull/2" }, 400, "invalid_title"],
    [{ repo: "acme/unknown", number: 3, title: "t", url: "https://github.com/a/b/pull/3" }, 409, "repo_not_tracked"],
  ];

  for (const [body, status, error] of cases) {
    const result = await call(handle, "/api/v1/contributions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(result.status, status, `${JSON.stringify(body)} answered ${result.status}`);
    assert.equal(result.body["error"], error);
  }
  handle.close();
});

test("metrics and prlist validate their parameters", async () => {
  const handle = fresh();
  assert.equal((await call(handle, "/api/v1/metrics?group=week")).status, 400);
  assert.equal((await call(handle, "/api/v1/metrics?window=1y")).status, 400);
  assert.equal((await call(handle, "/api/v1/prlist?state=nope")).status, 400);

  const ok = await call(handle, "/api/v1/metrics?group=language&window=30d");
  assert.equal(ok.status, 200);
  assert.equal(ok.body["group"], "language");
  assert.equal(ok.body["window"], "30d");

  const list = await call(handle, "/api/v1/prlist?state=review");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body["prs"], []);
  handle.close();
});

test("POST /sync without a token says so and imports nothing", async () => {
  const handle = fresh();
  const result = await call(handle, "/api/v1/sync", { method: "POST" });
  assert.equal(result.status, 409);
  assert.equal(result.body["error"], "github_token_missing");

  const runs = handle.raw.prepare("SELECT COUNT(*) AS n FROM sync_runs").get() as { n: number };
  assert.equal(Number(runs.n), 0, "a refused sync still wrote a run row");
  handle.close();
});

test("POST /sync refuses a token that carries any scope, without using it", async () => {
  const handle = fresh();
  const gh = new FakeGitHub();
  applyTo(gh);
  gh.scopes = "repo, read:user";

  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch as unknown as typeof fetch;
  try {
    const result = await call(handle, "/api/v1/sync", { method: "POST" }, {
      OSSLEDGER_TEST_GITHUB_TOKEN: "scoped-b",
    });
    assert.equal(result.status, 403);
    assert.equal(result.body["error"], "token_has_scopes");
    assert.deepEqual(result.body["scopes"], ["repo", "read:user"]);

    assert.equal(gh.calls.length, 1, "the scoped token was used for more than the scope probe");
    assert.match(gh.calls[0] ?? "", /\/rate_limit$/);

    const prs = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
    assert.equal(Number(prs.n), 0, "a refused token still pulled data");
    assert.equal(JSON.stringify(result.body).includes("scoped-b"), false, "the token was echoed back");
  } finally {
    globalThis.fetch = originalFetch;
  }
  handle.close();
});

test("POST /sync with an unscoped token runs one chunk and never echoes the token", async () => {
  const handle = fresh();
  const gh = new FakeGitHub();
  applyTo(gh);
  gh.scopes = "";

  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch as unknown as typeof fetch;
  try {
    const result = await call(handle, "/api/v1/sync", { method: "POST" }, {
      OSSLEDGER_TEST_GITHUB_TOKEN: "synthetic-a",
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(Number(result.body["githubCalls"]) <= 10, "the run exceeded the call budget");
    assert.equal(JSON.stringify(result.body).includes("synthetic-a"), false, "the token was echoed back");
    assert.equal(JSON.stringify(result.body).includes("synthetic"), false, "the token was echoed back");

    const prs = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
    assert.ok(Number(prs.n) > 0, "the chunk imported nothing");

    const progress = await call(handle, "/api/v1/sync");
    assert.equal(progress.status, 200);
    assert.equal(progress.body["total"], PRS.length, "the dashboard cannot show N of M");
    assert.ok(Number(progress.body["imported"]) > 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
  handle.close();
});

test("every API route answers JSON and the route table is well formed", async () => {
  const handle = fresh();
  const { ROUTES } = await import("../../src/routes.ts");
  for (const route of ROUTES) {
    assert.ok(route.scope !== "", `${route.method} ${route.path} has no scope rule`);
  }
  const api = ROUTES.filter((route) => route.path.startsWith("/api/"));
  // M2 shipped six, M2u added seven, and M3 adds eleven: the account surface (me, me/github,
  // me/appearance twice, logout) and the personal-token surface (settings/tokens three ways).
  // M4 adds eleven pod routes, M4b (lane A) adds six (a pod's repos, open issues, claim and
  // release, and /mcp outside the API prefix), M5 (lane B) adds five (the alert page's two reads, marking one
  // seen, the two settings routes) and M6 (lane B) adds five more: the lessons ledger, the
  // offer, the queue and the approval. The scope matrix in docs/tech-spec.md
  // and M6-REPORT.md list every route with its scope.
  // 58: M3's 22, M4's 11, M4b's six, M4c's six, and lane B's lessons, alerts and plugin routes.
  // FEAT-2 adds seven (the reviews read, ask, withdraw, take, done and release, and the task terms
  // write) and FEAT-1 four (the followed list, following, unfollowing, and a follow's label
  // filter), each listed with its scope in docs/tech-spec.md.
  // FEAT-CR adds two: a repository's turn length, and extending the turn you hold. Neither is a new
  // surface - the Rotation tab reads one route and these write the two things its new controls set.
  // FEAT-AML adds one (the pod timeline's cursor read) and FEAT-PDC four (the pod's Discord
  // channel: read, write, test post, remove).
  assert.equal(api.length, 76, "the API route count changed without the report changing");

  const added = api
    .map((route) => `${route.method} ${route.path}`)
    .filter((key) =>
      [
        "GET /api/v1/overview",
        "GET /api/v1/prs",
        "GET /api/v1/prs/detail",
        "GET /api/v1/stats",
        "POST /api/v1/prs/snooze",
        "POST /api/v1/prs/handle",
        "POST /api/v1/prs/restore",
      ].includes(key),
    );
  assert.equal(added.length, 7, "a documented M2u route is missing from the table");
  handle.close();
});

test("a stale fixture clock is still the documented one", () => {
  assert.equal(NOW, "2026-12-11T00:00:00.000Z");
});
