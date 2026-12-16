import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, storeToken } from "./m3-helpers.ts";
import { followedHasRoom, refreshFollowedAfterTick, runSyncTick, TICK_QUERY_RESERVES } from "../../src/tick.ts";
import { runNightly } from "../../src/nightly.ts";
import { FOLLOWED_QUERY_ALLOWANCE } from "../../src/followed.ts";
import { MEMBER, applyTo } from "../../fixtures/metrics-fixture.ts";
import type { Db, DbStatement } from "../../src/d1.ts";

/**
 * A38 and requirement 5 of the FEAT-1 brief: the whole tick stays at or under the free tier's 50
 * D1 queries per invocation and its GitHub call ceiling when a followed repository is refreshed,
 * and the refresh is DEFERRED rather than overrunning when the tick's sync chunk has spent the
 * room. The nightly run is untouched: followed repositories are never refreshed there.
 */

/** The counter the nightly budget test uses: one query per statement, a batch counts once. */
function counted(handle: SqliteDb): { db: Db; queries: () => number } {
  let count = 0;
  const inBatch = new Set<DbStatement>();
  const wrap = (statement: DbStatement): DbStatement => {
    const wrapper: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: async <T>() => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.first<T>();
      },
      all: async <T>() => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.all<T>();
      },
      run: async () => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.run();
      },
    };
    return wrapper;
  };
  return {
    db: {
      prepare: (sql: string) => wrap(handle.db.prepare(sql)),
      batch: async (statements: DbStatement[]) => {
        count += 1;
        for (const statement of statements) inBatch.add(statement);
        return handle.db.batch(statements);
      },
    },
    queries: () => count,
  };
}

/** A member's world: a token, one followed repository that has never been read. */
async function world(): Promise<SqliteDb> {
  const handle = sqliteDb();
  seedMember(handle, MEMBER);
  await storeToken(handle, m3Env(handle), MEMBER.id, "gho_fixture_token");
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('rf-1', 'acme', 'followed', 0)").run();
  handle.raw
    .prepare(
      "INSERT INTO followed_repos (id, user_id, repo_id, labels, added_at) " +
        "VALUES ('fol-1', ?, 'rf-1', '[]', '2026-12-01T00:00:00Z')",
    )
    .run(MEMBER.id);
  return handle;
}

/** FakeGitHub for the sync chunk, plus the followed repository's issue pages. */
function combined(gh: FakeGitHub, log: { path: string; token: string | null }[]) {
  const issuePage = [
    { number: 11, title: "An issue to pick up", labels: [{ name: "good first issue" }], html_url: "https://github.com/acme/followed/issues/11", updated_at: "2026-12-07T09:00:00Z", assignees: [], assignee: null },
    { number: 12, title: "Somebody else's", labels: [], html_url: "https://github.com/acme/followed/issues/12", updated_at: "2026-12-06T09:00:00Z", assignees: [{ login: "someone" }], assignee: { login: "someone" } },
  ];
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname;
    const token = new Headers(init?.headers ?? {}).get("authorization");
    if (/^\/repos\/[^/]+\/[^/]+\/issues$/.test(path)) {
      log.push({ path, token });
      return new Response(JSON.stringify(issuePage), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (path === "/repos/acme/followed/labels") {
      return Response.json([{ name: "good first issue" }]);
    }
    return (await gh.fetch(input as never, init)) as Response;
  };
}

test("A38: a tick with a followed repository due keeps the whole invocation inside 50 D1 queries", async (t) => {
  const handle = await world();
  const gh = applyTo(new FakeGitHub());
  // Two pull requests rather than the whole fixture: the point of this test is a tick that has
  // room left, and the case where it does not is the test below.
  gh.totalCount = 2;
  gh.searchPages = [(gh.searchPages[0] ?? []).slice(0, 2)];
  const issueCalls: { path: string; token: string | null }[] = [];
  const fetcher = combined(gh, issueCalls);
  const meter = counted(handle);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetcher as unknown as typeof fetch;
  let tick;
  try {
    tick = await runSyncTick(m3Env(handle, { DB: meter.db }), "2026-12-13T10:00:00.000Z");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(tick.ran, true, JSON.stringify(tick));
  assert.equal(typeof tick.followed, "object", `the refresh did not run: ${String(tick.followed)}`);
  const followed = tick.followed as { outcome: string; issues: number };
  assert.equal(followed.outcome, "ok");
  assert.equal(followed.issues, 1, "the assigned issue was stored as a task");
  assert.equal(issueCalls.length, 1, "the followed repository was fetched more than once in a tick");
  assert.equal(issueCalls[0]?.token, "Bearer gho_fixture_token", "the fetch did not use the member's own token");

  // The ceiling that matters: the free tier refuses the 51st query of an invocation.
  const chunkQueries = (tick.result as { queries: number }).queries;
  assert.ok(
    meter.queries() <= 50,
    `the tick spent ${meter.queries()} D1 queries (chunk ${chunkQueries}), over the 50 limit`,
  );
  assert.ok(chunkQueries < 33, `the chunk spent ${chunkQueries} queries, so this fixture never had room`);
  const followCalls = (tick.followed as { calls: number }).calls;
  assert.ok(gh.calls.length + followCalls <= 10, "the follow exceeded the shared ten-call budget");
  t.diagnostic(`whole tick: ${meter.queries()} D1 queries; ${gh.calls.length + followCalls} GitHub calls (${followCalls} for the follow)`);

  const stored = Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM followed_issues").get() as { n: number }).n);
  assert.equal(stored, 1);
  handle.close();
});

test("A38: with no room left the refresh is deferred, spends no call, and leaves the row alone", async () => {
  const handle = await world();
  const gh = applyTo(new FakeGitHub());
  const issueCalls: { path: string; token: string | null }[] = [];
  const fetcher = combined(gh, issueCalls);

  // A sync chunk that spent its whole 40-query budget.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetcher as unknown as typeof fetch;
  let answer;
  try {
    answer = await refreshFollowedAfterTick(m3Env(handle), MEMBER, "gho_fixture_token", "2026-12-13T10:00:00.000Z", 40);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(answer, "deferred");
  assert.equal(issueCalls.length, 0, "a deferred refresh spent a GitHub call anyway");
  const row = handle.raw
    .prepare("SELECT refreshing, refreshed_at, outcome FROM followed_repos WHERE id = 'fol-1'")
    .get() as { refreshing: number; refreshed_at: string | null; outcome: string };
  assert.equal(Number(row.refreshing), 0);
  assert.equal(row.refreshed_at, null);
  assert.equal(row.outcome, "never");
  handle.close();
});

test("A38: the room rule is arithmetic, not a hope: every tick it allows fits inside 50", () => {
  const reserves = TICK_QUERY_RESERVES.sweep + TICK_QUERY_RESERVES.delivery;
  let allowed = 0;
  for (let spent = 0; spent <= 50; spent += 1) {
    if (!followedHasRoom(spent)) continue;
    allowed += 1;
    assert.ok(
      spent + reserves + FOLLOWED_QUERY_ALLOWANCE <= 50,
      `a tick whose chunk spent ${spent} was allowed a refresh that could reach ${spent + reserves + FOLLOWED_QUERY_ALLOWANCE}`,
    );
  }
  assert.ok(allowed > 0, "no chunk size ever leaves room, so the feature never runs");
  // The chunk's own ceiling (40) never leaves room: that is the case the deferral exists for.
  assert.equal(followedHasRoom(40), false);
  // The measured steady-state chunk (23-29 queries) does.
  for (const spent of [23, 25, 29, 32]) assert.equal(followedHasRoom(spent), true, `a ${spent}-query chunk left no room`);
});

test("the nightly run never refreshes a followed repository", async () => {
  const handle = await world();
  const gh = applyTo(new FakeGitHub());
  const issueCalls: { path: string; token: string | null }[] = [];
  const fetcher = combined(gh, issueCalls);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetcher as unknown as typeof fetch;
  try {
    await runNightly(m3Env(handle), "2026-12-13T02:00:00.000Z");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(issueCalls.length, 0, "the nightly run refreshed a followed repository");
  const row = handle.raw
    .prepare("SELECT refreshing, refreshed_at, outcome FROM followed_repos WHERE id = 'fol-1'")
    .get() as { refreshing: number; refreshed_at: string | null; outcome: string };
  assert.equal(row.refreshed_at, null, "the nightly run touched a followed repository's refresh state");
  assert.equal(row.outcome, "never");
  handle.close();
});