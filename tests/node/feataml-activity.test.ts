import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { counted } from "./count-queries.ts";
import {
  ACTIVITY_PAGE_SIZE,
  EVENT_KINDS,
  activityEventsQuery,
  decodeCursor,
  encodeCursor,
  resolveKinds,
} from "../../src/pod-activity.ts";
import type { Env } from "../../src/env.ts";

/**
 * FEAT-AML, rows AML-1, AML-2, AML-3, AML-4, AML-5 and AML-17 (the Activity half):
 *
 *  - the events route pages a seeded 120-event feed five pages deep, every event exactly once and
 *    in order, under each filter;
 *  - 90 days is a hard edge in both directions;
 *  - a member who does not share appears nowhere, and neither do bots or an author's own review;
 *  - the plan is an index SEARCH per source (never a full scan of pull_requests or pr_events);
 *  - the read costs the same three D1 queries on any page;
 *  - the Activity tab's counts and board agree (open now is the sum of the lanes).
 */

const DAY = 86_400_000;
const ORIGIN = "https://ossledger.test";
const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const ALPHA = { id: "u-alpha", githubId: "2002", login: "alpha" };
const BETA = { id: "u-beta", githubId: "3003", login: "beta" };
const GAMMA = { id: "u-gamma", githubId: "4004", login: "gamma" };
const DELTA = { id: "u-delta", githubId: "5005", login: "delta" };
const OUT = { id: "u-out", githubId: "6006", login: "outsider" };
const POD = "sp-aml";
const REPO = "r-rocket";
const OTHER = "r-other";

const ago = (days: number, hours = 0): string => new Date(Date.now() - days * DAY - hours * 3_600_000).toISOString();

/** Four members sharing (owner, alpha, beta, gamma), one member not sharing (delta), one outsider. */
function fresh(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, ALPHA, BETA, GAMMA, DELTA, OUT]) seedMember(handle, member);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, 'acme', 'rocket', 0)").run(REPO);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, 'acme', 'other', 0)").run(OTHER);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, 'AML Pod', ?, 'AML-CODE', ?)")
    .run(POD, OWNER.id, ago(80));
  for (const member of [OWNER, ALPHA, BETA, GAMMA, DELTA]) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)")
      .run(POD, member.id, member.id === OWNER.id ? "owner" : "member", ago(70));
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, ?)")
      .run(member.id, POD, member.id === DELTA.id ? 0 : 1);
  }
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, ?)")
    .run(POD, REPO, OWNER.id, ago(70));
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, ?)")
    .run(POD, OTHER, OWNER.id, ago(70));
  return handle;
}

interface PrInput {
  id: string;
  userId: string;
  repo?: string;
  number: number;
  title?: string;
  state?: "open" | "closed" | "merged";
  openedAt?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  moveState?: string | null;
  moveReason?: string | null;
  reachedReview?: number;
}

function pr(handle: SqliteDb, input: PrInput): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, closed_at, pr_url, move_state, move_reason, reached_review) " +
        "VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.id,
      input.userId,
      input.repo ?? REPO,
      input.number,
      input.title ?? `Pull request ${input.number}`,
      input.state ?? "open",
      input.openedAt ?? ago(2),
      input.mergedAt ?? null,
      input.closedAt ?? null,
      `https://github.com/acme/rocket/pull/${input.number}`,
      input.moveState ?? null,
      input.moveReason ?? null,
      input.reachedReview ?? 0,
    );
}

function reviewEvent(
  handle: SqliteDb,
  input: { id: string; prId: string; at: string; state?: string; actor?: string; bot?: number },
): void {
  handle.raw
    .prepare(
      "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, at, review_state) VALUES (?, ?, 'reviewed', ?, ?, ?, ?)",
    )
    .run(input.id, input.prId, input.actor ?? "maintainer-ana", input.bot ?? 0, input.at, input.state ?? "approved");
}

async function callEvents(
  handle: SqliteDb,
  query: string,
  as: { id: string } = ALPHA,
  env?: Env,
): Promise<Response> {
  const cookie = await sessionCookie(handle, as.id);
  return worker.fetch(
    new Request(`${ORIGIN}/api/v1/spaces/${POD}/activity/events${query}`, { headers: { cookie } }),
    env ?? m3Env(handle),
  );
}

async function getEvents(handle: SqliteDb, query = "", as: { id: string } = ALPHA): Promise<any> {
  const response = await callEvents(handle, query, as);
  assert.equal(response.status, 200, `events ${query} answered ${response.status}`);
  return response.json();
}

/** Walk every page with the returned cursor and return the pages' events in order. */
async function walk(handle: SqliteDb, query: string): Promise<{ pages: any[][]; totals: number[] }> {
  const pages: any[][] = [];
  const totals: number[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 20; guard += 1) {
    const separator = query === "" ? "?" : `?${query}&`;
    const body = await getEvents(handle, `${separator}before=${encodeURIComponent(cursor ?? "")}`);
    pages.push(body.events);
    totals.push(body.total);
    if (body.has_more !== (body.events.length === ACTIVITY_PAGE_SIZE)) {
      assert.fail(`has_more (${body.has_more}) disagrees with a page of ${body.events.length}`);
    }
    if (!body.has_more) {
      assert.equal(body.next_before, null, "the last page still offers an older cursor");
      break;
    }
    cursor = body.next_before;
    assert.equal(typeof cursor, "string", "a page with more events returned no cursor");
  }
  return { pages, totals };
}

test("AML-4: 120 events, five pages, every event exactly once, in order, under each filter", async () => {
  const handle = fresh();
  // 120 opened pull requests over 70 days: alpha 60 (rocket), beta 60 (half rocket, half other).
  for (let index = 0; index < 120; index += 1) {
    const byAlpha = index % 2 === 0;
    const userId = byAlpha ? ALPHA.id : BETA.id;
    const repo = byAlpha ? REPO : index % 4 === 1 ? REPO : OTHER;
    pr(handle, {
      id: `pr-${String(index).padStart(3, "0")}`,
      userId,
      repo,
      number: index + 1,
      openedAt: ago(1 + (index * 0.57) % 70, index % 11),
    });
  }

  const all = await getEvents(handle);
  assert.equal(all.total, 120, "the count over the 90 days is not 120");
  assert.equal(all.events.length, 25, "page 1 did not hold 25 rows");
  assert.equal(all.events.length, ACTIVITY_PAGE_SIZE);
  assert.equal(all.has_more, true);

  const walked = await walk(handle, "");
  assert.equal(walked.pages.length, 5, "120 events at 25 a page is not five pages");
  assert.deepEqual(walked.pages.map((page) => page.length), [25, 25, 25, 25, 20], "the pages are not 25/25/25/25/20");
  assert.deepEqual(walked.totals, [120, 120, 120, 120, 120], "the count changed between pages");
  const ids = walked.pages.flat().map((event) => event.id);
  assert.equal(ids.length, 120);
  assert.equal(new Set(ids).size, 120, "an event appeared twice");
  assert.equal(new Set(ids).size, all.total, "the events walked do not equal the count");
  // Newest first, and none out of order.
  const times = walked.pages.flat().map((event) => event.at);
  assert.deepEqual(times, [...times].sort().reverse(), "the feed is not newest first");
  assert.ok(walked.pages.flat().every((event) => event.kind === "opened"));

  // Under each filter: member, project, kinds.
  const alpha = await walk(handle, "member=alpha");
  assert.deepEqual(alpha.totals[0], 60, "member=alpha total is not 60");
  assert.deepEqual(alpha.pages.map((page) => page.length), [25, 25, 10]);
  assert.ok(alpha.pages.flat().every((event) => event.login === "alpha"), "member=alpha returned another member");
  assert.equal(new Set(alpha.pages.flat().map((event) => event.id)).size, 60);

  const other = await walk(handle, "project=acme/other");
  assert.equal(other.totals[0], 30, "project=acme/other total is not 30");
  assert.deepEqual(other.pages.map((page) => page.length), [25, 5]);
  assert.ok(other.pages.flat().every((event) => event.repo === "acme/other"), "the project filter leaked another repo");

  const work = await walk(handle, "kinds=work");
  assert.equal(work.totals[0], 120, "the work kinds chip lost events");
  const claims = await getEvents(handle, "?kinds=claims");
  assert.equal(claims.total, 0, "the claims chip returned events");
  assert.deepEqual(claims.events, []);
  assert.equal(claims.has_more, false);
  handle.close();
});

test("AML-4: events sharing one timestamp are neither skipped nor repeated across a page boundary", async () => {
  const handle = fresh();
  // 15 moments, two pull requests each, opened at the same instant: 30 events. With 25 a page the
  // boundary lands inside a tied pair, which is where a cursor that compares the id the wrong way
  // would skip one and repeat another.
  for (let index = 0; index < 15; index += 1) {
    const at = ago(2 + index * 2);
    for (const suffix of ["a", "b"]) {
      pr(handle, { id: `pr-tie-${String(index).padStart(2, "0")}-${suffix}`, userId: ALPHA.id, number: 500 + index * 2 + (suffix === "a" ? 0 : 1), openedAt: at });
    }
  }
  const walked = await walk(handle, "");
  assert.equal(walked.pages.length, 2, "30 events at 25 a page is not two pages");
  const ids = walked.pages.flat().map((event) => event.id);
  assert.equal(ids.length, 30, `an event sharing a timestamp was skipped or repeated: ${ids.length} events`);
  assert.equal(new Set(ids).size, 30, "an event sharing a timestamp was skipped or repeated: a duplicate id");
  for (let index = 1; index < ids.length; index += 1) {
    const previous = walked.pages.flat()[index - 1];
    const current = walked.pages.flat()[index];
    const order = String(previous?.at).localeCompare(String(current?.at)) || String(previous?.id).localeCompare(String(current?.id));
    assert.ok(order >= 0, "the order is not (time, id) descending across the boundary");
  }
  handle.close();
});

test("AML-4: the 90-day edge holds in both directions", async () => {
  const handle = fresh();
  pr(handle, { id: "pr-inside", userId: ALPHA.id, number: 1, openedAt: ago(89, 23) });
  pr(handle, { id: "pr-edge", userId: ALPHA.id, number: 2, openedAt: ago(90, 0.5) });
  pr(handle, { id: "pr-old", userId: ALPHA.id, number: 3, openedAt: ago(91) });
  pr(handle, { id: "pr-older", userId: ALPHA.id, number: 4, openedAt: ago(120) });

  const body = await getEvents(handle);
  const ids = body.events.map((event: { id: string }) => event.id);
  assert.deepEqual(ids, ["pr-opened:pr-inside"], `events outside 90 days or inside it were wrong: ${ids.join(", ")}`);
  assert.equal(body.total, 1, "the count includes events past 90 days");
  assert.equal(body.window_days, 90);
  assert.equal(body.has_more, false);
  handle.close();
});

test("AML-5: a member who does not share is absent, bots are absent, and all eight kinds appear", async () => {
  const handle = fresh();
  const turnTakenAt = ago(4.5);
  // A merge in someone else's repo first try, a merge in the author's own repo, a close.
  pr(handle, { id: "pr-open", userId: ALPHA.id, number: 10, openedAt: ago(2), moveState: "their_move", moveReason: "awaiting_review_after_push" });
  pr(handle, {
    id: "pr-merged",
    userId: ALPHA.id,
    repo: OTHER,
    number: 11,
    title: "Fix the parser",
    state: "merged",
    openedAt: ago(5),
    mergedAt: ago(1),
    reachedReview: 1,
  });
  pr(handle, {
    id: "pr-closed",
    userId: ALPHA.id,
    number: 12,
    state: "closed",
    openedAt: ago(6),
    closedAt: ago(3),
  });
  // An own-repo merge: merged into a repo alpha owns.
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-alpha', 'alpha', 'tools', 0)").run();
  pr(handle, {
    id: "pr-own",
    userId: ALPHA.id,
    repo: "r-alpha",
    number: 13,
    state: "merged",
    openedAt: ago(7),
    mergedAt: ago(4),
    reachedReview: 1,
  });
  reviewEvent(handle, { id: "ev-approved", prId: "pr-merged", at: ago(2), state: "approved" });
  reviewEvent(handle, { id: "ev-changes", prId: "pr-open", at: ago(1.5), state: "changes_requested" });
  reviewEvent(handle, { id: "ev-bot", prId: "pr-open", at: ago(1.2), state: "approved", actor: "dependabot[bot]", bot: 1 });
  reviewEvent(handle, { id: "ev-self", prId: "pr-open", at: ago(1.1), state: "approved", actor: "alpha" });

  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, 40, 'A task', '[]', 'u', ?)")
    .run(REPO, ago(4));
  handle.raw
    .prepare("INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, claimed_at, updated_at) VALUES ('cl-a', ?, ?, 40, ?, 'claimed', ?, ?)")
    .run(POD, REPO, ALPHA.id, ago(4), ago(4));
  handle.raw
    .prepare("INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, offered_at, deadline_at) VALUES ('turn-a', ?, ?, ?, 'completed', ?, ?)")
    .run(POD, REPO, ALPHA.id, ago(5), ago(-2));
  handle.raw
    .prepare("INSERT INTO rotation_turn_extra (turn_id, space_id, accepted_at) VALUES ('turn-a', ?, ?)")
    .run(POD, turnTakenAt);
  handle.raw
    .prepare(
      "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, state, reviewer_id, requested_at, lapse_at, taken_at, done_at) " +
        "VALUES ('req-a', ?, 'pr-open', ?, 'done', ?, ?, ?, ?, ?)",
    )
    .run(POD, ALPHA.id, GAMMA.id, ago(3), ago(-4), ago(2), ago(1));

  // Delta does not share: their pull request, claim and turn must appear nowhere.
  pr(handle, { id: "pr-delta", userId: DELTA.id, number: 20, title: "Delta private work", openedAt: ago(1) });
  handle.raw
    .prepare("INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, claimed_at, updated_at) VALUES ('cl-d', ?, ?, 41, ?, 'claimed', ?, ?)")
    .run(POD, REPO, DELTA.id, ago(1), ago(1));
  handle.raw
    .prepare("INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, offered_at, deadline_at) VALUES ('turn-d', ?, ?, ?, 'accepted', ?, ?)")
    .run(POD, REPO, DELTA.id, ago(1), ago(-2));

  const body = await getEvents(handle);
  const kinds = new Set(body.events.map((event: { kind: string }) => event.kind));
  for (const kind of EVENT_KINDS) assert.ok(kinds.has(kind), `the timeline is missing the ${kind} kind`);
  const ids = body.events.map((event: { id: string }) => event.id);
  assert.equal(ids.includes("ev:ev-bot"), false, "a bot's review is in the timeline");
  assert.equal(ids.includes("ev:ev-self"), false, "the author's own review is in the timeline");
  assert.equal(JSON.stringify(body).includes("delta"), false, "a member who does not share is named in the timeline");
  assert.equal(JSON.stringify(body).includes("Delta private work"), false, "a member who does not share has work in the timeline");

  const merged = body.events.find((event: { id: string }) => event.id === "pr-merged:pr-merged");
  assert.equal(merged.first_time, true, "a first-try merge in someone else's repo is not marked");
  assert.equal(merged.own_repo, false);
  const own = body.events.find((event: { id: string }) => event.id === "pr-merged:pr-own");
  assert.equal(own.own_repo, true, "an own-repo merge is not marked not scored");
  assert.equal(own.first_time, false, "an own-repo merge was marked a first-try pass");
  const turn = body.events.find((event: { id: string }) => event.id === "turn:turn-a");
  assert.equal(turn.at, turnTakenAt, "a turn's time is not when it was taken");

  const hidden = await getEvents(handle, "?member=delta");
  assert.equal(hidden.total, 0, "filtering by a member who does not share returned their events");
  assert.deepEqual(hidden.events, []);
  handle.close();
});

test("AML-5: the explain plan is an index search per source, never a full scan of pull_requests or pr_events", () => {
  const handle = fresh();
  const windowEnd = new Date().toISOString();
  const windowStart = new Date(Date.now() - 90 * DAY).toISOString();
  for (const limit of [ACTIVITY_PAGE_SIZE + 1, undefined]) {
    const query = activityEventsQuery({
      spaceId: POD,
      windowStart,
      windowEnd,
      filters: { kinds: [...EVENT_KINDS], member: null, project: null },
      cursor: limit === undefined ? null : { at: windowEnd, id: "zzz" },
      limit,
    });
    const plan = handle.raw
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...(query.params as never[])) as { detail: string }[];
    const detail = plan.map((row) => String(row.detail)).join("\n");
    assert.doesNotMatch(detail, /SCAN\s+pull_requests/i, `pull_requests is full-scanned:\n${detail}`);
    assert.doesNotMatch(detail, /SCAN\s+pr_events/i, `pr_events is full-scanned:\n${detail}`);
    // Every source is reached through an index: pull requests by member, pr_events by pull request
    // and time, and the three lane indexes for claims, turns and pod reviews.
    assert.match(detail, /SEARCH p USING INDEX idx_pull_requests_/, `pull requests are not an index search:\n${detail}`);
    assert.match(detail, /SEARCH e USING INDEX idx_pr_events_pr/, `pr_events are not an index search:\n${detail}`);
    assert.match(detail, /idx_claims_space_claimed/);
    assert.match(detail, /idx_rotation_turns_space_offered/);
    assert.match(detail, /idx_pod_review_requests_space_done/);
  }
  handle.close();
});

test("AML-5: the query count per page is pinned at 3, on page 1 and page 2 alike", async () => {
  const handle = fresh();
  for (let index = 0; index < 60; index += 1) {
    pr(handle, { id: `pr-q-${index}`, userId: ALPHA.id, number: index + 1, openedAt: ago(1 + index * 0.5) });
  }
  const { spacesActivityEvents } = await import("../../src/pod-activity.ts");
  const counter = counted(handle);
  const env: Env = { ...m3Env(handle), DB: counter.db };
  const now = new Date().toISOString();
  const makeCtx = (query: string): import("../../src/routes.ts").RouteContext =>
    ({
      request: new Request(`${ORIGIN}/api/v1/spaces/${POD}/activity/events${query}`),
      env,
      url: new URL(`${ORIGIN}/api/v1/spaces/${POD}/activity/events${query}`),
      member: ALPHA,
      caller: { kind: "session" },
      params: { id: POD },
      now,
    }) as unknown as import("../../src/routes.ts").RouteContext;

  const first = await spacesActivityEvents(makeCtx(""));
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as { next_before: string };
  assert.equal(counter.queries(), 3, "page 1 is not the pod lookup, the page and the count");

  counter.reset();
  const second = await spacesActivityEvents(makeCtx(`?before=${encodeURIComponent(firstBody.next_before)}`));
  assert.equal(second.status, 200);
  assert.equal(counter.queries(), 3, "page 2 costs a different number of queries from page 1");
  handle.close();
});

test("AML-5: the route is members only and refuses a cursor with no time of day", async () => {
  const handle = fresh();
  const outsider = await callEvents(handle, "", OUT);
  assert.equal(outsider.status, 404);
  assert.deepEqual(await outsider.json(), { error: "not_found" });

  const bad = await callEvents(handle, "?before=2026-12-15");
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { error: string }).error, "invalid_cursor");
  assert.equal(decodeCursor("2026-12-15|pr-opened:x"), null, "a cursor with no time of day was accepted");
  assert.deepEqual(decodeCursor(encodeCursor("2026-12-15T10:00:00.000Z", "pr-opened:x")), {
    at: "2026-12-15T10:00:00.000Z",
    id: "pr-opened:x",
  });
  handle.close();
});

test("AML-1, AML-2: the four counts add up to the board, with a lane per sharing member and cards with whose move", async () => {
  const handle = fresh();
  // alpha: one stuck (20 days, your move) and one in review; beta: one waiting; gamma: nothing.
  pr(handle, { id: "pr-a1", userId: ALPHA.id, number: 1, openedAt: ago(20), moveState: "your_move", moveReason: "conflicts_with_base" });
  pr(handle, { id: "pr-a2", userId: ALPHA.id, number: 2, openedAt: ago(2), moveState: "their_move", moveReason: "awaiting_verdict" });
  pr(handle, { id: "pr-b1", userId: BETA.id, number: 3, openedAt: ago(1), moveState: "their_move", moveReason: "awaiting_first_response" });
  pr(handle, { id: "pr-m1", userId: BETA.id, number: 4, state: "merged", openedAt: ago(4), mergedAt: ago(2) });
  // delta does not share: their open pull request is on no lane.
  pr(handle, { id: "pr-d1", userId: DELTA.id, number: 5, openedAt: ago(1) });

  const cookie = await sessionCookie(handle, ALPHA.id);
  const response = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/spaces/${POD}/activity`, { headers: { cookie } }),
    m3Env(handle),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as any;

  assert.equal(body.counts.open_now, 3, "open now is not the three open pull requests");
  assert.equal(body.counts.waiting, 1);
  assert.equal(body.counts.author_move, 1);
  assert.equal(body.counts.merged_7d, 1, "merged in the last 7 days is wrong");
  const lanes = body.board.members as any[];
  assert.deepEqual(lanes.map((lane) => lane.login).sort(), ["alpha", "beta", "gamma", "owner"], "a lane per sharing member only");
  assert.equal(JSON.stringify(body.board).includes("delta"), false, "a member who does not share has a lane");
  assert.equal(lanes.reduce((sum, lane) => sum + lane.open, 0), body.counts.open_now, "open now is not the sum of the lanes");
  assert.equal(lanes.find((lane) => lane.login === "gamma").cards.length, 0, "a member with nothing open has no empty lane");
  assert.equal(lanes.find((lane) => lane.login === "alpha").you, true, "the caller's lane is not marked you");
  assert.equal(lanes.find((lane) => lane.login === "beta").you, false);

  const alphaCards = lanes.find((lane) => lane.login === "alpha").cards as any[];
  assert.equal(alphaCards[0].id, "pr-a1", "the oldest open pull request is not the first card");
  assert.equal(alphaCards[0].move, "your_move");
  assert.equal(alphaCards[0].stuck, true, "a 20-day-old pull request is not flagged stuck");
  assert.equal(alphaCards[0].days_open, 20);
  assert.equal(alphaCards[0].number, 1);
  assert.equal(alphaCards[0].repo, "acme/rocket");
  assert.equal(alphaCards[0].title, "Pull request 1");
  assert.equal(alphaCards[1].move, "review", "awaiting_verdict is not in review");
  assert.equal(lanes.find((lane) => lane.login === "beta").cards[0].move, "waiting");

  assert.equal(body.fortnight.length, 14, "the fortnight chart is not fourteen days");
  assert.equal(body.fortnight[13].at, new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate())).toISOString());
  assert.equal(body.fortnight.reduce((sum: number, day: any) => sum + day.merged, 0) >= 1, true, "the fortnight has no merged bar");
  assert.equal(body.projects.length, 2, "the project filter list is not the pod's two repositories");
  assert.equal(body.projects[0].slot, 1);
  handle.close();
});

test("AML-1: the counts stay the board's under the legacy ?member= link", async () => {
  const handle = fresh();
  pr(handle, { id: "pr-a1", userId: ALPHA.id, number: 1, openedAt: ago(20), moveState: "your_move", moveReason: "conflicts_with_base" });
  pr(handle, { id: "pr-a2", userId: ALPHA.id, number: 2, openedAt: ago(2), moveState: "their_move", moveReason: "awaiting_verdict" });
  pr(handle, { id: "pr-b1", userId: BETA.id, number: 3, openedAt: ago(1), moveState: "their_move", moveReason: "awaiting_first_response" });
  const cookie = await sessionCookie(handle, ALPHA.id);
  const response = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/spaces/${POD}/activity?member=alpha`, { headers: { cookie } }),
    m3Env(handle),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as any;
  assert.deepEqual(body.board.members.map((member: any) => member.login), ["alpha"], "the filtered board still names another member");
  const lanesOpen = body.board.members.reduce((sum: number, lane: any) => sum + lane.open, 0);
  assert.equal(body.counts.open_now, lanesOpen, "open now is not the sum of the lanes under the ?member= link");
  assert.equal(body.counts.open_now, 2);
  assert.equal(body.counts.waiting, 0, "the waiting count is not scoped to the member");
  assert.equal(body.counts.author_move, 1);
  handle.close();
});

test("AML-5: a filter naming no kind matches nothing, and its query is still valid SQL", () => {
  const handle = fresh();
  const query = activityEventsQuery({
    spaceId: POD,
    windowStart: new Date(Date.now() - 90 * DAY).toISOString(),
    windowEnd: new Date().toISOString(),
    filters: { kinds: [], member: null, project: null },
    limit: 26,
  });
  const rows = handle.raw.prepare(query.sql).all(...(query.params as never[]));
  assert.equal(rows.length, 0, "a query with no kinds returned rows");
  handle.close();
});

test("AML-5: resolveKinds reads the chip groups and single kinds, and nothing else", () => {
  assert.deepEqual(resolveKinds(null), [...EVENT_KINDS]);
  assert.deepEqual(resolveKinds("claims"), ["claim"]);
  assert.deepEqual(resolveKinds("turns,work"), ["opened", "merged", "closed", "changes", "review", "turn"]);
  assert.deepEqual(resolveKinds("made-up"), []);
});
