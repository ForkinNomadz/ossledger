import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { MEMBER, NOW } from "../../fixtures/metrics-fixture.ts";
import { splitSql, windowSql } from "../../src/metrics.ts";
import { PR_LIST_SQL } from "../../src/prlist.ts";
import { CONTRIBUTIONS_SQL } from "../../src/api.ts";
import type { Env } from "../../src/env.ts";

/**
 * Q2 (docs/tech-spec.md, "Measuring Q2"): with 500 PRs for one member, each
 * dashboard API call uses an index - EXPLAIN QUERY PLAN shows no full scan of
 * pull_requests - and the three calls read under 2,000 rows in total.
 *
 * The measurement is real SQL against the real schema in SQLite, and the reads are
 * counted by the harness as the rows each statement materialises. The three calls go
 * through the Worker, so the SQL measured is the SQL the routes run.
 */

const MEMBER_ROW = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };
const PR_COUNT = 500;

function seed500(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  handle.exec(`
    INSERT INTO repos (id, owner, name, primary_language) VALUES
      ('7001', 'acme', 'engine', 'Rust'),
      ('7002', 'acme', 'handbook', 'Markdown');
  `);

  const insert = handle.raw.prepare(
    "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, " +
      "self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, 0, 1, 0, ?, ?, ?, ?, 'main', ?, ?)",
  );

  handle.raw.exec("BEGIN");
  for (let i = 1; i <= PR_COUNT; i += 1) {
    const repoId = i % 2 === 0 ? "7001" : "7002";
    const state = i % 5 === 0 ? "open" : i % 3 === 0 ? "closed" : "merged";
    const opened = new Date(Date.parse("2026-06-01T00:00:00Z") + i * 3_600_000).toISOString();
    const merged = state === "open" ? null : new Date(Date.parse(opened) + 10 * 3_600_000).toISOString();
    insert.run(
      `pr-${i}`,
      MEMBER.id,
      repoId,
      i,
      `PR ${i}`,
      state,
      i % 4 === 0 ? 1 : 0,
      opened,
      merged,
      merged,
      `https://example.invalid/pr/${i}`,
      state === "open" ? null : merged,
    );
    if (i % 7 === 0) {
      handle.raw
        .prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES (?, 1, ?)")
        .run(`pr-${i}`, opened);
    }
  }
  handle.raw.exec("COMMIT");
  return handle;
}

function envFor(handle: SqliteDb): Env {
  return {
    DB: handle.db,
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "https://api.github.invalid",
    DEV_USER_GITHUB_ID: MEMBER.githubId,
    DEV_USER_LOGIN: MEMBER.login,
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
  };
}

async function call(handle: SqliteDb, path: string): Promise<Response> {
  return worker.fetch(new Request(`https://ossledger.test${path}`), envFor(handle));
}

function plan(handle: SqliteDb, sql: string, params: unknown[]): string {
  const rows = handle.raw
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params as never[])) as { detail: string }[];
  return rows.map((row) => row.detail).join(" | ");
}

test("Q2: 500 PRs are seeded for the three calls", () => {
  const handle = seed500();
  const count = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.equal(Number(count.n), PR_COUNT);
  handle.close();
});

test("Q2: none of the three dashboard queries scans pull_requests", () => {
  const handle = seed500();

  const contributions = plan(handle, CONTRIBUTIONS_SQL, [MEMBER.id, 200, 0]);
  const prlist = plan(handle, PR_LIST_SQL.open, [MEMBER.id, 200, 0]);
  // Both metrics statements, windowed and not: /metrics runs one of each.
  const metricsWindow = plan(handle, windowSql("repo", true), [MEMBER.id, "2026-11-11T00:00:00.000Z"]);
  const metricsSplit = plan(handle, splitSql("repo"), ["2026-11-11T00:00:00.000Z", "2026-11-11T00:00:00.000Z", MEMBER.id]);

  for (const [name, detail] of [
    ["GET /contributions", contributions],
    ["GET /prlist", prlist],
    ["GET /metrics (window)", metricsWindow],
    ["GET /metrics (split)", metricsSplit],
  ] as const) {
    assert.doesNotMatch(detail, /SCAN pull_requests/i, `${name} full-scans pull_requests: ${detail}`);
    assert.match(detail, /SEARCH p USING/i, `${name} does not search an index on pull_requests: ${detail}`);
  }

  // The window selects by finish time, so the finish-time index has to be the one used,
  // as a range and not only as a user_id seek.
  assert.match(
    metricsWindow,
    /SEARCH p USING INDEX idx_pull_requests_user_finished \(user_id=\? AND <expr>>\?\)/,
    `the metrics window does not use the finish-time index as a range: ${metricsWindow}`,
  );

  handle.close();
});

test("Q2: the three calls read under 2,000 rows in total", async () => {
  const handle = seed500();

  handle.resetRowsRead();
  const contributions = await call(handle, "/api/v1/contributions");
  const contributionsRead = handle.rowsRead;
  assert.equal(contributions.status, 200);
  assert.equal(((await contributions.json()) as { contributions: unknown[] }).contributions.length, 200);

  handle.resetRowsRead();
  const prlist = await call(handle, "/api/v1/prlist?state=open");
  const prlistRead = handle.rowsRead;
  assert.equal(prlist.status, 200);

  handle.resetRowsRead();
  const metrics = await call(handle, "/api/v1/metrics?group=repo&window=all");
  const metricsRead = handle.rowsRead;
  assert.equal(metrics.status, 200);

  const total = contributionsRead + prlistRead + metricsRead;
  assert.ok(
    total < 2000,
    `the three calls read ${total} rows (contributions ${contributionsRead}, prlist ${prlistRead}, metrics ${metricsRead})`,
  );

  // The numbers the report quotes, printed so the evidence file records them.
  console.log(
    `Q2 rows read: contributions=${contributionsRead} prlist=${prlistRead} metrics=${metricsRead} total=${total} (PR rows=${PR_COUNT})`,
  );

  handle.close();
});

test("Q2: the metrics aggregate sees every confirmed PR at 500 scale", async () => {
  const handle = seed500();
  const response = await call(handle, "/api/v1/metrics?group=language&window=all");
  const body = (await response.json()) as { totals: { contribution_count: number } };
  assert.equal(body.totals.contribution_count, PR_COUNT);
  handle.close();
});

test("the dashboard shell makes no request that leaves the origin", async () => {
  const handle = seed500();
  const response = await call(handle, "/");
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);

  // The M2u rule: not just "no remote script" but nothing fetched off this origin at all.
  // Every reference the shell makes is a path: <script>, <link>, <img>, url() in a style.
  const references = [
    ...html.matchAll(/(?:src|href)\s*=\s*"([^"]*)"/gi),
    ...html.matchAll(/url\((['"]?)([^'")]+)\1\)/gi),
  ].map((match) => match[2] ?? match[1] ?? "");

  assert.ok(references.length > 0, "the shell references no assets at all");
  for (const reference of references) {
    // A path on this origin, or an inline data: URI (which makes no request at all - the
    // favicon is one, so the browser never asks for /favicon.ico).
    assert.ok(
      reference.startsWith("/") || reference.startsWith("data:"),
      `the shell references ${reference}, which is not an origin-relative path`,
    );
    assert.doesNotMatch(reference, /^\/\//, `the shell references ${reference}, a protocol-relative URL`);
  }
  assert.doesNotMatch(html, /https?:\/\//i, "the shell names an absolute URL somewhere");
  handle.close();
});

test("fixture time is stable for the Q2 window assumptions", () => {
  // The seeded PRs run from June 2026; NOW is 2026-12-11, so window=all includes all
  // of them and window=30d includes none. Recorded so a silent clock change fails here.
  assert.equal(new Date(NOW).getUTCFullYear(), 2026);
});
