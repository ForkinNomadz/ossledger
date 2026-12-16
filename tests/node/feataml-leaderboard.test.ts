import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env } from "./m3-helpers.ts";
import { counted } from "./count-queries.ts";
import { isoWeek, spacesLeaderboard } from "../../src/spaces.ts";
import type { Env } from "../../src/env.ts";
import type { RouteContext } from "../../src/routes.ts";

/**
 * FEAT-AML, rows AML-10 to AML-13 and AML-17 (the Leaderboard half):
 *
 *  - the live strip on a Monday (day 1 of 7, nobody on the board yet);
 *  - nine weeks from the frozen snapshots plus this week's live score, a week before the pod
 *    existed absent;
 *  - equal points share a rank and are ordered by name, so no two lines stack;
 *  - weeks won (frozen weeks only, ties count), best week and the current streak from seeded
 *    snapshots;
 *  - the read is five D1 queries at twenty sharing members.
 */

const DAY = 86_400_000;
const ORIGIN = "https://ossledger.test";
const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const ALPHA = { id: "u-alpha", githubId: "2002", login: "alpha" };
const BETA = { id: "u-beta", githubId: "3003", login: "beta" };
const GAMMA = { id: "u-gamma", githubId: "4004", login: "gamma" };
const POD = "sp-lb";

const MONDAY = "2026-12-14T09:00:00.000Z"; // day 1 of 7

function fresh(input: { created?: string; members?: { id: string; githubId: string; login: string }[] } = {}): SqliteDb {
  const handle = sqliteDb();
  const members = input.members ?? [OWNER, ALPHA, BETA, GAMMA];
  for (const member of members) seedMember(handle, member);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, 'Season Pod', ?, 'LB-CODE', ?)")
    .run(POD, members[0]?.id ?? OWNER.id, input.created ?? "2026-10-01T00:00:00Z");
  for (const member of members) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)")
      .run(POD, member.id, member.id === (members[0]?.id ?? OWNER.id) ? "owner" : "member", "2026-10-01T00:00:00Z");
    handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, POD);
  }
  return handle;
}

function merged(handle: SqliteDb, input: { id: string; userId: string; number: number; mergedAt: string; title?: string }): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url) " +
        "VALUES (?, ?, 'r-1', ?, ?, 'merged', 1, ?, ?, 'x')",
    )
    .run(input.id, input.userId, input.number, input.title ?? `Change ${input.number}`, input.mergedAt, input.mergedAt);
}

/** The key of the week `back` weeks before the one containing `nowIso`. */
function weekKey(nowIso: string, back: number): string {
  return isoWeek(new Date(Date.parse(nowIso) - back * 7 * DAY).toISOString()).key;
}

function snapshot(handle: SqliteDb, week: string, memberId: string, score: number, frozen = 1): void {
  handle.raw
    .prepare(
      "INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(POD, week, memberId, score, "2026-12-14T02:00:00.000Z", frozen);
}

function ctxFor(handle: SqliteDb, now = MONDAY, as = OWNER, env?: Env): RouteContext {
  return {
    request: new Request(`${ORIGIN}/api/v1/spaces/${POD}/leaderboard`),
    env: env ?? m3Env(handle),
    url: new URL(`${ORIGIN}/api/v1/spaces/${POD}/leaderboard`),
    member: as,
    caller: { kind: "session" },
    params: { id: POD },
    now,
  } as unknown as RouteContext;
}

async function read(handle: SqliteDb, now = MONDAY): Promise<any> {
  const response = await spacesLeaderboard(ctxFor(handle, now));
  assert.equal(response.status, 200);
  return response.json();
}

test("AML-10: the live strip on a Monday is one strip, day 1 of 7, nobody on the board", async () => {
  const handle = fresh();
  // Four frozen weeks of history, nothing merged this week.
  for (const back of [4, 3, 2, 1]) {
    snapshot(handle, weekKey(MONDAY, back), ALPHA.id, back === 1 ? 3 : 0);
    snapshot(handle, weekKey(MONDAY, back), BETA.id, 0);
    snapshot(handle, weekKey(MONDAY, back), GAMMA.id, 0);
    snapshot(handle, weekKey(MONDAY, back), OWNER.id, 0);
  }
  const body = await read(handle);
  assert.equal(body.day_of_week, 1, "Monday is not day 1 of 7");
  assert.equal(body.days_in_week, 7);
  assert.equal(body.season.on_board, 0, "somebody is on the board on a quiet Monday");
  assert.ok(body.rows.every((row: any) => row.score === 0), "a Monday score is not zero");
  assert.deepEqual(body.rows.map((row: any) => row.login), ["alpha", "beta", "gamma", "owner"], "ties are not in name order");
  assert.equal(body.season.weeks.length, 9, "the season is not nine weeks");
  const live = body.season.chart[body.season.chart.length - 1];
  assert.equal(live.live, true);
  assert.equal(live.label, "This week");
  assert.ok(live.rows.every((row: any) => row.score === 0));
  handle.close();
});

test("AML-11: ties share a rank and are ordered by name; this week is first but is never a weeks-won week", async () => {
  const handle = fresh();
  // gamma: two merges this week (6); alpha and beta: one each (3, tied second).
  merged(handle, { id: "g1", userId: GAMMA.id, number: 1, mergedAt: "2026-12-14T08:00:00.000Z", title: "Fix the parser" });
  merged(handle, { id: "g2", userId: GAMMA.id, number: 2, mergedAt: "2026-12-14T08:30:00.000Z", title: "Add a glossary page" });
  merged(handle, { id: "a1", userId: ALPHA.id, number: 3, mergedAt: "2026-12-14T07:00:00.000Z", title: "Speed up cold start" });
  merged(handle, { id: "b1", userId: BETA.id, number: 4, mergedAt: "2026-12-14T07:30:00.000Z", title: "Tighten the retry loop" });
  // Last frozen week: alpha and beta tied first (3 each).
  snapshot(handle, weekKey(MONDAY, 1), ALPHA.id, 3);
  snapshot(handle, weekKey(MONDAY, 1), BETA.id, 3);
  snapshot(handle, weekKey(MONDAY, 1), GAMMA.id, 0);
  snapshot(handle, weekKey(MONDAY, 1), OWNER.id, 0);

  const body = await read(handle);
  const live = body.season.chart[body.season.chart.length - 1];
  assert.deepEqual(live.rows.map((row: any) => row.login), ["gamma", "alpha", "beta", "owner"], "the live week is not score-desc then name");
  assert.deepEqual(live.rows.map((row: any) => row.rank), [1, 2, 2, 4], "equal points do not share a rank");
  assert.deepEqual(live.rows.map((row: any) => row.score), [6, 3, 3, 0]);
  // The chart draws each member on its own row: the place is the index, the rank is the shared one.
  assert.equal(new Set(live.rows.map((_: unknown, index: number) => index)).size, 4);

  const frozen = body.season.chart[body.season.chart.length - 2];
  assert.deepEqual(frozen.rows.map((row: any) => row.login), ["alpha", "beta", "gamma", "owner"]);
  assert.deepEqual(frozen.rows.map((row: any) => row.rank), [1, 1, 3, 3], "a tie for first did not share rank 1");

  const gamma = body.season.members.find((member: any) => member.login === "gamma");
  assert.equal(gamma.weeks_won, 0, "weeks won counted this week, which is not frozen yet");
  const alpha = body.season.members.find((member: any) => member.login === "alpha");
  assert.equal(alpha.weeks_won, 1, "a tie for first in a frozen week was not counted");
  const beta = body.season.members.find((member: any) => member.login === "beta");
  assert.equal(beta.weeks_won, 1, "a tie for first in a frozen week was not counted for the second member");
  handle.close();
});

test("AML-12: weeks won, streak and best from seeded snapshots, ties included", async () => {
  const handle = fresh();
  // Frozen weeks, oldest to newest: 0, 3, 0, 0, 5, 0, 3, 6 for alpha.
  const scores: Record<number, [number, number, number]> = {
    8: [0, 0, 0],
    7: [3, 0, 3],
    6: [0, 6, 0],
    5: [0, 0, 0],
    4: [5, 0, 0],
    3: [0, 0, 0],
    2: [3, 3, 0],
    1: [6, 0, 3],
  };
  for (const [backText, [alphaScore, betaScore, gammaScore]] of Object.entries(scores)) {
    const back = Number(backText);
    snapshot(handle, weekKey(MONDAY, back), ALPHA.id, alphaScore);
    snapshot(handle, weekKey(MONDAY, back), BETA.id, betaScore);
    snapshot(handle, weekKey(MONDAY, back), GAMMA.id, gammaScore);
    snapshot(handle, weekKey(MONDAY, back), OWNER.id, 0);
  }

  const body = await read(handle);
  const member = (login: string): any => body.season.members.find((entry: any) => entry.login === login);

  const alpha = member("alpha");
  assert.equal(alpha.total, 17, "alpha's season total is not 17");
  assert.equal(alpha.weeks_won, 4, "alpha's weeks won (ties included) is not 4");
  assert.equal(alpha.best, 6, "alpha's best week is not 6");
  assert.equal(alpha.best_week, body.season.weeks.find((week: any) => week.key === weekKey(MONDAY, 1)).label, "alpha's best week label is wrong");
  assert.equal(alpha.streak, 2, "alpha's current streak is not 2 frozen weeks");
  assert.equal(alpha.cells.length, 9, "a member does not have nine cells");
  assert.equal(alpha.cells[8].live, true);
  assert.equal(alpha.cells[7].won, true);
  assert.equal(alpha.cells[0].score, 0);
  assert.equal(alpha.cells[0].won, false, "a zero week was marked won");

  const beta = member("beta");
  assert.equal(beta.total, 9);
  assert.equal(beta.weeks_won, 2, "beta's weeks won is not 2");
  assert.equal(beta.streak, 0, "beta's current streak should be 0 (last frozen week was a blank)");
  assert.equal(beta.best, 6);

  const gamma = member("gamma");
  assert.equal(gamma.total, 6);
  assert.equal(gamma.weeks_won, 1, "gamma's weeks won is not 1");
  assert.equal(gamma.streak, 1, "gamma's current streak is not 1");
  assert.equal(gamma.best, 3);
  handle.close();
});

test("AML-11: a week the pod did not exist yet is absent, and an older week is kept", async () => {
  const handle = fresh({ created: "2026-12-09T00:00:00Z" });
  const body = await read(handle);
  assert.deepEqual(
    body.season.weeks.map((week: any) => week.key),
    [weekKey(MONDAY, 1), weekKey(MONDAY, 0)],
    "the season included a week before the pod existed",
  );
  assert.equal(body.season.weeks.length, 2);
  handle.close();
});

test("AML-13: the query count at 20 sharing members is pinned at 5", async () => {
  const members: { id: string; githubId: string; login: string }[] = [OWNER, ALPHA, BETA, GAMMA];
  for (let index = members.length; index < 20; index += 1) {
    members.push({ id: `u-lb${index}`, githubId: `80${index}`, login: `member${index}` });
  }
  const handle = fresh({ members });
  for (let back = 1; back <= 8; back += 1) {
    for (const member of members) snapshot(handle, weekKey(MONDAY, back), member.id, back === 1 ? 3 : 0);
  }
  const counter = counted(handle);
  const env: Env = { ...m3Env(handle), DB: counter.db };
  const response = await spacesLeaderboard(ctxFor(handle, MONDAY, OWNER, env));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { rows: unknown[]; season: { members: unknown[] } };
  assert.equal(body.rows.length, 20, "not every sharing member is ranked");
  assert.equal(body.season.members.length, 20, "not every sharing member has a season row");
  // podFor, the member rows, the two live-score queries and the snapshot read: 5.
  assert.equal(counter.queries(), 5, "the leaderboard read is not five queries at twenty sharing members");
  handle.close();
});
