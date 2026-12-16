import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import type { Env } from "../../src/env.ts";

/**
 * FIX-PAGES FP-5 (audit bug B5): the Alerts page stopped at 200 and said "Showing 200 of 393"
 * with no way to the rest.
 *
 * The read gets a cursor - older than the last alert shown - beside the limit and the kind, so a
 * page can walk the whole list newest-first without a row appearing twice or being skipped. The
 * cursor names the alert it continues after (its created_at and its id, because two alerts can
 * share a second), so the order is total and the walk is exact.
 */

const A = { id: "u-a", githubId: "1001", login: "fixture-dev" };
const B = { id: "u-b", githubId: "2002", login: "other-dev" };
const ORIGIN = "https://ossledger.test";
const NOW = "2026-12-14T02:00:00.000Z";
const SEEDED = 450;

function world(): { handle: SqliteDb; env: Env } {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  handle.raw
    .prepare("INSERT INTO repos (id, owner, name, primary_language) VALUES ('5001', 'acme', 'rocket', 'Rust')")
    .run();
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, pr_url) " +
        "VALUES ('pr-1', ?, '5001', 1, 'A pull request', 'open', 0, 1, '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/1')",
    )
    .run(A.id);
  return { handle, env: m3Env(handle) };
}

/** A session-authenticated request, with the Origin header a browser sends. */
async function call(w: { handle: SqliteDb; env: Env }, path: string, userId = A.id): Promise<{ status: number; body: any }> {
  const cookie = await sessionCookie(w.handle, userId);
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { headers: { cookie, origin: ORIGIN } }),
    w.env,
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

/** Five kinds over 450 alerts; every tenth pair shares a second, so ties are real. */
const TYPES = ["review_received", "maintainer_commented", "ci_failed", "stale", "pr_closed"];

function seedAlerts(handle: SqliteDb): { id: string; type: string; at: string }[] {
  const rows: { id: string; type: string; at: string }[] = [];
  const insert = handle.raw.prepare(
    "INSERT INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at) VALUES (?, ?, ?, 'pr-1', ?, ?, ?)",
  );
  for (let i = 0; i < SEEDED; i += 1) {
    // Newest first by construction: alert 1 is the newest. Every tenth second is shared by two
    // alerts, so a cursor that only names the time would skip or repeat one of them.
    const seconds = Math.floor(i / 2) * 10;
    const at = new Date(Date.UTC(2026, 11, 14, 0, 0, 0) - seconds * 1000).toISOString();
    const id = `al-${String(i + 1).padStart(4, "0")}`;
    const type = TYPES[i % TYPES.length] ?? "review_received";
    insert.run(id, A.id, type, `k-${id}`, `Alert ${i + 1}`, at);
    rows.push({ id, type, at });
  }
  return rows.sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1));
}

/** Walk one view with the cursor until the route says there is no more. */
async function walk(
  w: { handle: SqliteDb; env: Env },
  query: { kind?: string; limit: number },
): Promise<{ ids: string[]; pages: number[]; cursors: (string | null)[] }> {
  const ids: string[] = [];
  const pages: number[] = [];
  const cursors: (string | null)[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 50; guard += 1) {
    const params = new URLSearchParams({ limit: String(query.limit) });
    if (query.kind !== undefined) params.set("kind", query.kind);
    if (cursor !== null) params.set("cursor", cursor);
    const page = await call(w, `/api/v1/alerts/history?${params.toString()}`);
    assert.equal(page.status, 200, `page ${guard + 1} was not 200: ${JSON.stringify(page.body)}`);
    const rows = page.body.rows as { id: string }[];
    ids.push(...rows.map((row) => row.id));
    pages.push(rows.length);
    cursors.push(page.body.next_cursor ?? null);
    if (page.body.has_more !== true) {
      assert.equal(page.body.next_cursor ?? null, null, "has_more false but a cursor was offered");
      break;
    }
    cursor = page.body.next_cursor;
    assert.ok(typeof cursor === "string" && cursor !== "", "has_more true but no cursor was offered");
  }
  return { ids, pages, cursors };
}

test("FP-5: 450 alerts are reached exactly once, in order, three pages deep", async () => {
  const w = world();
  const seeded = seedAlerts(w.handle);

  const first = await call(w, "/api/v1/alerts/history");
  assert.equal(first.body.total, SEEDED);
  assert.equal(first.body.rows.length, 200, "the default page is 200 rows");
  assert.equal(first.body.has_more, true);
  assert.equal(typeof first.body.next_cursor, "string", "the first page offered no cursor to continue from");

  const walked = await walk(w, { limit: 200 });
  assert.deepEqual(walked.pages, [200, 200, 50], `pages were ${walked.pages.join("/")}, not 200/200/50`);
  assert.equal(walked.ids.length, SEEDED);
  assert.equal(new Set(walked.ids).size, SEEDED, "an alert appeared twice across the pages");
  assert.deepEqual(walked.ids, seeded.map((row) => row.id), "the walk did not follow newest-first order exactly");
  w.handle.close();
});

test("FP-5: every kind filter walks its own alerts exactly once, in order", async () => {
  const w = world();
  const seeded = seedAlerts(w.handle);
  const kinds: [string, string[]][] = [
    ["review", ["review_received"]],
    ["commented", ["maintainer_commented"]],
    ["checks", ["ci_failed"]],
    ["stale", ["stale"]],
    ["closed", ["pr_closed"]],
  ];
  for (const [kind, types] of kinds) {
    const expected = seeded.filter((row) => types.includes(row.type)).map((row) => row.id);
    const walked = await walk(w, { limit: 60, kind });
    assert.equal(walked.ids.length, expected.length, `${kind}: walked ${walked.ids.length} of ${expected.length}`);
    assert.equal(new Set(walked.ids).size, walked.ids.length, `${kind}: an alert appeared twice`);
    assert.deepEqual(walked.ids, expected, `${kind}: the walk did not follow the list's order`);
    assert.ok(walked.pages.length > 1, `${kind}: the filter fitted in one page, so paging was not exercised`);
  }
  w.handle.close();
});

test("FP-5: another member's alerts are never on the walk, and a bad cursor is refused", async () => {
  const w = world();
  seedAlerts(w.handle);
  const insert = w.handle.raw.prepare(
    "INSERT INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at) VALUES (?, ?, ?, 'pr-1', ?, ?, ?)",
  );
  insert.run("al-other", B.id, "stale", "k-other", "Another member's alert", "2026-12-14T01:00:00Z");

  const walked = await walk(w, { limit: 200 });
  assert.ok(!walked.ids.includes("al-other"), "another member's alert was on this member's walk");
  assert.equal(walked.ids.length, SEEDED);

  const bad = await call(w, "/api/v1/alerts/history?cursor=not-a-cursor");
  assert.equal(bad.status, 400, "a cursor that is not one was accepted");
  assert.equal(bad.body.error, "invalid_cursor");
  // A date without a time would be compared against the stored ISO strings as text and cover the
  // wrong range: it is refused like any other malformed cursor.
  const dateOnly = await call(w, "/api/v1/alerts/history?cursor=2026-12-14|al-0001");
  assert.equal(dateOnly.status, 400, "a cursor with no time of day was accepted");
  assert.equal(dateOnly.body.error, "invalid_cursor");
  w.handle.close();
});

test("FP-5: each page reports what it showed and how many remain", async () => {
  const w = world();
  seedAlerts(w.handle);
  const page1 = await call(w, "/api/v1/alerts/history?limit=200");
  assert.equal(page1.body.shown, 200);
  assert.equal(page1.body.total_display, "450");
  assert.match(page1.body.note, /^Showing 200 of 450/);
  const page2 = await call(w, `/api/v1/alerts/history?limit=200&cursor=${encodeURIComponent(String(page1.body.next_cursor))}`);
  assert.equal(page2.body.has_more, true);
  const page3 = await call(w, `/api/v1/alerts/history?limit=200&cursor=${encodeURIComponent(String(page2.body.next_cursor))}`);
  assert.equal(page3.body.shown, 50);
  assert.equal(page3.body.has_more, false);
  w.handle.close();
});
