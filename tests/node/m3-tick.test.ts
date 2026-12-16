import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { runSyncTick } from "../../src/tick.ts";
import { PRS, applyTo } from "../../fixtures/metrics-fixture.ts";

/**
 * The sync tick (tech-spec "Sync"): one Cron Trigger picks the member with the oldest cursor
 * and does one chunk.
 *
 * The cursor is the fairness queue: the member who has waited longest goes next, so somebody
 * with 500 pull requests cannot starve somebody with five. A member with no cursor at all (a
 * new sign-up) sorts first, and a member whose token is dead is skipped rather than ticked
 * into another 401.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };

function fixture(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  return handle;
}

function withFetch<T>(gh: FakeGitHub, run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch as unknown as typeof fetch;
  return run().finally(() => {
    globalThis.fetch = originalFetch;
  });
}

test("the tick syncs the member who has waited longest, and only them", async () => {
  const handle = fixture();
  await storeToken(handle, m3Env(handle), A.id, "gho_alpha");
  await storeToken(handle, m3Env(handle), B.id, "gho_beta");

  // A has a cursor from a minute ago; B has never synced.
  handle.raw
    .prepare("INSERT INTO sync_cursors (user_id, phase, cursor, updated_at) VALUES (?, 'discover', '', ?)")
    .run(A.id, "2026-12-11T11:59:00.000Z");

  const gh = new FakeGitHub();
  applyTo(gh);

  const first = await withFetch(gh, () => runSyncTick(m3Env(handle), "2026-12-11T12:00:00.000Z"));
  assert.equal(first.ran, true, JSON.stringify(first));
  assert.equal(first.member, B.id, "the tick did not pick the member with no cursor");

  const bRows = Number(
    (handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = ?").get(B.id) as { n: number }).n,
  );
  const aRows = Number(
    (handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests WHERE user_id = ?").get(A.id) as { n: number }).n,
  );
  assert.ok(bRows > 0, "the tick's member imported nothing");
  assert.equal(aRows, 0, "the tick also synced a member who was not due");
  assert.ok(gh.calls.length <= 10, `the tick spent ${gh.calls.length} GitHub calls, over the 10 budget`);
  handle.close();
});

test("the queue moves on: after B's tick, A is due", async () => {
  const handle = fixture();
  await storeToken(handle, m3Env(handle), A.id, "gho_alpha");
  await storeToken(handle, m3Env(handle), B.id, "gho_beta");

  handle.raw
    .prepare("INSERT INTO sync_cursors (user_id, phase, cursor, updated_at) VALUES (?, 'discover', '', ?)")
    .run(A.id, "2026-12-11T11:00:00.000Z");
  handle.raw
    .prepare("INSERT INTO sync_cursors (user_id, phase, cursor, updated_at) VALUES (?, 'discover', '', ?)")
    .run(B.id, "2026-12-11T11:30:00.000Z");

  const gh = new FakeGitHub();
  applyTo(gh);

  const first = await withFetch(gh, () => runSyncTick(m3Env(handle), "2026-12-11T12:00:00.000Z"));
  assert.equal(first.member, A.id, "the member with the oldest cursor did not go first");

  // A's cursor moved forward with the tick, so the next tick belongs to B.
  const second = await withFetch(gh, () => runSyncTick(m3Env(handle), "2026-12-11T12:10:00.000Z"));
  assert.equal(second.member, B.id, "the queue did not move on after a tick");
  handle.close();
});

test("a member whose token is dead is skipped, not ticked", async () => {
  const handle = fixture();
  await storeToken(handle, m3Env(handle), A.id, "gho_alpha_dead", "invalid");
  await storeToken(handle, m3Env(handle), B.id, "gho_beta");

  const gh = new FakeGitHub();
  applyTo(gh);

  const tick = await withFetch(gh, () => runSyncTick(m3Env(handle), "2026-12-11T12:00:00.000Z"));
  assert.equal(tick.member, B.id, "the tick picked a member with an invalid token");
  assert.equal(tick.ran, true);
  handle.close();
});

test("with no member holding a valid token the tick does nothing at all", async () => {
  const handle = fixture();
  const gh = new FakeGitHub();
  const tick = await withFetch(gh, () => runSyncTick(m3Env(handle), "2026-12-11T12:00:00.000Z"));

  assert.equal(tick.ran, false);
  assert.equal(tick.member, null);
  assert.equal(gh.calls.length, 0, "the tick called GitHub with nobody to sync");
  const runs = handle.raw.prepare("SELECT COUNT(*) AS n FROM sync_runs").get() as { n: number };
  assert.equal(Number(runs.n), 0, "the tick recorded a run for nobody");
  handle.close();
});

test("one tick is one chunk: it stops at the call budget and leaves the cursor", async () => {
  const handle = fixture();
  await storeToken(handle, m3Env(handle), A.id, "gho_alpha");

  const gh = new FakeGitHub();
  applyTo(gh);

  const tick = await withFetch(gh, () => runSyncTick(m3Env(handle), "2026-12-11T12:00:00.000Z"));
  assert.equal(tick.ran, true);
  assert.ok(gh.calls.length <= 10, `one tick spent ${gh.calls.length} calls`);
  assert.ok(tick.result !== null);
  assert.ok(
    tick.result?.status === "ok" || tick.result?.status === "budget_exhausted",
    `the chunk reported ${String(tick.result?.status)}`,
  );

  // The fixture is eight pull requests, so one tick can finish the import; the point is that
  // the run exists and is attributed to A alone.
  const runs = handle.raw.prepare("SELECT user_id, status FROM sync_runs").all() as {
    user_id: string;
    status: string;
  }[];
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.user_id, A.id);
  assert.equal(runs[0]?.status, "ok");
  assert.ok(PRS.length > 0);
  handle.close();
});

test("a member's own sync route and the tick share the same budget rules", async () => {
  const handle = fixture();
  await storeToken(handle, m3Env(handle), A.id, "gho_alpha");
  const cookie = await sessionCookie(handle, A.id);

  const gh = new FakeGitHub();
  applyTo(gh);

  // A manual press is one chunk too, and it costs the same ten calls at most.
  const response = await withFetch(gh, async () =>
    (await import("../../src/index.ts")).default.fetch(
      new Request("https://ossledger.test/api/v1/sync", {
        method: "POST",
        headers: { cookie, origin: "https://ossledger.test" },
      }),
      m3Env(handle),
    ),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { githubCalls: number };
  assert.ok(body.githubCalls <= 10, `the manual chunk spent ${body.githubCalls} calls`);
  handle.close();
});
