import { test } from "node:test";
import assert from "node:assert/strict";
import { nightlyRotation } from "../../src/rotation.ts";
import { dumpTable } from "./sqlite-d1.ts";
import { OWNER, MEMBER, QUIET, pdcWorld, seedChannel, call, fakeDiscord, webhookUrl } from "./featpdc-helpers.ts";

/**
 * FEAT-PDC (D26), PDC-5: the four kinds queue exactly one row each; a pod with no channel or a
 * kind switched off queues nothing; the same event twice queues one; review asked and finished
 * are atomic with their state change.
 */

/** Put Bob (and optionally Carol) in this pod's rotation, opted in and sharing. */
function joinRotation(w: ReturnType<typeof pdcWorld>, who = [MEMBER], extra = ""): void {
  for (const member of who) {
    w.handle.raw
      .prepare(
        "INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES ('sp-1', ?, 1, 0, '2026-12-14T00:00:00.000Z')",
      )
      .run(member.id);
  }
  void extra;
}

const ROTATION_NOW = "2026-12-15T02:00:00.000Z";

test("PDC-5: the nightly queues one rotation post for tonight's offers", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    joinRotation(w);

    await nightlyRotation(w.handle.db, ROTATION_NOW, { instanceUrl: "https://ossledger.test" });
    const posts = dumpTable(w.handle, "pod_channel_posts") as { id: string; kind: string; dedup_key: string; body: string }[];
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.kind, "rotation");
    assert.equal(posts[0]?.dedup_key, "rotation:sp-1:2026-12-15");
    assert.equal(posts[0]?.body.startsWith("Tonight's turns: acme/rocket to bob"), true, posts[0]?.body);
    assert.ok(posts[0]?.body.includes("https://ossledger.test/#/pods/rotation?pod=sp-1"), "no link back to the app");
  } finally {
    await discord.close();
  }
});

test("PDC-5: a pod with no channel, or rotation switched off, queues nothing", async () => {
  const discord = await fakeDiscord();
  try {
    // No channel at all.
    const bare = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    joinRotation(bare);
    await nightlyRotation(bare.handle.db, ROTATION_NOW, { instanceUrl: "https://ossledger.test" });
    assert.equal((dumpTable(bare.handle, "pod_channel_posts") as unknown[]).length, 0, "a pod with no channel queued a post");

    // A channel with rotation offers off.
    const off = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    joinRotation(off);
    await seedChannel(off, webhookUrl(discord), { kinds: { rotation: false } });
    const result = await nightlyRotation(off.handle.db, ROTATION_NOW, { instanceUrl: "https://ossledger.test" });
    assert.equal(result.offered, 1, "the offer itself did not happen");
    assert.equal((dumpTable(off.handle, "pod_channel_posts") as unknown[]).length, 0, "a switched-off kind queued a post");
  } finally {
    await discord.close();
  }
});

test("PDC-5: a pod with no channel queues nothing when a review is asked for", async () => {
  const w = pdcWorld();
  const asked = await call(w, "/api/v1/spaces/sp-1/reviews", { method: "POST", body: { pr: "pr-1" }, userId: MEMBER.id });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  assert.equal((dumpTable(w.handle, "pod_channel_posts") as unknown[]).length, 0, "a pod with no channel queued a post");
  w.handle.close();
});

test("PDC-5: a retried night does not queue the same rotation post twice", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    joinRotation(w);

    await nightlyRotation(w.handle.db, ROTATION_NOW, { instanceUrl: "https://ossledger.test" });
    // Put the turn back as if the first run's write had been retried: the same night offers again.
    w.handle.raw.prepare("UPDATE rotation_turns SET state = 'lapsed' WHERE space_id = 'sp-1'").run();
    const second = await nightlyRotation(w.handle.db, ROTATION_NOW, { instanceUrl: "https://ossledger.test" });
    assert.equal(second.offered, 1, "the retried night did not offer again, so the dedup is untested");
    const posts = dumpTable(w.handle, "pod_channel_posts") as { kind: string }[];
    assert.equal(posts.length, 1, "a retried night queued a second rotation post");
  } finally {
    await discord.close();
  }
});

test("PDC-5: a pod review asked for and a pod review finished each queue one row", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));

    const asked = await call(w, "/api/v1/spaces/sp-1/reviews", { method: "POST", body: { pr: "pr-1" }, userId: MEMBER.id });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const requestId = (asked.body.request as { id: string }).id;
    let posts = dumpTable(w.handle, "pod_channel_posts") as { kind: string; body: string; dedup_key: string }[];
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.kind, "review_asked");
    assert.equal(posts[0]?.dedup_key, `review_asked:${requestId}`);
    assert.ok((posts[0]?.body ?? "").includes('bob asked for a review: acme/rocket#12 "Fix the clock"'));
    assert.ok((posts[0]?.body ?? "").includes("Take it in OSSLedger:"));
    assert.ok((posts[0]?.body ?? "").includes("https://github.com/acme/rocket/pull/12"));

    const taken = await call(w, "/api/v1/spaces/sp-1/reviews/take", { method: "POST", body: { request: requestId }, userId: OWNER.id });
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    const done = await call(w, "/api/v1/spaces/sp-1/reviews/done", {
      method: "POST",
      body: { request: requestId, outcome: "Looks good" },
      userId: OWNER.id,
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    posts = dumpTable(w.handle, "pod_channel_posts") as typeof posts;
    assert.equal(posts.length, 2, `expected two posts, got ${posts.length}`);
    const finish = posts.find((post) => post.kind === "review_done");
    assert.ok(finish !== undefined, "no finished-review post was queued");
    assert.equal(finish.dedup_key, `review_done:${requestId}`);
    assert.ok(finish.body.includes('alice reviewed bob\'s acme/rocket#12 "Looks good"'));
    assert.ok(finish.body.includes("+3 credits"));
  } finally {
    await discord.close();
  }
});

test("PDC-5: the weekly result is queued by the run that freezes the week, once", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    const { snapshotLeaderboards } = await import("../../src/spaces.ts");
    const { isoWeek } = await import("../../src/spaces.ts");
    const now = "2026-12-14T02:00:00.000Z";
    const lastWeek = isoWeek("2026-12-07T02:00:00.000Z");
    w.handle.raw
      .prepare(
        "INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES ('sp-1', ?, ?, 3, '2026-12-07T02:00:00.000Z', 0)",
      )
      .run(lastWeek.key, MEMBER.id);

    await snapshotLeaderboards(w.handle.db, now, { instanceUrl: "https://ossledger.test" });
    await snapshotLeaderboards(w.handle.db, now, { instanceUrl: "https://ossledger.test" });
    const posts = dumpTable(w.handle, "pod_channel_posts") as { kind: string; dedup_key: string }[];
    assert.equal(posts.length, 1, "the freezing run queued the weekly result more than once");
    assert.equal(posts[0]?.kind, "weekly");
    assert.equal(posts[0]?.dedup_key, `weekly:sp-1:${lastWeek.key}`);

    // Weekly switched off: nothing queued.
    const off = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(off, webhookUrl(discord), { kinds: { weekly: false } });
    off.handle.raw
      .prepare(
        "INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES ('sp-1', ?, ?, 3, '2026-12-07T02:00:00.000Z', 0)",
      )
      .run(lastWeek.key, MEMBER.id);
    await snapshotLeaderboards(off.handle.db, now, { instanceUrl: "https://ossledger.test" });
    assert.equal((dumpTable(off.handle, "pod_channel_posts") as unknown[]).length, 0);
  } finally {
    await discord.close();
  }
});

test("PDC-5: a failed batch writes neither the review state change nor its post", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    // A trigger that refuses every channel-post insert: the batch fails at its second statement.
    w.handle.raw
      .prepare("CREATE TRIGGER pdc_block BEFORE INSERT ON pod_channel_posts BEGIN SELECT RAISE(ABORT, 'planted_block'); END")
      .run();

    // Ask: the request row must not land either.
    await assert.rejects(
      () => call(w, "/api/v1/spaces/sp-1/reviews", { method: "POST", body: { pr: "pr-1" }, userId: MEMBER.id }),
      /planted_block/,
    );
    assert.equal((dumpTable(w.handle, "pod_review_requests") as unknown[]).length, 0, "the request landed without its post");
    assert.equal((dumpTable(w.handle, "pod_channel_posts") as unknown[]).length, 0);

    // Done: a request already taken stays taken when its post cannot be written.
    w.handle.raw
      .prepare(
        "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at) " +
          "VALUES ('req-1', 'sp-1', 'pr-1', ?, '', 'taken', ?, '2026-12-14T00:00:00.000Z', '2026-12-21T00:00:00.000Z', '2026-12-14T01:00:00.000Z')",
      )
      .run(MEMBER.id, OWNER.id);
    await assert.rejects(
      () =>
        call(w, "/api/v1/spaces/sp-1/reviews/done", {
          method: "POST",
          body: { request: "req-1", outcome: "Looks fine" },
          userId: OWNER.id,
        }),
      /planted_block/,
    );
    const row = w.handle.raw.prepare("SELECT state, outcome FROM pod_review_requests WHERE id = 'req-1'").get() as {
      state: string;
      outcome: string | null;
    };
    assert.equal(row.state, "taken", "the review was marked done even though its post failed");
    assert.equal(row.outcome, null);
  } finally {
    await discord.close();
  }
});

test("PDC-3: a non-sharer in the rotation is never named and queues no rotation post", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    // Only Carol (who does not share) is in the rotation: nobody is eligible, so no offer and
    // no post, and her name never appears.
    joinRotation(w, [QUIET]);
    await nightlyRotation(w.handle.db, ROTATION_NOW, { instanceUrl: "https://ossledger.test" });
    const posts = dumpTable(w.handle, "pod_channel_posts") as { body: string }[];
    assert.equal(posts.length, 0, "a non-sharer's turn was posted");
    for (const post of posts) assert.equal(post.body.includes("carol"), false);
  } finally {
    await discord.close();
  }
});
