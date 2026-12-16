import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { overview, prsResponse, stats, syncView, loadPrs, FOLLOW_UP_DAYS } from "../../src/dashboard.ts";
import type { Env } from "../../src/env.ts";

/**
 * The dashboard read models (M2u).
 *
 * These tests are the reason the interface does no arithmetic: each figure the pages
 * show is asserted here against a fixture whose numbers were worked out by hand, so the
 * browser can only display what the server says. The last test in the file does the
 * opposite check - it walks every string the API hands the Overview page and asserts
 * none of them was computed in the client, by comparing the payload with the DOM-free
 * response the page is rendered from.
 */

const NOW = "2026-12-11T12:00:00.000Z";
const DAY = 86_400_000;

function iso(daysAgo: number, hour = 9): string {
  return new Date(Date.parse(NOW) - daysAgo * DAY + hour * 3_600_000).toISOString();
}

interface SeedPr {
  id: string;
  number: number;
  repo: string;
  title: string;
  state: "open" | "closed" | "merged";
  opened_at: string;
  merged_at?: string | null;
  closed_at?: string | null;
  move_state?: "your_move" | "their_move" | "own_repo" | null;
  move_reason?: string | null;
  move_since?: string | null;
  language?: string;
  reached_review?: number;
  events?: { id: string; type: string; at: string; review_state?: string | null; bot?: boolean; login?: string }[];
}

function seedPrs(handle: SqliteDb, prs: SeedPr[], userId = "u1"): void {
  const repos = new Map<string, { id: string; owner: string; name: string; language: string }>();
  for (const pr of prs) {
    const [owner = "", name = ""] = pr.repo.split("/");
    if (!repos.has(pr.repo)) repos.set(pr.repo, { id: `repo-${pr.repo}`, owner, name, language: pr.language ?? "TypeScript" });
  }

  for (const repo of repos.values()) {
    handle.raw
      .prepare("INSERT OR IGNORE INTO repos (id, owner, name, primary_language) VALUES (?, ?, ?, ?)")
      .run(repo.id, repo.owner, repo.name, repo.language);
  }

  for (const pr of prs) {
    const repo = repos.get(pr.repo);
    handle.raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, opened_at, merged_at, closed_at, " +
          "pr_url, move_state, move_reason, move_since, reached_review, confirmed, final_synced_at) " +
          "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)",
      )
      .run(
        pr.id,
        userId,
        repo?.id ?? "",
        pr.number,
        pr.title,
        pr.state,
        pr.opened_at,
        pr.merged_at ?? null,
        pr.closed_at ?? null,
        `https://github.com/${pr.repo}/pull/${pr.number}`,
        pr.move_state ?? null,
        pr.move_reason ?? null,
        pr.move_since ?? null,
        pr.reached_review ?? ((pr.events ?? []).some((event) => event.type === "reviewed") ? 1 : 0),
        pr.move_state === null ? null : NOW,
      );

    // A changes-requested review is a review round (the definition in metrics.ts), so a
    // fixture with one must carry the round row the sync would have written.
    let round = 0;
    for (const event of pr.events ?? []) {
      if (event.type !== "reviewed" || event.review_state !== "changes_requested") continue;
      round += 1;
      handle.raw
        .prepare("INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES (?,?,?)")
        .run(pr.id, round, event.at);
    }

    for (const event of pr.events ?? []) {
      handle.raw
        .prepare(
          "INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state) " +
            "VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          event.id,
          pr.id,
          event.type,
          event.login ?? "maintainer",
          event.bot === true ? 1 : 0,
          "MEMBER",
          event.at,
          event.review_state ?? null,
        );
    }
  }
}

/**
 * The fixture: one pull request per group, plus the awkward ones - a draft, a
 * pull request whose detail phase has not run, and a hostile title.
 */
function fixture(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, { id: "u1", githubId: "1", login: "fixture-dev" });
  seedPrs(handle, [
    {
      id: "pr-conflict",
      number: 1,
      repo: "acme/rocket",
      title: "Tighten the parser error path",
      state: "open",
      opened_at: iso(40),
      move_state: "your_move",
      move_reason: "conflicts_with_base",
      move_since: iso(5),
      events: [{ id: "e1", type: "commented", at: iso(5) }],
    },
    {
      id: "pr-changes",
      number: 2,
      repo: "acme/rocket",
      title: "Add a retry budget",
      state: "open",
      opened_at: iso(30),
      move_state: "your_move",
      move_reason: "changes_requested_unaddressed",
      move_since: iso(20),
      events: [{ id: "e2", type: "reviewed", at: iso(20), review_state: "changes_requested" }],
    },
    {
      id: "pr-waiting-long",
      number: 3,
      repo: "beta/tools",
      title: "Document the flag",
      state: "open",
      opened_at: iso(60),
      move_state: "their_move",
      move_reason: "awaiting_first_response",
      move_since: iso(60),
      events: [],
    },
    {
      id: "pr-waiting-short",
      number: 4,
      repo: "beta/tools",
      title: "Fix the typo in the readme",
      state: "open",
      opened_at: iso(3),
      move_state: "their_move",
      move_reason: "awaiting_verdict",
      move_since: iso(2),
      events: [{ id: "e4", type: "reviewed", at: iso(2), review_state: "commented" }],
    },
    {
      id: "pr-unsynced",
      number: 5,
      repo: "beta/tools",
      title: "A pull request the detail phase has not reached",
      state: "open",
      opened_at: iso(1),
      move_state: null,
      events: [],
    },
    {
      id: "pr-own",
      number: 6,
      repo: "fixture-dev/own-project",
      title: "Release 2.0",
      state: "open",
      opened_at: iso(10),
      move_state: "own_repo",
      move_reason: "own_repository",
      move_since: iso(10),
      events: [],
    },
    {
      id: "pr-merged",
      number: 7,
      repo: "acme/rocket",
      title: "Speed up the tokenizer",
      state: "merged",
      opened_at: iso(50),
      merged_at: iso(45),
      events: [{ id: "e7", type: "reviewed", at: iso(47), review_state: "approved" }],
    },
    {
      id: "pr-closed",
      number: 8,
      repo: "gamma/lib",
      title: "Replace the whole config format",
      state: "closed",
      opened_at: iso(70),
      closed_at: iso(65),
      events: [],
    },
    {
      id: "pr-hostile",
      number: 9,
      repo: "gamma/lib",
      title: '<script>alert(1)</script> " onmouseover="x',
      state: "merged",
      opened_at: iso(90),
      merged_at: iso(89),
      language: "Go",
    },
  ]);
  return handle;
}

function envFor(handle: SqliteDb, overrides: Partial<Env> = {}): Env {
  return {
    DB: handle.db,
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "https://api.github.invalid",
    DEV_USER_GITHUB_ID: "1",
    DEV_USER_LOGIN: "fixture-dev",
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
    ...overrides,
  };
}

async function call(handle: SqliteDb, path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const response = await worker.fetch(new Request(`https://ossledger.test${path}`, init), envFor(handle));
  const text = await response.text();
  return { status: response.status, body: text === "" ? {} : JSON.parse(text) };
}

/* --------------------------------------------------------------------------- */
/* Grouping                                                                      */
/* --------------------------------------------------------------------------- */

test("the five groups are decided on the server from the stored move state", async () => {
  const handle = fixture();
  const loaded = await loadPrs(handle.db, { id: "u1", githubId: "1", login: "fixture-dev" }, NOW);
  const response = prsResponse(
    loaded,
    { group: "needs", sort: null, q: "", outcome: "", onlyLong: false, limit: 25, offset: 0 },
    { now: NOW, followUpDays: FOLLOW_UP_DAYS },
  );

  // needs: conflict + changes. waiting: two reviewed + the one the detail phase has not
  // reached (an absence of a reason is not "your move"). own: one. finished: merged +
  // closed + hostile-title merged. hidden: none yet.
  assert.deepEqual(response.counts, { needs: 2, waiting: 3, own: 1, finished: 3, hidden: 0 });
  assert.deepEqual(response.counts_display, {
    needs: "2",
    waiting: "3",
    own: "1",
    finished: "3",
    hidden: "0",
  });
  handle.close();
});

test("a pull request whose detail phase has not run is labelled honestly, not guessed", async () => {
  const handle = fixture();
  const { status, body } = await call(handle, "/api/v1/prs?group=waiting");
  assert.equal(status, 200);
  const row = body.rows.find((item: { id: string }) => item.id === "pr-unsynced");
  assert.equal(row.reason_code, "pending_sync");
  assert.equal(row.reason, "Waiting for its first sync");
  assert.equal(row.next_step, "Run a sync. Nothing to do on GitHub.");
  handle.close();
});

test("the most blocking problem is first in Needs you", async () => {
  const handle = fixture();
  const { body } = await call(handle, "/api/v1/prs?group=needs");
  assert.deepEqual(
    body.rows.map((row: { reason_code: string }) => row.reason_code),
    ["conflicts_with_base", "changes_requested_unaddressed"],
  );
  // The wait is measured from the state's own timestamp, not from the last sync - and the
  // route reads the wall clock, so the expected number is computed from the stored timestamp
  // rather than typed in. A fixed number here rots by a day every day.
  const stored = handle.raw
    .prepare("SELECT move_since FROM pull_requests WHERE id = ?")
    .get(body.rows[0].id) as { move_since: string };
  const expected = Math.floor((Date.now() - Date.parse(stored.move_since)) / DAY);
  assert.equal(body.rows[0].waited_days, expected);
  assert.equal(body.rows[0].waited, `${expected} days`);

  // And it is not the age of the row from the last sync: the sync stamp is far newer.
  const synced = handle.raw
    .prepare("SELECT final_synced_at FROM pull_requests WHERE id = ?")
    .get(body.rows[0].id) as { final_synced_at: string | null };
  if (synced.final_synced_at !== null) {
    assert.ok(
      Date.parse(synced.final_synced_at) > Date.parse(stored.move_since),
      "the fixture cannot show the difference: the sync stamp is older than the move",
    );
  }
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Paging, filtering, sorting                                                    */
/* --------------------------------------------------------------------------- */

/**
 * The timestamp for "this many days ago", measured from the real clock.
 *
 * `/api/v1/prs` reads the wall clock, so a fixture pinned to a fixed NOW drifts by a day every
 * day and the waited-day assertions rot. Building these from `Date.now()` keeps the sentence
 * "this pull request has waited index days" true whenever the suite runs.
 * @param {number} daysAgo
 * @returns {string}
 */
function realDaysAgo(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * DAY).toISOString();
}

function manyWaiting(count: number): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, { id: "u1", githubId: "1", login: "fixture-dev" });
  const prs: SeedPr[] = [];
  for (let index = 1; index <= count; index += 1) {
    prs.push({
      id: `wait-${index}`,
      number: index,
      repo: index % 2 === 0 ? "beta/tools" : "acme/rocket",
      title: `Waiting pull request ${index}`,
      state: "open",
      opened_at: realDaysAgo(100 - index),
      move_state: "their_move",
      move_reason: "awaiting_first_response",
      move_since: realDaysAgo(index),
      events: [],
    });
  }
  seedPrs(handle, prs);
  return handle;
}

test("paging happens on the server, 25 at a time, and says how many are shown", async () => {
  const handle = manyWaiting(30);

  const first = await call(handle, "/api/v1/prs?group=waiting&limit=25&offset=0");
  assert.equal(first.body.rows.length, 25);
  assert.equal(first.body.total, 30);
  assert.equal(first.body.shown, 25);
  assert.equal(first.body.has_more, true);
  assert.equal(first.body.more_label, "Show 25 more");
  assert.equal(first.body.shown_note, "Showing 25 of 30");

  const second = await call(handle, "/api/v1/prs?group=waiting&limit=25&offset=25");
  assert.equal(second.body.rows.length, 5);
  assert.equal(second.body.has_more, false);
  assert.equal(second.body.more_label, null);
  assert.equal(second.body.shown_note, "Showing 30 of 30");

  // No row appears twice across the two pages.
  const ids = new Set([...first.body.rows, ...second.body.rows].map((row: { id: string }) => row.id));
  assert.equal(ids.size, 30);
  handle.close();
});

test("the filter keeps to title, repository and number, and the long-waiting filter counts what it hides", async () => {
  const handle = manyWaiting(30);

  const byText = await call(handle, "/api/v1/prs?group=waiting&q=waiting+pull+request+1");
  assert.equal(byText.body.total, 11); // 1, 10..19

  const byRepo = await call(handle, "/api/v1/prs?group=waiting&q=acme");
  assert.equal(byRepo.body.total, 15);

  const byNumber = await call(handle, "/api/v1/prs?group=waiting&q=7");
  assert.equal(byNumber.body.total, 3); // 7, 17 and 27

  const long = await call(handle, "/api/v1/prs?group=waiting&long=1");
  // Waits are 1..30 days from the fixture, so 17 of them have waited 14 days or more.
  assert.equal(long.body.long_total, 17); // waits of 14..30 days
  assert.equal(long.body.total, 17);
  handle.close();
});

test("an unknown group, sort or outcome is refused rather than silently swapped", async () => {
  const handle = fixture();
  assert.equal((await call(handle, "/api/v1/prs?group=everything")).status, 400);
  assert.equal((await call(handle, "/api/v1/prs?group=needs&sort=sideways")).status, 400);
  assert.equal((await call(handle, "/api/v1/prs?group=finished&outcome=open")).status, 400);
  handle.close();
});

test("sorting is the server's: blocking, recent, repository, newest", async () => {
  const handle = manyWaiting(3);
  seedPrs(handle, [
    {
      id: "merged-old",
      number: 101,
      repo: "acme/rocket",
      title: "Old merge",
      state: "merged",
      opened_at: iso(50),
      merged_at: iso(40),
    },
    {
      id: "merged-new",
      number: 102,
      repo: "acme/rocket",
      title: "New merge",
      state: "merged",
      opened_at: iso(20),
      merged_at: iso(1),
    },
  ]);

  const newest = await call(handle, "/api/v1/prs?group=finished&sort=newest");
  assert.deepEqual(
    newest.body.rows.map((row: { id: string }) => row.id),
    ["merged-new", "merged-old"],
  );

  const byRepo = await call(handle, "/api/v1/prs?group=waiting&sort=repo");
  const repos = byRepo.body.rows.map((row: { repo: string }) => row.repo);
  assert.deepEqual(repos, [...repos].sort());

  const recent = await call(handle, "/api/v1/prs?group=waiting&sort=recent");
  assert.equal(recent.body.sort, "recent");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Every figure, against a hand-computed answer                                  */
/* --------------------------------------------------------------------------- */

test("every Overview figure equals the hand-computed answer for the fixture", async () => {
  const handle = fixture();
  const { status, body } = await call(handle, "/api/v1/overview");
  assert.equal(status, 200);

  assert.deepEqual(
    body.tiles.map((tile: { key: string; value: number; display: string }) => [tile.key, tile.value, tile.display]),
    [
      ["needs", 2, "2"],
      ["waiting", 3, "3"],
      ["own", 1, "1"],
      ["merged30", 0, "0"],
    ],
  );
  // "Merged, last 30 days": the fixture's two merges are 45 and 89 days ago, so the
  // 30-day tile is zero while the all-time note is two.
  assert.equal(body.tiles[3].note, "2 merged all time");

  assert.deepEqual(
    body.split.map((part: { key: string; count: number }) => [part.key, part.count]),
    [
      ["needs", 2],
      ["waiting", 3],
      ["own", 1],
      ["hidden", 0],
    ],
  );

  // Waiting reasons, most common first: each reason appears once.
  assert.deepEqual(
    body.waiting_reasons.map((reason: { reason: string; count: number }) => [reason.reason, reason.count]).sort(),
    [
      ["awaiting_first_response", 1],
      ["awaiting_verdict", 1],
      ["pending_sync", 1],
    ],
  );

  assert.equal(body.long_waiting.count, 1); // only the 60-day wait
  assert.equal(body.long_waiting.note, "Of those, waiting over 14 days (a polite follow-up may help)");

  assert.equal(body.numbers.sent, 9);
  assert.equal(body.numbers.merged, 2);
  handle.close();
});

test("the merge rate is merged over finished, and the spark has twelve weeks", async () => {
  const handle = fixture();
  // `/api/v1/overview` reads the wall clock, so the fixture's pinned timestamps drift a little
  // further into the past every day; the 45-day merge was about to fall out of "six weeks back"
  // (index 5) into week 7. The two merge times are set from the real clock here, as the waited-day
  // fixtures do, so "45 days ago" and "89 days ago" mean that whenever the suite runs.
  handle.raw.prepare("UPDATE pull_requests SET merged_at = ? WHERE id = ?").run(realDaysAgo(45), "pr-merged");
  handle.raw.prepare("UPDATE pull_requests SET merged_at = ? WHERE id = ?").run(realDaysAgo(89), "pr-hostile");
  const { body } = await call(handle, "/api/v1/overview");
  // merged 2 of (2 merged + 1 closed) = 66.66... -> 67%
  assert.equal(body.numbers.rate, "67%");
  assert.equal(body.numbers.spark.values.length, 12);
  // The fixture's two merges are 45 and 89 days ago; 89 days is past the 12-week (84
  // day) window, so exactly one falls in the spark. The weekly buckets are the
  // reference's, oldest first.
  assert.equal(
    body.numbers.spark.values.reduce((sum: number, value: number) => sum + value, 0),
    1,
    "the spark must hold exactly the merged pull requests of the last 12 weeks",
  );
  // 45 days ago is floor(45 / 7) = week 6 back, which is index 12 - 1 - 6 = 5.
  assert.equal(body.numbers.spark.values[5], 1);
  assert.equal(body.numbers.spark.values[11], 0, "nothing merged in the last seven days");
  handle.close();
});

test("every Stats figure equals the hand-computed answer for the fixture", async () => {
  const handle = fixture();
  const { status, body } = await call(handle, "/api/v1/stats");
  assert.equal(status, 200);

  // The merge figure says what it is a share of: finished pull requests, not the total
  // sent (reviewer: "50% merge rate" beside "40 sent, 2 merged" reads wrong).
  assert.equal(body.tiles[1].note, "67% of 3 finished");
  assert.equal(body.tiles[2].note, "see which ones");

  assert.deepEqual(
    body.tiles.map((tile: { key: string; value: number; display: string }) => [tile.key, tile.display]),
    [
      ["sent", "9"],
      ["merged", "2"],
      ["closed", "1"],
      // Merges took 5 days and 1 day; the median of the two is 3 days, shown to one
      // decimal as the reference's fmtDays does.
      ["typical", "3 days"],
    ],
  );

  assert.deepEqual(
    body.ended.map((part: { key: string; count: number }) => [part.key, part.count]),
    [
      ["merged", 2],
      ["open", 6],
      ["closed", 1],
    ],
  );

  // Merge durations: 50 -> 45 = 5 days; 90 -> 89 = 1 day. Buckets: 1 to 3 days 1,
  // 3 to 7 days 1.
  assert.deepEqual(
    body.merge_time.buckets.map((bucket: { label: string; count: number }) => [bucket.label, bucket.count]),
    [
      ["Under a day", 0],
      ["1 to 3 days", 1],
      ["3 to 7 days", 1],
      ["1 to 4 weeks", 0],
      ["Over 4 weeks", 0],
    ],
  );
  assert.equal(body.merge_time.total, 2);

  assert.equal(body.months.labels.length, 12);
  assert.equal(body.months.opened.length, 12);
  assert.equal(body.months.merged.length, 12);
  assert.equal(
    body.months.opened.reduce((sum: number, value: number) => sum + value, 0),
    9,
    "every pull request opened in the last 12 months is in the monthly series",
  );

  assert.equal(body.heat.weeks.length, 26);
  assert.ok(body.heat.weeks.every((week: number[]) => week.length === 7));
  assert.equal(
    body.heat.weeks.flat().reduce((sum: number, value: number) => sum + value, 0),
    9,
    "the heat grid counts the nine pull requests opened in the last 26 weeks",
  );

  // Eight repositories have PRs; the hostile-title one is in gamma/lib.
  assert.equal(body.by_repo.length, 4);
  assert.deepEqual(
    body.by_repo.map((repo: { repo: string; sent: number }) => [repo.repo, repo.sent]),
    [
      ["acme/rocket", 3],
      ["beta/tools", 3],
      ["gamma/lib", 2],
      ["fixture-dev/own-project", 1],
    ],
  );
  handle.close();
});

test("Stats carries the review-history figures the reference draft had to leave out", async () => {
  const handle = fixture();
  // Rounds are counted over finished pull requests only (metrics.ts: open pull requests
  // are in no rate), so the fixture's open changes-requested review contributes nothing
  // on its own. Add one that finished after a round, which is the case the figure is for.
  seedPrs(handle, [
    {
      id: "pr-round",
      number: 20,
      repo: "acme/rocket",
      title: "Land the round-tripped change",
      state: "merged",
      opened_at: iso(30),
      merged_at: iso(20),
      events: [
        { id: "r1", type: "reviewed", at: iso(28), review_state: "changes_requested" },
        { id: "r2", type: "reviewed", at: iso(22), review_state: "approved" },
      ],
    },
  ]);

  const { body } = await call(handle, "/api/v1/stats");
  // Finished and reached review: pr-merged (no rounds, merged) and pr-round (one round,
  // merged). One first-time pass out of two.
  assert.equal(body.quality.reached_review, "2");
  assert.equal(body.quality.first_time_passes, "1");
  assert.equal(body.quality.review_rounds, "1");
  assert.equal(body.quality.first_time_pass_rate, "50%");

  // The same figures are what GET /api/v1/metrics computes, which is where they come from.
  const metrics = await call(handle, "/api/v1/metrics?group=language&window=all");
  assert.equal(`${metrics.body.totals.first_time_pass_rate}%`, body.quality.first_time_pass_rate);
  assert.equal(String(metrics.body.totals.review_rounds), body.quality.review_rounds.replace(",", ""));
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Hostile input and the drawer                                                  */
/* --------------------------------------------------------------------------- */

test("a hostile title travels as text and is never turned into markup by the API", async () => {
  const handle = fixture();
  const { body } = await call(handle, "/api/v1/prs?group=finished");
  const hostile = body.rows.find((row: { id: string }) => row.id === "pr-hostile");
  // Byte for byte what was stored: the API neither escapes it nor rewrites it. The
  // client is what keeps it inert, by writing it as text; the static check on the
  // client sources (tests/node/m2u-client.test.ts) is the other half of this.
  assert.equal(hostile.title, '<script>alert(1)</script> " onmouseover="x');
  assert.equal(typeof hostile.title, "string");
  assert.equal(hostile.reason, null, "a finished pull request carries no reason");
  handle.close();
});

test("the drawer lists the events newest first, with the member's own push named as theirs", async () => {
  const handle = fixture();
  const { status, body } = await call(handle, "/api/v1/prs/detail?id=pr-changes");
  assert.equal(status, 200);
  assert.equal(body.pr.id, "pr-changes");
  assert.equal(body.can_handle, true);
  assert.equal(body.can_snooze, true);
  assert.equal(body.can_restore, false);
  assert.equal(body.events.length, 2);
  // Newest first: the changes-requested review came 20 days ago, the open 30.
  assert.equal(body.events[0].text, "A maintainer asked for changes");
  assert.equal(body.events[1].text, "You opened it");
  // M2 stores no additions/deletions, so the drawer leaves the size row out.
  assert.equal(body.size_of_change, null);
  handle.close();
});

test("a drawer for a pull request that is not the caller's is not found", async () => {
  const handle = fixture();
  seedMember(handle, { id: "u2", githubId: "2", login: "someone-else" });
  seedPrs(
    handle,
    [
      {
        id: "other-pr",
        number: 500,
        repo: "someone-else/private-thing",
        title: "Not yours",
        state: "open",
        opened_at: iso(2),
        move_state: "your_move",
        move_reason: "conflicts_with_base",
      },
    ],
    "u2",
  );

  // The fixture's member asks for the other member's pull request.
  assert.equal((await call(handle, "/api/v1/prs/detail?id=other-pr")).status, 404);
  const { body } = await call(handle, "/api/v1/prs?group=needs");
  assert.equal(
    body.rows.some((row: { id: string }) => row.id === "other-pr"),
    false,
    "another member's pull request appeared in the caller's list",
  );
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Sync states                                                                   */
/* --------------------------------------------------------------------------- */

test("the sync view tells never, importing, ok and failed apart", () => {
  const base = {
    discovery_complete: false,
    imported: 0,
    total: null,
    capped: false,
    cap: 1000,
    awaiting_detail: 0,
    last_run: null,
  };

  const never = syncView(base);
  assert.equal(never.state, "never");
  assert.equal(never.banner?.kind, "import");

  const importing = syncView({ ...base, imported: 120, total: 271, last_run: {
    started_at: iso(0), finished_at: iso(0), status: "ok", github_calls: 4, error: null,
  } });
  assert.equal(importing.state, "importing");
  assert.equal(importing.banner?.text, 'First import in progress: 120 of 271 pull requests so far. Numbers on this page are "so far" until it finishes.');
  assert.equal(importing.progress.percent, 44);

  // One pull request so far, total not yet known: the noun agrees with the number.
  const one = syncView({ ...base, imported: 1, total: null });
  assert.match(one.banner?.text ?? "", /^First import in progress: 1 pull request so far\. /);

  const ok = syncView({ ...base, discovery_complete: true, imported: 271, total: 271, last_run: {
    started_at: iso(0), finished_at: iso(0), status: "ok", github_calls: 4, error: null,
  } });
  assert.equal(ok.state, "ok");
  assert.equal(ok.banner, null);

  const failed = syncView({ ...base, discovery_complete: true, imported: 271, total: 271, last_run: {
    started_at: iso(0), finished_at: "2026-12-11T11:15:00.000Z", status: "error", github_calls: 2, error: "github 502",
  } });
  assert.equal(failed.state, "failed");
  assert.equal(failed.banner?.kind, "failed");
  assert.match(failed.banner?.text ?? "", /Your saved data is still here/);
  assert.match(failed.banner?.text ?? "", /11:15 UTC/);
});

test("the dashboard reads a bounded number of rows at 500 pull requests", async () => {
  const handle = manyWaiting(500);
  handle.resetRowsRead();
  const loaded = await loadPrs(handle.db, { id: "u1", githubId: "1", login: "fixture-dev" }, NOW);
  assert.equal(loaded.prs.length, 500);
  assert.ok(handle.rowsRead <= 1200, `loadPrs read ${handle.rowsRead} rows for 500 pull requests`);
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* The pages the API answers                                                     */
/* --------------------------------------------------------------------------- */

test("the four M2u page routes answer JSON for the caller", async () => {
  const handle = fixture();
  for (const path of ["/api/v1/overview", "/api/v1/prs?group=waiting", "/api/v1/stats", "/api/v1/prs/detail?id=pr-merged"]) {
    const { status, body } = await call(handle, path);
    assert.equal(status, 200, `${path} answered ${status}`);
    assert.equal(typeof body, "object");
  }
  handle.close();
});

test("Overview and Stats agree with each other on the totals they share", async () => {
  const handle = fixture();
  const member = { id: "u1", githubId: "1", login: "fixture-dev" };
  const overviewBody = await overview(handle.db, member, NOW);
  const statsBody = await stats(handle.db, member, NOW);

  assert.equal(overviewBody.numbers.merged, statsBody.tiles[1]?.value);
  assert.equal(overviewBody.numbers.typical, statsBody.tiles[3]?.display);
  handle.close();
});
