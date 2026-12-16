import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { runSyncTick } from "../../src/tick.ts";
// The overview model, so the figure after a simulated day is read at that day's own clock.
import { overview as overviewAt } from "../../src/dashboard.ts";
import { sweepCheckRuns } from "../../src/alerts.ts";
import type { Env } from "../../src/env.ts";

/**
 * AUD-15 (fix round, lane C): the check-runs sweep covers every open pull request once a day,
 * across the 10-minute ticks, inside a per-tick budget, and the dashboard says how many are
 * still waiting.
 *
 * The scale is the audit's: 20 members with 10 open pull requests each. Before the fix the only
 * call site was the nightly run with a budget of 10, so 10 of 200 were checked a night.
 */

const MEMBERS = 20;
const PRS_EACH = 10;
const T0 = Date.parse("2026-12-13T00:00:00.000Z");
const at = (tickNumber: number): string => new Date(T0 + tickNumber * 600_000).toISOString();
const TICKS_PER_DAY = 144;
/**
 * The most check-runs calls one tick may spend. A tick's own sync can spend up to 10 calls and 40
 * of the 50 D1 queries the free tier allows an invocation, so the sweep gets a handful, not a
 * share of the budget: this is the room, written as a number so that raising the sweep's own
 * figure past it is a decision someone has to make here too.
 */
const PER_TICK_CEILING = 5;

async function stand(): Promise<{ base: string; checkRunCalls: string[]; close: () => Promise<void>; failShas: Set<string> }> {
  const checkRunCalls: string[] = [];
  const failShas = new Set<string>();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/check-runs")) {
      checkRunCalls.push(url.pathname);
      const sha = url.pathname.split("/").at(-2) ?? "";
      if (failShas.has(sha)) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] }));
      return;
    }
    // Everything else (the sync a tick also runs) is an answer the sync records as a failure and
    // moves on from; this test is about the sweep, not the sync.
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    base: `http://127.0.0.1:${address.port}`,
    checkRunCalls,
    failShas,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function seedWorld(base: string): Promise<{ handle: SqliteDb; env: Env }> {
  const handle = sqliteDb();
  const env = m3Env(handle, { GITHUB_API_BASE: base });
  handle.raw.prepare("INSERT INTO repos (id, owner, name, primary_language) VALUES ('5001', 'acme', 'rocket', 'Rust')").run();
  for (let m = 0; m < MEMBERS; m += 1) {
    const member = { id: `u-${m}`, githubId: String(1000 + m), login: `dev-${m}` };
    seedMember(handle, member);
    await storeToken(handle, env, member.id, `gho_token_${m}`);
    for (let p = 0; p < PRS_EACH; p += 1) {
      const id = `pr-${m}-${p}`;
      handle.raw
        .prepare(
          "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, pr_url) " +
            "VALUES (?, ?, '5001', ?, ?, 'open', 0, 1, '2026-12-01T00:00:00Z', ?)",
        )
        .run(id, member.id, m * 100 + p + 1, `Pull request ${id}`, `https://github.com/acme/rocket/pull/${m * 100 + p + 1}`);
      handle.raw
        .prepare(
          "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state) " +
            "VALUES (?, ?, 'committed', '', 0, NULL, '2026-12-05T00:00:00Z', NULL)",
        )
        .run(`sha-${id}`, id);
    }
  }
  return { handle, env };
}

test("AUD-15: ticks cover all 200 open pull requests once a day, never more than the per-tick ceiling, and a second day does it again", async () => {
  const gh = await stand();
  try {
    const w = await seedWorld(gh.base);
    const perTick: number[] = [];

    for (let tick = 0; tick < TICKS_PER_DAY * 2; tick += 1) {
      const before = gh.checkRunCalls.length;
      await runSyncTick(w.env, at(tick));
      perTick.push(gh.checkRunCalls.length - before);

      if (tick === TICKS_PER_DAY - 1) {
        const bySha = new Map<string, number>();
        for (const path of gh.checkRunCalls) bySha.set(path, (bySha.get(path) ?? 0) + 1);
        assert.equal(bySha.size, MEMBERS * PRS_EACH, `after one day only ${bySha.size} of ${MEMBERS * PRS_EACH} open pull requests had been checked`);
        assert.ok([...bySha.values()].every((count) => count === 1), "a pull request was checked more than once in its day");
        const unchecked = w.handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests WHERE ci_checked_at IS NULL").get() as { n: number };
        assert.equal(Number(unchecked.n), 0, "some open pull requests still have no check time after a day");
      }
    }

    assert.ok(Math.max(...perTick) <= PER_TICK_CEILING, `a tick spent ${Math.max(...perTick)} check-runs calls; the ceiling is ${PER_TICK_CEILING}`);
    const second = new Map<string, number>();
    for (const path of gh.checkRunCalls) second.set(path, (second.get(path) ?? 0) + 1);
    assert.ok([...second.values()].every((count) => count === 2), "the second day did not check every pull request exactly once more");
    w.handle.close();
  } finally {
    await gh.close();
  }
});

test("AUD-15: a pull request whose check-runs call fails is tried again tomorrow, not on every tick, and does not starve the rest", async () => {
  const gh = await stand();
  try {
    const w = await seedWorld(gh.base);
    gh.failShas.add("sha-pr-0-0");
    for (let tick = 0; tick < TICKS_PER_DAY; tick += 1) await runSyncTick(w.env, at(tick));

    const bad = gh.checkRunCalls.filter((path) => path.includes("/sha-pr-0-0/"));
    assert.equal(bad.length, 1, `the failing pull request was retried ${bad.length} times in one day`);
    const distinct = new Set(gh.checkRunCalls).size;
    assert.equal(distinct, MEMBERS * PRS_EACH, "a failing pull request starved the others");
    w.handle.close();
  } finally {
    await gh.close();
  }
});

test("AUD-15: the overview says how many open pull requests are still waiting for today's check", async () => {
  const gh = await stand();
  try {
    const w = await seedWorld(gh.base);
    const overview = async () => {
      const response = await worker.fetch(
        new Request("https://ossledger.test/api/v1/overview", { headers: { cookie: await sessionCookie(w.handle, "u-0") } }),
        { ...w.env },
      );
      assert.equal(response.status, 200);
      return (await response.json()) as { ci_checks?: { open: number; waiting: number; waiting_display: string } };
    };

    const before = await overview();
    assert.deepEqual(
      { open: before.ci_checks?.open, waiting: before.ci_checks?.waiting },
      { open: PRS_EACH, waiting: PRS_EACH },
      "the overview does not report the pull requests still waiting for their check",
    );

    for (let tick = 0; tick < TICKS_PER_DAY; tick += 1) await runSyncTick(w.env, at(tick));
    // Read at the end of the simulated day, not at the wall clock: "still waiting today" is a
    // comparison against now, and a run that has crossed midnight since the fixture's own day
    // would ask a different question from the one the sweep answered. (This check failed on
    // 2026-12-14 for exactly that reason, on a tree that had not changed.)
    const after = await overviewAt(w.handle.db, { id: "u-0", githubId: "1000", login: "dev-0" }, at(TICKS_PER_DAY - 1));
    assert.equal(after.ci_checks?.open, PRS_EACH);
    assert.equal(after.ci_checks?.waiting, 0, "the overview still says pull requests are waiting after a full day of ticks");
    w.handle.close();
  } finally {
    await gh.close();
  }
});

/**
 * Count the D1 queries a piece of work makes, the way the free tier does: each prepared
 * statement run is one query, and a `batch` is one query however many statements it carries.
 */
function counting<T extends object>(db: T): { db: T; queries: () => number } {
  let count = 0;
  const wrap = (statement: any): any =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "__raw") return target;
        const value = target[property];
        if (property === "bind") return (...args: unknown[]) => wrap(value.apply(target, args));
        if (property === "all" || property === "first" || property === "run" || property === "raw") {
          return (...args: unknown[]) => {
            count += 1;
            return value.apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const proxy = new Proxy(db as any, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (property === "batch") {
        return (statements: any[]) => {
          count += 1;
          return target.batch(statements.map((statement) => statement.__raw ?? statement));
        };
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy as T, queries: () => count };
}

test("AUD-15: the worst sweep a tick can add (every call fails its checks and raises an alert) stays inside the room a sync tick leaves", async (t) => {
  const gh = await stand();
  // Every pull request's head fails its checks, so each call also raises an alert: the most queries a sweep can spend.
  const failing = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ total_count: 1, check_runs: [{ status: "completed", conclusion: "failure" }] }));
    void request;
  });
  await new Promise<void>((resolve) => failing.listen(0, "127.0.0.1", resolve));
  const address = failing.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  try {
    const w = await seedWorld(`http://127.0.0.1:${address.port}`);
    const { db, queries } = counting(w.env.DB);
    await sweepCheckRuns({ ...w.env, DB: db }, at(0));
    const spent = queries();
    t.diagnostic(`the sweep spent ${spent} D1 queries for 3 calls that each raised an alert`);
    // A sync tick may use up to 40 of the 50 queries; the sweep gets the rest (D9, docs/tech-spec.md "Sync budget").
    assert.ok(spent <= 10, `a sweep that raised three alerts spent ${spent} D1 queries; the room is 10`);
    assert.ok(spent >= 3, `${spent} queries is too few for a sweep that made three calls: the counter is not counting`);
    w.handle.close();
  } finally {
    await new Promise<void>((resolve) => failing.close(() => resolve()));
    await gh.close();
  }
});
