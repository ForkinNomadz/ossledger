import { test } from "node:test";
import assert from "node:assert/strict";
import {
  POD_BODY_MAX,
  capBody,
  escapeDiscord,
  reviewAskedBody,
  reviewDoneBody,
  rotationBody,
  weeklyBody,
} from "../../src/pod-channel.ts";
import { isoWeek, snapshotLeaderboards, weekWindow } from "../../src/spaces.ts";
import { dumpTable } from "./sqlite-d1.ts";
import { OWNER, MEMBER, QUIET, pdcWorld, seedChannel, call, fakeDiscord, webhookUrl } from "./featpdc-helpers.ts";

/**
 * FEAT-PDC (D26), PDC-3 and PDC-4: the golden post texts, hostile strings neutralised and
 * capped, and the D22 rule that a member who does not share is never named or counted.
 */

test("PDC-3: the four golden texts, from seeded data", () => {
  const link = "https://ossledger.test/#/pods/rotation?pod=sp-1";
  assert.equal(
    rotationBody(
      [
        { repo: "acme/rocket", login: "Jonas" },
        { repo: "tern/core", login: "Mei" },
      ],
      link,
    ),
    "Tonight's turns: acme/rocket to Jonas, tern/core to Mei\nTake a turn: https://ossledger.test/#/pods/rotation?pod=sp-1",
  );

  assert.equal(
    reviewAskedBody({
      asker: "bob",
      repo: "acme/rocket",
      number: 12,
      title: "Fix the clock",
      owner: "acme",
      name: "rocket",
      link: "https://ossledger.test/#/pods/reviews?pod=sp-1",
    }),
    'bob asked for a review: acme/rocket#12 "Fix the clock"\nTake it in OSSLedger: https://ossledger.test/#/pods/reviews?pod=sp-1\nhttps://github.com/acme/rocket/pull/12',
  );

  assert.equal(
    reviewDoneBody({
      reviewer: "alice",
      requester: "bob",
      repo: "acme/rocket",
      number: 12,
      outcome: "Looks good",
      link: "https://ossledger.test/#/pods/reviews?pod=sp-1",
    }),
    'alice reviewed bob\'s acme/rocket#12 "Looks good"\n+3 credits · https://ossledger.test/#/pods/reviews?pod=sp-1',
  );

  assert.equal(
    weeklyBody(
      "Rocket Pod",
      "2026-W50",
      [
        { login: "mei", score: 5 },
        { login: "bob", score: 4 },
        { login: "alice", score: 3 },
      ],
      4,
      "https://ossledger.test/#/pods/leaderboard?pod=sp-1",
    ),
    "Rocket Pod, week 2026-W50: 1. mei 5 · 2. bob 4 · 3. alice 3. 4 members scored.\nhttps://ossledger.test/#/pods/leaderboard?pod=sp-1",
  );
  assert.equal(
    weeklyBody("Rocket Pod", "2026-W50", [], 0, "L"),
    "Rocket Pod, week 2026-W50: nobody scored this week.\nL",
  );
});

test("PDC-4: hostile strings are neutralised and capped", () => {
  // Pings: no @everyone/@here and no <@id>, <@&role>, <#channel> form survives.
  const pings = escapeDiscord("@everyone @here <@123456> <@&123456> <#123456>");
  assert.equal(pings.includes("@everyone"), false, "@everyone survived");
  assert.equal(pings.includes("@here"), false, "@here survived");
  assert.equal(/<@[!&]?\d+>/.test(pings), false, "a user or role mention survived");
  assert.equal(/<#\d+>/.test(pings), false, "a channel mention survived");

  // Markdown injection: * _ ~ | > and backticks are escaped, and the escape itself cannot be
  // escaped away.
  const md = escapeDiscord("**bold** *it* _u_ ~~s~~ | table > quote `code` \\");
  assert.equal(/\*\*bold\*\*/.test(md), false, "bold survived");
  assert.ok(md.includes("\\*\\*bold\\*\\*"), "bold was not escaped");
  assert.ok(md.includes("\\`code\\`"), "a code fence was not escaped");
  assert.ok(md.includes("\\>"), "a quote was not escaped");

  // A link in a title is text, not a link.
  const linked = escapeDiscord("see https://evil.example/take and http://evil.example");
  assert.equal(/https?:\/\//.test(linked), false, "a member-written URL survived as a scheme");
  assert.equal(linked.includes("https://evil.example"), false);

  // Long strings are capped with an ellipsis; unicode and RTL marks survive inside the cap.
  const long = escapeDiscord("x".repeat(5000), 240);
  assert.equal(long.length, 240);
  assert.equal(long.endsWith("…"), true, "the capped string has no ellipsis");
  const rtl = escapeDiscord("مرحبا \u202eשלום");
  assert.ok(rtl.includes("مرحبا"), "non-Latin text was altered");
  assert.ok(rtl.includes("\u202e"), "an RTL mark was stripped without need");
  assert.ok(capBody("y".repeat(5000)).length === POD_BODY_MAX);
  assert.ok(capBody("y".repeat(5000)).endsWith("…"));
});

test("PDC-4: a hostile pull request title is escaped and capped in the queued ask post", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    const hostile = "@everyone <@&123> ```js\nsteal()\n``` **bold** " + "z".repeat(5000);
    w.handle.raw.prepare("UPDATE pull_requests SET title = ? WHERE id = 'pr-1'").run(hostile);

    const asked = await call(w, "/api/v1/spaces/sp-1/reviews", { method: "POST", body: { pr: "pr-1" }, userId: MEMBER.id });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const post = (dumpTable(w.handle, "pod_channel_posts") as { body: string; kind: string }[])[0];
    assert.ok(post !== undefined, "no channel post was queued");
    assert.equal(post.kind, "review_asked");
    assert.equal(post.body.includes("@everyone"), false, "@everyone survived into the post");
    assert.equal(/<@&?\d+>/.test(post.body), false);
    assert.equal(/(^|[^\\])```/.test(post.body), false, "an unescaped fence survived into the post");
    assert.equal(/\*\*bold\*\*/.test(post.body), false, "bold survived into the post");
    assert.ok(post.body.length <= POD_BODY_MAX, `the post is ${post.body.length} characters`);
    assert.ok(post.body.includes("https://github.com/acme/rocket/pull/12"), "the app's own GitHub link is missing");
  } finally {
    await discord.close();
  }
});

test("PDC-3: a member who does not share is never named or counted in the weekly result", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));

    const now = "2026-12-14T02:00:00.000Z";
    const current = isoWeek(now);
    const lastWeek = isoWeek("2026-12-07T02:00:00.000Z");
    assert.notEqual(lastWeek, current);
    const window = weekWindow(lastWeek.key);
    const mergedAt = new Date(Date.parse(window.start) + 2 * 86_400_000).toISOString();

    // A previous week's snapshot waiting to freeze, and a merged pull request for each member.
    for (const [userId, score] of [
      [OWNER.id, 3],
      [MEMBER.id, 6],
      [QUIET.id, 3],
    ] as const) {
      w.handle.raw
        .prepare(
          "INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) " +
            "VALUES ('sp-1', ?, ?, ?, '2026-12-07T02:00:00.000Z', 0)",
        )
        .run(lastWeek.key, userId, score);
    }
    // The member's PR (pr-1) merged in that week; the quiet member has one too, and does not share.
    w.handle.raw.prepare("UPDATE pull_requests SET state = 'merged', merged_at = ? WHERE id = 'pr-1'").run(mergedAt);
    w.handle.raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, merged_at, pr_url) " +
          "VALUES ('pr-o', ?, 'r-1', 19, 'Owner work', 'merged', 0, 1, '2026-12-01T00:00:00.000Z', ?, 'https://github.com/acme/rocket/pull/19')",
      )
      .run(OWNER.id, mergedAt);
    w.handle.raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, merged_at, pr_url) " +
          "VALUES ('pr-q', ?, 'r-1', 20, 'Quiet work', 'merged', 0, 1, '2026-12-01T00:00:00.000Z', ?, 'https://github.com/acme/rocket/pull/20')",
      )
      .run(QUIET.id, mergedAt);

    await snapshotLeaderboards(w.handle.db, now, { instanceUrl: "https://ossledger.test" });
    const post = (dumpTable(w.handle, "pod_channel_posts") as { kind: string; body: string }[]).find((p) => p.kind === "weekly");
    assert.ok(post !== undefined, "the weekly result was not queued when the week froze");
    assert.equal(post.body.includes("carol"), false, "a member who does not share was named in the weekly result");
    assert.ok(post.body.includes("bob"), "the sharing member is missing from the weekly result");
    // Two members share and scored; carol's merge is not counted.
    assert.ok(post.body.includes("2 members scored"), `the count included a non-sharer: ${post.body}`);
    assert.ok(post.body.includes(lastWeek.key), "the week is not named");
  } finally {
    await discord.close();
  }
});

test("PDC-3: a non-sharer is refused an ask, and a request of theirs that is finished posts nothing", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));

    // Quiet's own PR: the ask is refused for not sharing, and nothing is queued.
    w.handle.raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, pr_url) " +
          "VALUES ('pr-q', ?, 'r-1', 20, 'Quiet work', 'open', 0, 1, '2026-12-01T00:00:00.000Z', 'https://github.com/acme/rocket/pull/20')",
      )
      .run(QUIET.id);
    const refused = await call(w, "/api/v1/spaces/sp-1/reviews", { method: "POST", body: { pr: "pr-q" }, userId: QUIET.id });
    assert.equal(refused.status, 403);
    assert.equal((dumpTable(w.handle, "pod_channel_posts") as unknown[]).length, 0);

    // A request a non-sharer asked for earlier, held by Bob, and now finished: no post at all.
    w.handle.raw
      .prepare(
        "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at) " +
          "VALUES ('req-q', 'sp-1', 'pr-q', ?, '', 'taken', ?, '2026-12-14T00:00:00.000Z', '2026-12-21T00:00:00.000Z', '2026-12-14T01:00:00.000Z')",
      )
      .run(QUIET.id, MEMBER.id);
    const done = await call(w, "/api/v1/spaces/sp-1/reviews/done", {
      method: "POST",
      body: { request: "req-q", outcome: "Looks fine" },
      userId: MEMBER.id,
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((dumpTable(w.handle, "pod_channel_posts") as unknown[]).length, 0, "a non-sharer's own request was posted");
    const row = w.handle.raw.prepare("SELECT state FROM pod_review_requests WHERE id = 'req-q'").get() as { state: string };
    assert.equal(row.state, "done");
  } finally {
    await discord.close();
  }
});
