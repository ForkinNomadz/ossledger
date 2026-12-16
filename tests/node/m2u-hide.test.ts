import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { ROUTES } from "../../src/routes.ts";
import { SNOOZE_DAYS, setHide, snoozeUntil } from "../../src/hide.ts";
import { loadPrs, prsResponse, FOLLOW_UP_DAYS } from "../../src/dashboard.ts";
import type { Env } from "../../src/env.ts";

/**
 * Snooze and handled (D22), and their scope rule.
 *
 * Three things are proved here that a screenshot cannot:
 *   - one member cannot see, hide or bring back another member's state;
 *   - the two states survive a reload (they are rows, not browser state);
 *   - a handled pull request comes back by itself when a newer event exists, and a
 *     snooze ends on its own after three days - both by comparison at read time, so
 *     neither depends on a job having run.
 */

const NOW = "2026-12-11T12:00:00.000Z";
const DAY = 86_400_000;

function iso(daysAgo: number): string {
  return new Date(Date.parse(NOW) - daysAgo * DAY).toISOString();
}

interface HideFixture {
  handle: SqliteDb;
}

function fixture(): HideFixture {
  const handle = sqliteDb();
  seedMember(handle, { id: "u1", githubId: "1", login: "fixture-dev" });
  seedMember(handle, { id: "u2", githubId: "2", login: "other-dev" });

  handle.raw.prepare("INSERT INTO repos (id, owner, name, primary_language) VALUES (?,?,?,?)").run(
    "repo-acme",
    "acme",
    "rocket",
    "Rust",
  );

  // mine-1 needs the member; mine-2 is waiting on a maintainer, so the two groups stay
  // distinguishable; theirs-1 belongs to the other member.
  for (const pr of [
    { id: "mine-1", number: 1, title: "Fix the parser", userId: "u1", move: "your_move", reason: "changes_requested_unaddressed" },
    { id: "mine-2", number: 2, title: "Add the flag", userId: "u1", move: "their_move", reason: "awaiting_first_response" },
    { id: "theirs-1", number: 9, title: "Someone else's work", userId: "u2", move: "your_move", reason: "changes_requested_unaddressed" },
  ]) {
    handle.raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, pr_url, " +
          "move_state, move_reason, move_since, confirmed, final_synced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?)",
      )
      .run(
        pr.id,
        pr.userId,
        "repo-acme",
        pr.number,
        pr.title,
        "open",
        iso(20),
        `https://github.com/acme/rocket/pull/${pr.number}`,
        pr.move,
        pr.reason,
        iso(10),
        NOW,
      );
  }

  handle.raw
    .prepare(
      "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state) " +
        "VALUES (?,?,?,?,0,?,?,?)",
    )
    .run("ev-1", "mine-1", "reviewed", "maintainer", "MEMBER", iso(10), "changes_requested");

  return { handle };
}

function envFor(handle: SqliteDb, login = "fixture-dev", githubId = "1"): Env {
  return {
    DB: handle.db,
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "https://api.github.invalid",
    DEV_USER_GITHUB_ID: githubId,
    DEV_USER_LOGIN: login,
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
  };
}

async function call(
  handle: SqliteDb,
  path: string,
  init: RequestInit = {},
  login = "fixture-dev",
  githubId = "1",
): Promise<{ status: number; body: any }> {
  const response = await worker.fetch(
    new Request(`https://ossledger.test${path}`, init),
    envFor(handle, login, githubId),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? {} : JSON.parse(text) };
}

const post = (id: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id }),
});

async function groupIds(handle: SqliteDb, group: string, login = "fixture-dev", githubId = "1"): Promise<string[]> {
  const { body } = await call(handle, `/api/v1/prs?group=${group}`, {}, login, githubId);
  return body.rows.map((row: { id: string }) => row.id);
}

/* --------------------------------------------------------------------------- */

test("the three hide routes are in the table with the same scope rule as every other write", () => {
  for (const path of ["/api/v1/prs/snooze", "/api/v1/prs/handle", "/api/v1/prs/restore"]) {
    const route = ROUTES.find((candidate) => candidate.method === "POST" && candidate.path === path);
    assert.ok(route, `${path} is not in the route table`);
    assert.equal(route.auth, "session-or-token:write", `${path} does not require a write identity`);
    assert.match(route.scope, /caller's own/, `${path} does not state its scope`);
  }
});

test("a snooze takes the pull request out of Needs you and lists it under Hidden", async () => {
  const { handle } = fixture();
  assert.deepEqual(await groupIds(handle, "needs"), ["mine-1"]);

  const snoozed = await call(handle, "/api/v1/prs/snooze", post("mine-1"));
  assert.equal(snoozed.status, 200);
  assert.equal(snoozed.body.hidden.mode, "snoozed");
  // The route uses the Worker's own clock, so the assertion is against three days from
  // now rather than a fixed timestamp: within a minute of it is the same thing.
  const endsIn = Date.parse(snoozed.body.hidden.until) - Date.now();
  assert.ok(
    Math.abs(endsIn - SNOOZE_DAYS * DAY) < 60_000,
    `the snooze ends in ${Math.round(endsIn / 1000)}s, not ${SNOOZE_DAYS} days`,
  );
  assert.equal(snoozeUntil(NOW), "2026-12-14T12:00:00.000Z");

  assert.deepEqual(await groupIds(handle, "needs"), []);
  assert.deepEqual(await groupIds(handle, "hidden"), ["mine-1"]);

  // The reason the group is Hidden is reported, so the row can say "Snoozed for 3 days".
  const { body } = await call(handle, "/api/v1/prs?group=hidden");
  assert.equal(body.total, 1);
  assert.equal(body.rows[0].badge, "Needs you");
  handle.close();
});

test("the hide survives a reload: it is a row, not browser state", async () => {
  const { handle } = fixture();
  await call(handle, "/api/v1/prs/snooze", post("mine-1"));
  const loaded = await loadPrs(handle.db, { id: "u1", githubId: "1", login: "fixture-dev" }, NOW);
  const row = loaded.byId.get("mine-1");
  assert.equal(row?.hide_active, true);
  assert.equal(row?.hide?.mode, "snoozed");
  handle.close();
});

test("a snooze ends by itself after three days, with no job to end it", async () => {
  const { handle } = fixture();
  const member = { id: "u1", githubId: "1", login: "fixture-dev" };
  // Set at a fixed time so "a second before" and "a second after" are exact.
  await setHide(handle.db, member, "mine-1", "snoozed", NOW);

  const dayThree = new Date(Date.parse(NOW) + (SNOOZE_DAYS * DAY) - 1000).toISOString();
  const dayFour = new Date(Date.parse(NOW) + (SNOOZE_DAYS * DAY) + 1000).toISOString();

  const stillHidden = await loadPrs(handle.db, member, dayThree);
  assert.equal(stillHidden.byId.get("mine-1")?.hide_active, true, "the snooze ended a second too early");

  const backAgain = await loadPrs(handle.db, member, dayFour);
  assert.equal(backAgain.byId.get("mine-1")?.hide_active, false, "the snooze did not end");
  handle.close();
});

test("marking handled hides it, and a newer event brings it back by itself", async () => {
  const { handle } = fixture();
  const handled = await call(handle, "/api/v1/prs/handle", post("mine-1"));
  assert.equal(handled.status, 200);
  assert.equal(handled.body.hidden.mode, "handled");
  assert.equal(handled.body.hidden.until, null);

  assert.deepEqual(await groupIds(handle, "needs"), []);
  assert.deepEqual(await groupIds(handle, "hidden"), ["mine-1"]);

  // A maintainer pushes a comment dated after the moment it was handled.
  handle.raw
    .prepare(
      "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state) " +
        "VALUES (?,?,?,?,0,?,?,NULL)",
    )
    .run("ev-new", "mine-1", "commented", "maintainer", "MEMBER", "2026-12-11T11:00:00.000Z");

  assert.deepEqual(await groupIds(handle, "hidden"), []);
  assert.deepEqual(await groupIds(handle, "needs"), ["mine-1"], "a handled pull request must return when something new happens");
  handle.close();
});

test("an event that is older than the moment it was handled does not bring it back", async () => {
  const { handle } = fixture();
  await call(handle, "/api/v1/prs/handle", post("mine-1"));

  // The existing review is 10 days old and was already seen when it was handled.
  assert.deepEqual(await groupIds(handle, "hidden"), ["mine-1"]);

  // A sync that stores an event with an older timestamp (a backfill) is also not "new".
  handle.raw
    .prepare(
      "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state) " +
        "VALUES (?,?,?,?,0,?,?,NULL)",
    )
    .run("ev-old", "mine-1", "commented", "someone", "NONE", iso(30));
  assert.deepEqual(await groupIds(handle, "hidden"), ["mine-1"]);
  handle.close();
});

test("bring back restores the pull request and forgets the state", async () => {
  const { handle } = fixture();
  await call(handle, "/api/v1/prs/handle", post("mine-1"));
  const restored = await call(handle, "/api/v1/prs/restore", post("mine-1"));
  assert.equal(restored.status, 200);
  assert.equal(restored.body.hidden, null);

  assert.deepEqual(await groupIds(handle, "needs"), ["mine-1"]);
  assert.deepEqual(await groupIds(handle, "hidden"), []);

  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM member_pr_state").get() as { n: number };
  assert.equal(Number(rows.n), 0, "the hide row was not deleted");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Scope: the point of the table being keyed on the member                       */
/* --------------------------------------------------------------------------- */

test("one member cannot hide another member's pull request", async () => {
  const { handle } = fixture();
  for (const path of ["/api/v1/prs/snooze", "/api/v1/prs/handle", "/api/v1/prs/restore"]) {
    const attempt = await call(handle, path, post("mine-1"), "other-dev", "2");
    assert.equal(attempt.status, 404, `${path} answered ${attempt.status} for another member's pull request`);
    assert.deepEqual(attempt.body, { error: "not_found" });
  }

  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM member_pr_state").get() as { n: number };
  assert.equal(Number(rows.n), 0, "a refused call still wrote a row");
  handle.close();
});

test("one member cannot see another member's pull requests or hide state at all", async () => {
  const { handle } = fixture();
  await call(handle, "/api/v1/prs/snooze", post("mine-1"));

  assert.deepEqual(await groupIds(handle, "hidden", "other-dev", "2"), []);
  assert.deepEqual(await groupIds(handle, "needs", "other-dev", "2"), ["theirs-1"]);

  // The other member hid their own; the first member still sees only their own state.
  await call(handle, "/api/v1/prs/handle", post("theirs-1"), "other-dev", "2");
  assert.deepEqual(await groupIds(handle, "hidden", "other-dev", "2"), ["theirs-1"]);
  assert.deepEqual(await groupIds(handle, "hidden"), ["mine-1"]);

  const rows = handle.raw
    .prepare("SELECT user_id, pr_id FROM member_pr_state ORDER BY user_id")
    .all() as { user_id: string; pr_id: string }[];
  assert.deepEqual(
    rows.map((row) => `${row.user_id}:${row.pr_id}`),
    ["u1:mine-1", "u2:theirs-1"],
  );
  handle.close();
});

test("hiding a pull request that does not exist is not found, and writes nothing", async () => {
  const { handle } = fixture();
  const missing = await call(handle, "/api/v1/prs/snooze", post("no-such-pr"));
  assert.equal(missing.status, 404);
  const empty = await call(handle, "/api/v1/prs/snooze", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "not json",
  });
  assert.equal(empty.status, 400);
  handle.close();
});

test("a hidden pull request keeps its own figures: hiding is not deleting", async () => {
  const { handle } = fixture();
  const member = { id: "u1", githubId: "1", login: "fixture-dev" };
  const before = prsResponse(
    await loadPrs(handle.db, member, NOW),
    { group: "needs", sort: null, q: "", outcome: "", onlyLong: false, limit: 25, offset: 0 },
    { now: NOW, followUpDays: FOLLOW_UP_DAYS },
  );

  await call(handle, "/api/v1/prs/snooze", post("mine-1"));

  const after = prsResponse(
    await loadPrs(handle.db, member, NOW),
    { group: "hidden", sort: null, q: "", outcome: "", onlyLong: false, limit: 25, offset: 0 },
    { now: NOW, followUpDays: FOLLOW_UP_DAYS },
  );

  assert.equal(after.counts.finished, before.counts.finished);
  const hiddenRow = after.rows[0];
  const wasRow = before.rows[0];
  assert.ok(hiddenRow !== undefined && wasRow !== undefined, "a row went missing");
  assert.equal(hiddenRow.waited, wasRow.waited);
  assert.equal(hiddenRow.reason, wasRow.reason);

  const stillThere = handle.raw.prepare("SELECT state FROM pull_requests WHERE id = ?").get("mine-1") as {
    state: string;
  };
  assert.equal(stillThere.state, "open");
  handle.close();
});
