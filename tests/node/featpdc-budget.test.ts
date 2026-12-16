import { test } from "node:test";
import assert from "node:assert/strict";
import { runNightly } from "../../src/nightly.ts";
import { runSyncTick, deliverPodChannelAfterTick } from "../../src/tick.ts";
import { sealForPod } from "../../src/crypto.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, storeToken } from "./m3-helpers.ts";
import { FakeGitHub } from "./fake-github.ts";
import { MEMBER, applyTo } from "../../fixtures/metrics-fixture.ts";
import { OWNER, MEMBER as POD_MEMBER, pdcWorld, seedChannel, call, fakeDiscord, webhookUrl, countedDb } from "./featpdc-helpers.ts";
import { dumpTable } from "./sqlite-d1.ts";

/**
 * FEAT-PDC (D26), PDC-5: the pinned budgets. The whole nightly run stays at or under its pinned
 * 49 of 50 D1 queries at 20 members across 3 pods with a channel on every pod, and the ten-minute
 * tick stays inside 50 with its existing sync and member delivery in the same tick.
 */

const MEMBERS = 20;
const PODS = 3;
const BUDGET = 50;

/** 20 members, 3 pods, every member sharing and in the rotation; a channel on each pod if asked. */
async function bigWorld(
  handle: SqliteDb,
  env: ReturnType<typeof m3Env>,
  withChannels: boolean,
  withSnapshots = false,
): Promise<void> {
  const members = Array.from({ length: MEMBERS }, (_, index) => ({
    id: `u-${index}`,
    githubId: `90${index}`,
    login: `member${index}`,
  }));
  for (const member of members) seedMember(handle, member);
  const lastWeek = "2026-W50";
  for (let pod = 0; pod < PODS; pod += 1) {
    const owner = members[pod] as (typeof members)[number];
    handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(`sp-${pod}`, `Pod ${pod}`, owner.id, `CODE${pod}`);
    handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, 'acme', ?, 0)").run(`r-${pod}`, `rocket${pod}`);
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(`sp-${pod}`, `r-${pod}`, owner.id);
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, 1, 'An issue', '[]', 'u1', '2026-12-01T00:00:00Z')")
      .run(`r-${pod}`);
    members.forEach((member, index) => {
      const inPod = index % PODS === pod || index % 7 === 0;
      if (!inPod) return;
      handle.raw
        .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
        .run(`sp-${pod}`, member.id, index === pod ? "owner" : "member");
      handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, `sp-${pod}`);
      handle.raw
        .prepare("INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES (?, ?, 1, 0, '2026-12-01T00:00:00Z')")
        .run(`sp-${pod}`, member.id);
      for (const number of [1, 2]) {
        handle.raw
          .prepare(
            "INSERT OR IGNORE INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, reached_review, opened_at, merged_at, pr_url) " +
              "VALUES (?, ?, ?, ?, ?, 'merged', 1, 1, '2026-12-01T00:00:00Z', '2026-12-02T10:00:00Z', 'x')",
          )
          .run(`pr-${index}-${pod}-${number}`, member.id, `r-${pod}`, index * 100 + pod * 10 + number, `Work ${index} ${pod} ${number}`);
      }
    });
    if (withSnapshots) {
      handle.raw
        .prepare(
          "INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) VALUES (?, ?, ?, 1, '2026-12-07T02:00:00Z', 0)",
        )
        .run(`sp-${pod}`, lastWeek, owner.id);
    }
    if (withChannels) {
      const sealed = await sealForPod(env, `sp-${pod}`, "https://discord.com/api/webhooks/1/token");
      handle.raw
        .prepare(
          "INSERT INTO pod_channels (space_id, webhook_ciphertext, webhook_iv, key_id, updated_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z')",
        )
        .run(`sp-${pod}`, sealed.ciphertext, sealed.iv, sealed.key_id);
    }
  }
}

async function nightCount(t: { diagnostic: (line: string) => void }, withChannels: boolean, withSnapshots: boolean): Promise<{ queries: number; kinds: string[] }> {
  const handle = sqliteDb();
  const env = m3Env(handle, { INSTANCE_URL: "https://ossledger.test" });
  await bigWorld(handle, env, withChannels, withSnapshots);
  const counter = countedDb(handle);
  counter.reset();
  const result = await runNightly({ ...env, DB: counter.db }, "2026-12-14T02:00:00.000Z");
  const queries = counter.queries();
  t.diagnostic(
    `nightly channels=${String(withChannels)} snapshots=${String(withSnapshots)}: ${queries} D1 queries`,
  );
  assert.equal(result.error, null, `the nightly run reported an error: ${result.error}`);
  const kinds = (dumpTable(handle, "pod_channel_posts") as { kind: string }[]).map((post) => post.kind);
  handle.close();
  return { queries, kinds };
}

test("PDC-5: the whole nightly run stays at or under its pinned 49 of 50 D1 queries with a channel on every pod", async (t) => {
  const bare = await nightCount(t, false, false);
  const channels = await nightCount(t, true, false);
  assert.ok(channels.kinds.includes("rotation"), "no rotation post was queued, so the budget proves nothing");
  assert.ok(channels.queries <= 49, `the nightly run made ${channels.queries} D1 queries with channels on; the pin is 49 of 50`);
  assert.equal(
    channels.queries,
    bare.queries,
    "adding a pod's channel changed the night's query count; the channel reads must ride on the existing ones",
  );

  // The weekly result queues inside the freezing run's own batch: same count with and without
  // channels, and the post is there.
  const bareFreeze = await nightCount(t, false, true);
  const channelsFreeze = await nightCount(t, true, true);
  assert.ok(channelsFreeze.kinds.includes("weekly"), "no weekly post was queued when the week froze");
  assert.equal(
    channelsFreeze.queries,
    bareFreeze.queries,
    "queueing the weekly result added a query to the freezing run",
  );
});

test("PDC-5: the ten-minute tick delivers the pod's channel inside its 50 D1 queries, with sync and member delivery in the same tick", async (t) => {
  const discord = await fakeDiscord();
  try {
    const handle = sqliteDb();
    seedMember(handle, MEMBER);
    await storeToken(handle, m3Env(handle), MEMBER.id, "gho_fixture_token");

    // The pod and its channel, with two posts waiting.
    handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Rocket Pod', ?, 'CODE1', '2026-12-01T00:00:00Z')")
      .run(MEMBER.id);
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'owner', '2026-12-01T00:00:00Z')")
      .run(MEMBER.id);
    handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)").run(MEMBER.id);
    const world = { handle, env: m3Env(handle, { DISCORD_WEBHOOK_BASE: discord.webhookBase }) };
    await seedChannel(world, webhookUrl(discord));
    for (const [id, at, body] of [
      ["p1", "2026-12-13T09:55:00.000Z", "First queued post"],
      ["p2", "2026-12-13T09:56:00.000Z", "Second queued post"],
    ] as const) {
      handle.raw
        .prepare(
          "INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) VALUES (?, 'sp-1', 'rotation', ?, ?, ?)",
        )
        .run(id, `rotation:sp-1:${id}`, body, at);
    }

    const gh = applyTo(new FakeGitHub());
    gh.totalCount = 2;
    gh.searchPages = [(gh.searchPages[0] ?? []).slice(0, 2)];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(discord.base)) return originalFetch(input, init);
      return (await gh.fetch(input as never, init)) as Response;
    }) as typeof fetch;

    const counter = countedDb(handle);
    let tick;
    try {
      tick = await runSyncTick(
        m3Env(handle, { DB: counter.db, DISCORD_WEBHOOK_BASE: discord.webhookBase }),
        "2026-12-13T10:00:00.000Z",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    t.diagnostic(`whole tick: ${counter.queries()} D1 queries, pod channel ${JSON.stringify(tick.pod_channel)}`);
    assert.ok(tick.pod_channel !== null, "the pod's channel delivery did not run");
    assert.equal(tick.pod_channel?.sent, 2, `pod channel delivery sent ${JSON.stringify(tick.pod_channel)}`);
    assert.equal(discord.requests.length, 2);
    assert.ok(counter.queries() <= BUDGET, `the tick spent ${counter.queries()} D1 queries, over the ${BUDGET} limit`);
    handle.close();
  } finally {
    await discord.close();
  }
});

test("PDC-5: with no room left the tick defers the pod's channel to the next tick and spends nothing", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    w.handle.raw
      .prepare(
        "INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) VALUES ('p1', 'sp-1', 'rotation', 'rot-1', 'A post', '2026-12-15T01:00:00.000Z')",
      )
      .run();
    const deferred = await deliverPodChannelAfterTick(w.env, "2026-12-15T02:00:00.000Z", 1);
    assert.equal(deferred, null, "with one query of room the delivery ran anyway");
    assert.equal(discord.requests.length, 0);
    assert.equal((dumpTable(w.handle, "pod_channel_posts") as { delivery_status: string }[])[0]?.delivery_status, "queued");

    const ran = await deliverPodChannelAfterTick(w.env, "2026-12-15T02:00:00.000Z", 2);
    assert.equal(ran?.sent, 1, "with two queries of room the delivery did not run");
    void OWNER;
    void POD_MEMBER;
    void call;
  } finally {
    await discord.close();
  }
});
