import test from "node:test";
import assert from "node:assert/strict";

import type { Db, DbStatement } from "../../src/d1.ts";
import { REQUEST_LAPSE_DAYS } from "../../src/reviews-lifecycle.ts";
import { REVIEW_POINTS } from "../../src/credits.ts";
import { sqliteDb, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env } from "./m3-helpers.ts";
import { A, B, C, OWNER, ORIGIN, POD, REPO, bodyOf, call, fresh, ownPr, request, stopSharing } from "./feat2-helpers.ts";

/*
 * FEAT-R, row FR-R12: the figures the peer-review screen draws.
 *
 * The screen is built from one read, so the read has to answer for the whole screen and answer
 * only for what the member may see. Two rules decide every figure here:
 *
 *   - **the seven days run from the ask** (F2-R8): an untaken request past its lapse is closed, not
 *     waiting, and the route works that out from `lapse_at` rather than from a job;
 *   - **a member who does not share is off every count and every list** (F2-R12, AUD-01): their
 *     requests are not the pod's to show, and the pod's totals are not theirs to read.
 *
 * The query count is pinned too: this round adds figures to one read rather than a second request
 * per card, and a pin is what keeps that true.
 */

const DAY = 86_400_000;
const iso = (offsetDays: number): string => new Date(Date.now() + offsetDays * DAY).toISOString();

/**
 * The same counter the nightly-budget test uses: a batch is one D1 query, and everything else is
 * one query per statement, which is what the free plan counts.
 * @param {SqliteDb} handle
 */
function counted(handle: SqliteDb): { db: Db; queries: () => number; reset: () => void } {
  let count = 0;
  const inBatch = new Set<DbStatement>();
  /** @param {DbStatement} statement */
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
    reset: () => {
      count = 0;
    },
  };
}

/** A request row with the times the chart needs, written as the ask, take and finish routes would. */
function seedRequest(
  handle: SqliteDb,
  input: {
    id: string;
    pr: string;
    requester: string;
    state: "open" | "taken" | "done" | "withdrawn" | "lapsed";
    reviewer?: string | null;
    askedDaysAgo: number;
    takenDaysAgo?: number | null;
    doneDaysAgo?: number | null;
    outcome?: string | null;
    spaceId?: string;
  },
): void {
  const asked = new Date(Date.now() - input.askedDaysAgo * DAY).toISOString();
  const lapse = new Date(Date.parse(asked) + REQUEST_LAPSE_DAYS * DAY).toISOString();
  const taken = input.takenDaysAgo === null || input.takenDaysAgo === undefined ? null : new Date(Date.now() - input.takenDaysAgo * DAY).toISOString();
  const done = input.doneDaysAgo === null || input.doneDaysAgo === undefined ? null : new Date(Date.now() - input.doneDaysAgo * DAY).toISOString();
  handle.raw
    .prepare(
      "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at, done_at, outcome, review_url, closed_at) " +
        "VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
    )
    .run(
      input.id,
      input.spaceId ?? POD,
      input.pr,
      input.requester,
      input.state,
      input.reviewer ?? null,
      asked,
      lapse,
      taken,
      done,
      input.outcome ?? null,
      input.state === "done" || input.state === "withdrawn" || input.state === "lapsed" ? done ?? taken ?? asked : null,
    );
}

/** A repository in the pod's list, so the project chart has a row and a colour for it. */
function addRepo(handle: SqliteDb, id: string, owner: string, name: string): void {
  // `fresh()` has already recorded acme/rocket, so the pod's link to it is all that is missing.
  handle.raw.prepare("INSERT OR IGNORE INTO repos (id, owner, name, is_private) VALUES (?, ?, ?, 0)").run(id, owner, name);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
    .run(POD, id, OWNER.id);
}

/** The reviews read, as the member. */
async function read(handle: SqliteDb, as: { id: string }, spaceId = POD): Promise<Record<string, any>> {
  return bodyOf(await call(handle, "GET", `/api/v1/spaces/${spaceId}/reviews`, as));
}

test("FR-R12: the counts are the pod's own numbers, with a lapsed request counted as closed", async () => {
  const handle = fresh();
  addRepo(handle, REPO, "acme", "rocket");
  const openPr = ownPr(handle, B.id, 21);
  const takenPr = ownPr(handle, B.id, 22);
  const donePr = ownPr(handle, C.id, 23);
  const lapsedPr = ownPr(handle, B.id, 24);
  seedRequest(handle, { id: "r-open", pr: openPr, requester: B.id, state: "open", askedDaysAgo: 1 });
  seedRequest(handle, { id: "r-taken", pr: takenPr, requester: B.id, state: "taken", reviewer: A.id, askedDaysAgo: 2, takenDaysAgo: 1 });
  seedRequest(handle, { id: "r-done", pr: donePr, requester: C.id, state: "done", reviewer: A.id, askedDaysAgo: 6, takenDaysAgo: 5, doneDaysAgo: 4, outcome: "Good to go." });
  // Stored as `open`, past its lapse: the read has to work it out from `lapse_at`, not from a job.
  seedRequest(handle, { id: "r-lapsed", pr: lapsedPr, requester: B.id, state: "open", askedDaysAgo: 9 });

  const body = await read(handle, A);
  assert.equal(body.lapse_days, REQUEST_LAPSE_DAYS, "the screen does not get the lapse days from the server");
  assert.equal(body.review_points, REVIEW_POINTS, "the screen does not get the review credits from the server");
  assert.deepEqual(
    body.counts,
    { waiting: 1, in_review: 1, reviewed: 1, closed: 1 },
    `the counts are ${JSON.stringify(body.counts)}`,
  );

  // The pod's repositories, in the pod's own order, so one project has one colour everywhere.
  assert.deepEqual(
    body.projects.map((project: { repo: string }) => project.repo),
    ["acme/rocket"],
    "the project list is not the pod's repositories",
  );
  assert.equal(body.projects[0].slot, 1, "the first repository is not the first colour slot");
  handle.close();
});

test("FR-R12: the weekly figure is seven weeks of the pod's finished reviews, with the viewer's own marked", async () => {
  const handle = fresh();
  // Two finished this week (one by A), one finished 14 days ago (by B), and one 60 days ago.
  seedRequest(handle, { id: "w1", pr: ownPr(handle, B.id, 31), requester: B.id, state: "done", reviewer: A.id, askedDaysAgo: 5, doneDaysAgo: 1 });
  seedRequest(handle, { id: "w2", pr: ownPr(handle, C.id, 32), requester: C.id, state: "done", reviewer: B.id, askedDaysAgo: 5, doneDaysAgo: 2 });
  seedRequest(handle, { id: "w3", pr: ownPr(handle, C.id, 33), requester: C.id, state: "done", reviewer: B.id, askedDaysAgo: 18, doneDaysAgo: 14 });
  seedRequest(handle, { id: "w4", pr: ownPr(handle, C.id, 34), requester: C.id, state: "done", reviewer: B.id, askedDaysAgo: 64, doneDaysAgo: 60 });

  const body = await read(handle, A);
  const weeks: { start: string; pod: number; you: number }[] = body.weekly;
  assert.equal(weeks.length, 7, `the chart has ${weeks.length} weeks; the design draws seven`);
  assert.deepEqual(
    weeks.map((week) => week.start),
    [...weeks.map((week) => week.start)].sort(),
    "the weeks are not oldest first",
  );
  const total = weeks.reduce((sum, week) => sum + week.pod, 0);
  const mine = weeks.reduce((sum, week) => sum + week.you, 0);
  // Three of the four seeded finished reviews are inside the seven weeks the chart draws; the one
  // finished sixty days ago is off its left edge, which is why the number is not four.
  assert.equal(total, 3, `the seven weeks hold ${total} finished reviews; three of the four seeded ones are inside them`);
  assert.equal(mine, 1, `the viewer finished ${mine}; the seed gives them one`);
  // The two finished in the last day or two are in the last one or two buckets (which of them
  // depends on the day of the week the suite runs), and the 60-day one is off the chart.
  const recent = weeks.slice(-2).reduce((sum, week) => sum + week.pod, 0);
  const recentMine = weeks.slice(-2).reduce((sum, week) => sum + week.you, 0);
  assert.equal(recent, 2, `the last two weeks hold ${recent}; two were finished in the last two days`);
  assert.equal(recentMine, 1, "the viewer's own finished review is not marked in its week");
  handle.close();
});

test("FR-R12: the typical wait is the median hours from ask to take over the last 90 days, and null when there is nothing", async () => {
  const handle = fresh();
  assert.equal((await read(handle, A)).typical_wait_hours, null, "an empty pod claims a typical wait");

  // Three takes: 2h, 10h, 24h -> median 10. Plus one 200 days old, which is outside the window.
  seedRequest(handle, { id: "t1", pr: ownPr(handle, B.id, 41), requester: B.id, state: "done", reviewer: C.id, askedDaysAgo: 21, takenDaysAgo: 20.92, doneDaysAgo: 20 });
  seedRequest(handle, { id: "t2", pr: ownPr(handle, B.id, 42), requester: B.id, state: "taken", reviewer: C.id, askedDaysAgo: 30, takenDaysAgo: 29.58 });
  seedRequest(handle, { id: "t3", pr: ownPr(handle, B.id, 43), requester: B.id, state: "done", reviewer: C.id, askedDaysAgo: 40, takenDaysAgo: 39, doneDaysAgo: 38 });
  seedRequest(handle, { id: "t4", pr: ownPr(handle, B.id, 44), requester: B.id, state: "done", reviewer: C.id, askedDaysAgo: 210, takenDaysAgo: 200, doneDaysAgo: 199 });

  const body = await read(handle, A);
  assert.ok(typeof body.typical_wait_hours === "number", "the typical wait is missing");
  assert.ok(
    Math.abs(body.typical_wait_hours - 10) < 0.6,
    `the typical wait is ${body.typical_wait_hours} hours; the seeded takes are 2, 10 and 24 hours`,
  );
  handle.close();
});

test("FR-R12: the viewer's finished reviews as reviewer, newest first, twenty at most", async () => {
  const handle = fresh();
  for (let index = 0; index < 22; index += 1) {
    seedRequest(handle, {
      id: `f-${index}`,
      pr: ownPr(handle, B.id, 100 + index),
      requester: B.id,
      state: "done",
      reviewer: A.id,
      askedDaysAgo: 30 + index,
      doneDaysAgo: 20 + index,
      outcome: `Outcome ${index}`,
    });
  }
  // Somebody else's finished review is not the viewer's to list.
  seedRequest(handle, { id: "not-mine", pr: ownPr(handle, C.id, 200), requester: C.id, state: "done", reviewer: B.id, askedDaysAgo: 4, doneDaysAgo: 1 });

  const body = await read(handle, A);
  assert.equal(body.your_finished.rows.length, 20, `the list carries ${body.your_finished.rows.length} rows; the cap is twenty`);
  assert.equal(body.your_finished.total, 22, "the total is not the number the viewer finished");
  assert.equal(body.your_finished.rows[0].outcome, "Outcome 0", "the list is not newest first");
  assert.ok(
    body.your_finished.rows.every((row: { outcome: string }) => row.outcome !== "not-mine"),
    "another member's finished review is in the viewer's list",
  );
  handle.close();
});

test("FR-R12: what the viewer can ask about is their own open, confirmed pull requests, marked when a live request exists", async () => {
  const handle = fresh();
  const askable = ownPr(handle, A.id, 51);
  const asked = ownPr(handle, A.id, 52);
  const closed = ownPr(handle, A.id, 53, { state: "closed" });
  const unconfirmed = ownPr(handle, A.id, 54, { confirmed: 0 });
  const theirs = ownPr(handle, B.id, 55);
  seedRequest(handle, { id: "live", pr: asked, requester: A.id, state: "taken", reviewer: B.id, askedDaysAgo: 2, takenDaysAgo: 1 });

  const body = await read(handle, A);
  const ids: string[] = body.askable.rows.map((row: { id: string }) => row.id);
  assert.ok(ids.includes(askable), "the viewer's own open pull request is not offered");
  assert.ok(ids.includes(asked), "the pull request with a live request is not offered, so the form cannot say why it cannot be asked");
  for (const absent of [closed, unconfirmed, theirs]) {
    assert.equal(ids.includes(absent), false, `${absent} must not be offered: it is closed, unconfirmed, or somebody else's`);
  }
  const marked = body.askable.rows.find((row: { id: string }) => row.id === asked);
  assert.equal(marked.live_state, "taken", "the live request is not marked on the pull request it belongs to");
  const free = body.askable.rows.find((row: { id: string }) => row.id === askable);
  assert.equal(free.live_state, null, "a pull request with no request is marked as having one");
  handle.close();
});

test("FR-R12 (F2-R12, AUD-01): a member who does not share appears in no list, no count and no figure", async () => {
  const handle = fresh();
  const theirs = ownPr(handle, C.id, 61);
  seedRequest(handle, { id: "c-open", pr: theirs, requester: C.id, state: "open", askedDaysAgo: 1 });
  seedRequest(handle, { id: "c-done", pr: ownPr(handle, C.id, 62), requester: C.id, state: "done", reviewer: OWNER.id, askedDaysAgo: 4, doneDaysAgo: 2 });
  // C is still in the pod, and has turned sharing off: their rows are no longer the pod's to show.
  stopSharing(handle, C.id);

  const body = await read(handle, A);
  assert.equal(body.asked_of_you.total, 0, "a member who does not share is still offered to the pod");
  assert.equal(body.counts.waiting, 0, "the waiting count still counts a member who does not share");
  assert.equal(body.counts.reviewed, 0, "the reviewed count still carries a member who does not share");
  assert.equal(body.weekly.reduce((sum: number, week: { pod: number }) => sum + week.pod, 0), 0, "the weekly chart still counts a member who does not share");
  assert.equal(body.your_finished.rows.length, 0, "a finished review of a member who does not share is listed");
  assert.equal(JSON.stringify(body).includes(C.login), false, "the answer names a member who does not share");

  // The member who stopped sharing is told so, and is offered nothing but their own rows.
  const stopped = await read(handle, C);
  assert.equal(stopped.sharing, false, "the route does not know the member stopped sharing");
  assert.equal(typeof stopped.not_sharing_note, "string", "the page has nothing to say to a member who does not share");
  assert.equal(stopped.asked_of_you.total, 0, "a member who does not share is offered somebody else's request");
  assert.equal(stopped.allowance, undefined);

  // ...and while C shared, the same seed was visible: the test is not passing on an empty pod.
  stopSharing(handle, C.id, POD);
  handle.raw.prepare("UPDATE sharing_prefs SET share_activity = 1 WHERE user_id = ? AND space_id = ?").run(C.id, POD);
  const sharer = await read(handle, A);
  assert.equal(sharer.asked_of_you.total, 1, "the member who shares lost the request too");
  handle.close();
});

test("FR-R12: the whole read is a fixed number of D1 queries, so the screen is one request and not six", async () => {
  const handle = fresh();
  seedRequest(handle, { id: "q-open", pr: ownPr(handle, B.id, 71), requester: B.id, state: "open", askedDaysAgo: 1 });
  seedRequest(handle, { id: "q-done", pr: ownPr(handle, C.id, 72), requester: C.id, state: "done", reviewer: A.id, askedDaysAgo: 4, doneDaysAgo: 2 });
  const counter = counted(handle);
  const response = await call({ ...handle, db: counter.db }, "GET", `/api/v1/spaces/${POD}/reviews`, A);
  assert.equal(response.status, 200);

  // Pinned, not a ceiling: a figure added to the read changes this number, and the person adding
  // it has to say why. Twelve is: the session and the member (2), the pod (1), the sharing choice
  // (1), the two lists (2), the counts over the whole pod (1), the seven weeks and the wait in one
  // read (1), the viewer's finished reviews (a total and its rows, 2), the askable pull requests (1),
  // and the pod's repositories for the project colours (1).
  assert.equal(counter.queries(), 12, `the reviews read makes ${counter.queries()} D1 queries`);
  handle.close();
});

test("FR-R12: a caller who is not in the pod still gets 404, and the new figures leak nothing", async () => {
  const handle = fresh();
  const response = await call(handle, "GET", `/api/v1/spaces/${POD}/reviews`, { id: "u-out" });
  assert.equal(response.status, 404, "an outsider is answered");
  const text = await response.text();
  for (const field of ["counts", "weekly", "typical_wait_hours", "your_finished", "askable"]) {
    assert.equal(text.includes(field), false, `the refusal carries the pod's "${field}"`);
  }
  handle.close();
});
