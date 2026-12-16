import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, C, OWNER, POD, REPO, bodyOf, call, claim, fresh, iso, ownPr, request, stopSharing } from "./feat2-helpers.ts";
import { counted } from "./count-queries.ts";
import { NEVER_COUNTS, POINTS_MAX, POINTS_MIN, REVIEW_POINTS } from "../../src/credits.ts";
import { isoWeek } from "../../src/spaces.ts";
import type { SqliteDb } from "./sqlite-d1.ts";

/**
 * FEAT-CR, row CR-7 (and CR-3, CR-5, CR-6 where the route carries them): what the Credits tab reads.
 *
 * The screen draws a balance, a rank, three sources, eight weeks and the pod's own split, and every
 * one of those is a number the route answers rather than something the browser works out. These
 * tests hold the four things that would be silently wrong: what kind of work an entry is, that a
 * member who does not share is in nothing, that the eight weeks are the ledger's own weeks, and that
 * the read stays a fixed number of queries.
 */

const week = (offsetDays: number): string => isoWeek(iso(offsetDays)).key;

/** One credit entry, written as the ledger would write it. */
function entry(
  handle: SqliteDb,
  input: { id: string; user: string; pr: string; points: number; rounds: number; earned: number; reason?: string; daysAgo?: number; spaceId?: string },
): void {
  handle.raw
    .prepare(
      "INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) " +
        "VALUES (?, ?, ?, ?, 'abc123', ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.id,
      input.spaceId ?? POD,
      input.user,
      input.pr,
      input.points,
      input.rounds,
      input.earned,
      input.reason ?? "earned",
      week(-(input.daysAgo ?? 0)),
      iso(-(input.daysAgo ?? 0)),
    );
}

async function read(handle: SqliteDb, as: { id: string }) {
  const response = await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, as);
  assert.equal(response.status, 200);
  return bodyOf(response);
}

test("CR-7: an entry's kind is decided by the query - a task, a pod review, or a rotation turn", async () => {
  const handle = fresh();
  // A task: a merge in somebody else's repository, with no turn behind it.
  const taskPr = ownPr(handle, B.id, 11, { state: "merged" });
  entry(handle, { id: "c-task", user: A.id, pr: taskPr, points: 5, rounds: 1, earned: 4 });

  // A rotation turn: the same kind of merge, but the pull request is the one the member's turn was
  // claimed against, so it counts as a turn rather than a task (D23: a turn counts through its merge).
  const turnPr = ownPr(handle, A.id, 12, { state: "merged" });
  const claimId = claim(handle, { userId: A.id, issue: 12, state: "merged", prId: turnPr });
  handle.raw
    .prepare(
      "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) " +
        "VALUES ('t-1', ?, ?, ?, 'completed', ?, ?, ?)",
    )
    .run(POD, REPO, A.id, claimId, iso(-20), iso(-13));
  entry(handle, { id: "c-turn", user: A.id, pr: turnPr, points: 6, rounds: 2, earned: 4 });

  // A pod review: recorded in the review requests, never in the ledger.
  const reviewPr = ownPr(handle, C.id, 13);
  request(handle, { id: "rq-1", requester: C.id, prId: reviewPr, state: "done", reviewer: A.id });

  const body = await read(handle, A);
  const kinds = Object.fromEntries((body.entries as Record<string, unknown>[]).map((row) => [row["id"], row["kind"]]));
  assert.equal(kinds["c-task"], "task", "a plain merge was not a task");
  assert.equal(kinds["c-turn"], "turn", "a merged rotation turn was not a turn");
  assert.equal(kinds["rq-1"], "review", "a finished pod review was not a review");

  // The viewer's own split is those three numbers, and they add up to the balance.
  assert.deepEqual(body.sources, { tasks: 4, reviews: REVIEW_POINTS, turns: 4 });
  assert.equal(body.balance, 11, "the balance is not the three sources added up");
  assert.equal(body.sources.tasks + body.sources.reviews + body.sources.turns, body.balance);

  // Every entry carries the week the ledger stored, which is what the chart and the statement group by.
  for (const row of body.entries as Record<string, unknown>[]) {
    assert.match(String(row["week"]), /^\d{4}-W\d{2}$/, `an entry has no week: ${JSON.stringify(row)}`);
    assert.equal(typeof row["at"], "string", "an entry has no date for the statement to show");
    assert.equal(typeof row["reason"], "string", "an entry has no reason code");
  }
  handle.close();
});

test("CR-7: eight weeks, oldest first, the last one this week, each holding what the ledger says", async () => {
  const handle = fresh();
  entry(handle, { id: "w-now", user: A.id, pr: ownPr(handle, B.id, 21, { state: "merged" }), points: 5, rounds: 0, earned: 5, daysAgo: 0 });
  entry(handle, { id: "w-1", user: A.id, pr: ownPr(handle, B.id, 22, { state: "merged" }), points: 3, rounds: 0, earned: 3, daysAgo: 7 });
  entry(handle, { id: "w-2", user: A.id, pr: ownPr(handle, B.id, 23, { state: "merged" }), points: 0, rounds: 0, earned: 0, reason: "no_points", daysAgo: 14 });
  // Outside the window: nineteen weeks back is not in the chart, and must not be silently added to it.
  entry(handle, { id: "w-old", user: A.id, pr: ownPr(handle, B.id, 24, { state: "merged" }), points: 9, rounds: 0, earned: 9, daysAgo: 133 });

  const body = await read(handle, A);
  const weekly = body.weekly as { key: string; label: string; earned: number; zero: number }[];
  assert.equal(weekly.length, 8, "the chart is not eight weeks");
  assert.equal(weekly[7]?.label, "This week", "the last column is not this week");
  assert.equal(weekly[7]?.key, week(0), "the last column is not this week's own key");
  assert.deepEqual(
    weekly.map((column) => column.earned),
    [0, 0, 0, 0, 0, 0, 3, 5],
    "the weeks do not carry the ledger's own numbers, oldest first",
  );
  assert.equal(weekly[5]?.zero, 1, "a week with a zero entry does not say so");
  assert.equal(body.weekly_total, 8, "the eight-week total is not the sum of the columns");
  assert.equal(JSON.stringify(weekly).includes("w-old"), false);

  // Keys are consecutive, so the chart cannot show two of the same week or skip one.
  const keys = weekly.map((column) => column.key);
  assert.deepEqual(keys, keys.slice().sort(), "the weeks are not in order");
  assert.equal(new Set(keys).size, 8, "the chart repeats a week");
  handle.close();
});

test("CR-3, CR-7: the pod's split, the rank, and the members who do not share", async () => {
  const handle = fresh();
  // A earns 9 (task), B earns 4 (task), C earns 3 (review).
  entry(handle, { id: "p-a", user: A.id, pr: ownPr(handle, B.id, 31, { state: "merged" }), points: 9, rounds: 0, earned: 9 });
  entry(handle, { id: "p-b", user: B.id, pr: ownPr(handle, A.id, 32, { state: "merged" }), points: 4, rounds: 0, earned: 4 });
  request(handle, { id: "p-c", requester: B.id, prId: ownPr(handle, B.id, 33), state: "done", reviewer: C.id });

  const body = await read(handle, B);
  assert.equal(body.pod.total, 16, "the pod's total is not every member's total added up");
  assert.deepEqual(body.pod.by_source, { tasks: 13, reviews: 3, turns: 0 }, "the pod's split by source is wrong");
  assert.equal(body.pod.by_source.tasks + body.pod.by_source.reviews + body.pod.by_source.turns, body.pod.total);

  // One bar per member who shares, biggest first, and the viewer marked. The pod's owner shares
  // here and has earned nothing yet, so they are in the standings with a zero - the mock shows every
  // sharing member, which is what makes "you are third of four" an honest sentence.
  const members = body.pod.members as { login: string; you: boolean; total: number; tasks: number; reviews: number; turns: number }[];
  assert.deepEqual(members.map((member) => member.login), ["alpha", "beta", "gamma", "owner"], "the standings are not the sharing members, biggest first");
  assert.deepEqual(members.map((member) => member.total), [9, 4, 3, 0]);
  assert.equal(members[1]?.you, true, "the viewer is not marked in the standings");
  for (const member of members) assert.equal(member.tasks + member.reviews + member.turns, member.total, `${member.login}'s own three numbers do not add up`);

  // The viewer's rank counts the members who share, and nobody else.
  assert.deepEqual(body.rank, { place: 2, of: 4 });

  // A member who stops sharing leaves every pod figure, including the count of who is missing.
  stopSharing(handle, C.id);
  const after = await read(handle, B);
  assert.deepEqual((after.pod.members as { login: string }[]).map((member) => member.login), ["alpha", "beta", "owner"], "a member who does not share is still in the standings");
  assert.equal(after.pod.total, 13, "the pod's total still carries a member who does not share");
  assert.equal(after.pod.not_sharing, 1, "the count of members who do not share is wrong");
  assert.equal(JSON.stringify(after.pod).includes("gamma"), false, "the pod's figures name a member who does not share");

  // ...and C still sees their own credit: not sharing hides them from the pod, not from themselves.
  const own = await read(handle, C);
  assert.equal(own.balance, REVIEW_POINTS, "a member who does not share lost their own credit");
  assert.equal(own.entries.length, 1);
  handle.close();
});

test("CR-7: a member who does not share sees no other member's figures, and an outsider sees nothing", async () => {
  const handle = fresh();
  entry(handle, { id: "x-a", user: A.id, pr: ownPr(handle, B.id, 41, { state: "merged" }), points: 7, rounds: 0, earned: 7 });
  stopSharing(handle, A.id);

  const mine = await read(handle, A);
  assert.equal(mine.balance, 7, "a member who does not share lost their own balance");
  assert.equal(mine.entries.length, 1, "a member who does not share lost their own entries");
  // Their own figures are theirs; the pod's are the sharing members' business, and a member who has
  // stepped out of sharing is in none of them - not even the totals row they used to appear in.
  assert.equal((mine.pod.members as unknown[]).length, 3, "the pod's roster changed with the caller's own choice");
  assert.equal(mine.totals.length, 0, "a member who does not share is in the pod's totals");
  assert.equal(mine.rank, null, "a member who does not share is ranked among the others");

  const outside = await call(handle, "GET", `/api/v1/spaces/${POD}/credits`, { id: "u-out" });
  assert.equal(outside.status, 404, "an outsider can read a pod's credits");
  handle.close();
});

test("CR-6: the rules the copy states come from the route, not from the page", async () => {
  const handle = fresh();
  const body = await read(handle, A);
  assert.equal(body.rules.points_min, POINTS_MIN);
  assert.equal(body.rules.points_max, POINTS_MAX);
  assert.equal(body.rules.review_points, REVIEW_POINTS);
  assert.equal(body.rules.weeks, 8, "the chart's own length is not stated by the route");
  const reasons = body.rules.never_counts as { code: string; label: string; why: string }[];
  assert.deepEqual(reasons.map((reason) => reason.code), NEVER_COUNTS.map((reason) => reason.code), "the never-counts list is not the server's");
  for (const reason of reasons) {
    assert.ok(reason.label.length > 2 && reason.why.length > 20, `a reason is too thin to read: ${JSON.stringify(reason)}`);
    assert.doesNotMatch(reason.why, /[A-Z]{2,}-\d|D\d\d|AUD-/, `a reason leaks an internal name: ${reason.why}`);
  }
  handle.close();
});

test("CR-7: the credits read is a fixed number of D1 queries", async () => {
  const handle = fresh();
  entry(handle, { id: "q-1", user: A.id, pr: ownPr(handle, B.id, 51, { state: "merged" }), points: 5, rounds: 1, earned: 4 });
  request(handle, { id: "q-2", requester: B.id, prId: ownPr(handle, B.id, 52), state: "done", reviewer: A.id });

  const counter = counted(handle);
  const response = await call({ ...handle, db: counter.db }, "GET", `/api/v1/spaces/${POD}/credits`, A);
  assert.equal(response.status, 200);

  // Pinned, not a ceiling: adding a figure to this read changes the number and whoever adds it has
  // to say why. Eight is: the session and the member (2), the pod and the caller's role (1), the
  // pod's finished reviews (1), the viewer's own entries (1), the sharing members (1), the pod's
  // split by source (1), and the pod's member count for the non-sharing note (1). The eight weeks
  // are bucketed from the entries already read rather than queried again.
  assert.equal(counter.queries(), 8, `the credits read makes ${counter.queries()} D1 queries`);
  handle.close();
});
