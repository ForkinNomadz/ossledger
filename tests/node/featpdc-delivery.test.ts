import { test } from "node:test";
import assert from "node:assert/strict";
import { deliverPodChannelPosts, POD_STALE_HOURS } from "../../src/pod-channel.ts";
import { dumpTable } from "./sqlite-d1.ts";
import { OWNER, pdcWorld, seedChannel, call, fakeDiscord, webhookUrl } from "./featpdc-helpers.ts";

/**
 * FEAT-PDC (D26), PDC-6: the ten-minute tick's delivery rules against a stand-in Discord over a
 * real socket - 2xx sent, 429 honoured, 5xx/network retried to a cap, 401/404 breaking the
 * channel and alerting the owner, redirects refused, the two-a-tick cap, oldest first, and the
 * 24-hour stale drop.
 */

function addPost(w: ReturnType<typeof pdcWorld>, id: string, body: string, createdAt: string, spaceId = "sp-1"): void {
  w.handle.raw
    .prepare(
      "INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) VALUES (?, ?, 'rotation', ?, ?, ?)",
    )
    .run(id, spaceId, `dedup-${id}-${createdAt}`, body, createdAt);
}

function post(w: ReturnType<typeof pdcWorld>, id: string): { delivery_status: string; attempts: number; delivered_at: string | null; delivery_error: string | null; not_before: string | null } {
  return w.handle.raw
    .prepare("SELECT delivery_status, attempts, delivered_at, delivery_error, not_before FROM pod_channel_posts WHERE id = ?")
    .get(id) as never;
}

const T = "2026-12-15T02:00:00.000Z";

test("PDC-6: a 2xx delivers, with no mentions parsed, and the body is the queued text", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    addPost(w, "p1", "Tonight's turns: acme/rocket to bob", T);
    const result = await deliverPodChannelPosts(w.env, T);
    assert.equal(result.sent, 1);
    assert.equal(discord.requests.length, 1);
    const payload = JSON.parse(discord.requests[0]?.body ?? "{}") as { content?: string; allowed_mentions?: { parse?: unknown[] } };
    assert.equal(payload.content, "Tonight's turns: acme/rocket to bob");
    assert.deepEqual(payload.allowed_mentions, { parse: [] }, "allowed_mentions is not {parse: []}");
    const row = post(w, "p1");
    assert.equal(row.delivery_status, "sent");
    assert.equal(row.attempts, 1);
    assert.equal(row.delivered_at, T);
    assert.equal(row.delivery_error, null);
  } finally {
    await discord.close();
  }
});

test("PDC-6: a redirect is refused and not followed", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    addPost(w, "p1", "A post", T);
    discord.setReply(() => ({ status: 302, headers: { location: "http://127.0.0.1:1/elsewhere" } }));
    const result = await deliverPodChannelPosts(w.env, T);
    assert.equal(result.failed, 1);
    assert.equal(discord.requests.length, 1, "the redirect was followed");
    const row = post(w, "p1");
    assert.equal(row.delivery_status, "failed");
    assert.equal(row.delivery_error, "redirect_refused");
  } finally {
    await discord.close();
  }
});

test("PDC-6: a 429 honours Retry-After, leaves the post queued and retries after it", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    addPost(w, "p1", "A post", T);
    discord.setReply(() => ({ status: 429, headers: { "retry-after": "120" } }));

    const first = await deliverPodChannelPosts(w.env, T);
    assert.equal(first.failed, 0, "429 was treated as failed");
    assert.equal(first.retried, 1);
    let row = post(w, "p1");
    assert.equal(row.delivery_status, "queued", "429 took the post out of the queue");
    assert.equal(row.not_before, "2026-12-15T02:02:00.000Z", "Retry-After was not honoured");
    assert.equal(row.delivery_error, "discord_429");

    // Before Retry-After has passed: nothing is sent.
    const tooEarly = await deliverPodChannelPosts(w.env, "2026-12-15T02:01:00.000Z");
    assert.equal(tooEarly.sent, 0);
    assert.equal(discord.requests.length, 1);

    // After it: the post is retried and, now accepted, sent.
    discord.setReply(() => ({ status: 204 }));
    const later = await deliverPodChannelPosts(w.env, "2026-12-15T02:02:01.000Z");
    assert.equal(later.sent, 1);
    row = post(w, "p1");
    assert.equal(row.delivery_status, "sent");
    assert.equal(row.attempts, 2);
  } finally {
    await discord.close();
  }
});

test("PDC-6: a 5xx or network failure retries with a cap of five attempts, then fails", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    addPost(w, "p1", "A post", T);
    discord.setReply(() => ({ status: 500 }));
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await deliverPodChannelPosts(w.env, T);
      const row = post(w, "p1");
      assert.equal(row.delivery_status, "queued", `attempt ${attempt} took the post out of the queue too early`);
      assert.equal(row.attempts, attempt);
    }
    await deliverPodChannelPosts(w.env, T);
    const row = post(w, "p1");
    assert.equal(row.delivery_status, "failed", "a post was retried beyond its cap");
    assert.equal(row.attempts, 5);
    assert.equal(row.delivery_error, "discord_500");
    assert.equal(row.delivered_at, null);

    // A network error (a fetch that throws) is retried the same way, with a fixed error name.
    const w2 = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w2, webhookUrl(discord));
    addPost(w2, "p2", "A post", T);
    const result = await deliverPodChannelPosts(w2.env, T, {
      fetchImpl: (async () => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch,
    });
    assert.equal(result.retried, 1);
    const row2 = post(w2, "p2");
    assert.equal(row2.delivery_status, "queued");
    assert.equal(row2.delivery_error, "network_error");
  } finally {
    await discord.close();
  }
});

test("PDC-6: a 404 or 401 breaks the channel, alerts the owner and stops all further posts", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    addPost(w, "p1", "First post", "2026-12-15T01:00:00.000Z");
    addPost(w, "p2", "Second post", "2026-12-15T01:01:00.000Z");
    discord.setReply(() => ({ status: 404 }));

    const result = await deliverPodChannelPosts(w.env, T);
    assert.equal(result.broken, 1, "a 404 did not break the channel");
    assert.equal(result.failed, 1);
    assert.equal(discord.requests.length, 1, "posts continued after a 404");
    const channel = (dumpTable(w.handle, "pod_channels") as { broken: number; broken_at: string | null }[])[0];
    assert.equal(Number(channel?.broken), 1);
    assert.equal(channel?.broken_at, T);
    assert.equal(post(w, "p1").delivery_status, "failed");
    assert.equal(post(w, "p1").delivery_error, "discord_404");
    assert.equal(post(w, "p2").delivery_status, "queued", "the second post was sent after the channel broke");

    // The owner is alerted through the existing alerts table.
    const alerts = dumpTable(w.handle, "alerts") as { user_id: string; type: string; message: string }[];
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.user_id, OWNER.id, "the alert did not go to the pod's owner");
    assert.equal(alerts[0]?.type, "pod_channel_broken");
    assert.ok((alerts[0]?.message ?? "").includes("stopped working"));

    // A later tick sends nothing: the channel is broken until set up again.
    discord.setReply(() => ({ status: 204 }));
    const later = await deliverPodChannelPosts(w.env, "2026-12-15T02:10:00.000Z");
    assert.equal(later.sent, 0);
    assert.equal(discord.requests.length, 1);

    // The Members tab tells the owner the channel needs setting up again.
    const status = await call(w, "/api/v1/spaces/sp-1/channel");
    assert.equal(status.body.channel.configured, false);
    assert.equal(status.body.channel.broken, true);
    assert.equal(status.body.channel.needs_setup, true);
    assert.equal(status.body.channel.messages.needs_setup, "The channel needs setting up again.");

    // Setting it up again (a new webhook) clears the broken mark.
    const fixed = await call(w, "/api/v1/spaces/sp-1/channel", { method: "PUT", body: { webhook_url: webhookUrl(discord, "222", "new-token") } });
    assert.equal(fixed.status, 200);
    assert.equal(fixed.body.channel.configured, true);
    assert.equal(fixed.body.channel.broken, false);
  } finally {
    await discord.close();
  }
});

test("PDC-6: a 401 breaks the channel the same way", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    addPost(w, "p1", "A post", T);
    discord.setReply(() => ({ status: 401 }));
    const result = await deliverPodChannelPosts(w.env, T);
    assert.equal(result.broken, 1);
    assert.equal(post(w, "p1").delivery_error, "discord_401");
    const channel = (dumpTable(w.handle, "pod_channels") as { broken: number }[])[0];
    assert.equal(Number(channel?.broken), 1);
  } finally {
    await discord.close();
  }
});

test("PDC-5/PDC-6: at most two posts a tick, oldest first", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    addPost(w, "newest", "Third", "2026-12-15T01:03:00.000Z");
    addPost(w, "oldest", "First", "2026-12-15T01:01:00.000Z");
    addPost(w, "middle", "Second", "2026-12-15T01:02:00.000Z");

    const first = await deliverPodChannelPosts(w.env, T);
    assert.equal(first.sent, 2);
    assert.deepEqual(
      discord.requests.map((request) => JSON.parse(request.body).content),
      ["First", "Second"],
      "the oldest two were not sent first",
    );
    assert.equal(post(w, "oldest").delivery_status, "sent");
    assert.equal(post(w, "middle").delivery_status, "sent");
    assert.equal(post(w, "newest").delivery_status, "queued");

    const second = await deliverPodChannelPosts(w.env, "2026-12-15T02:10:00.000Z");
    assert.equal(second.sent, 1);
    assert.equal(post(w, "newest").delivery_status, "sent");
  } finally {
    await discord.close();
  }
});

test("PDC-6: a post older than 24 hours is dropped as stale, not sent late", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    const old = new Date(Date.parse(T) - (POD_STALE_HOURS + 1) * 3_600_000).toISOString();
    addPost(w, "old", "Too late", old);
    addPost(w, "fresh", "In time", T);
    const result = await deliverPodChannelPosts(w.env, T);
    assert.equal(result.stale, 1);
    assert.equal(result.sent, 1);
    assert.equal(post(w, "old").delivery_status, "stale");
    assert.equal(post(w, "fresh").delivery_status, "sent");
    assert.deepEqual(
      discord.requests.map((request) => JSON.parse(request.body).content),
      ["In time"],
      "a stale post was sent",
    );
  } finally {
    await discord.close();
  }
});

test("PDC-2/PDC-6: delivery_error never carries the webhook", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord, "777", "do-not-leak-this"));
    addPost(w, "p1", "A post", T);
    discord.setReply(() => ({ status: 500 }));
    await deliverPodChannelPosts(w.env, T);
    const rows = dumpTable(w.handle, "pod_channel_posts") as { delivery_error: string | null }[];
    for (const row of rows) {
      assert.equal((row.delivery_error ?? "").includes("do-not-leak-this"), false);
    }
    const alerts = dumpTable(w.handle, "alerts") as { message: string }[];
    for (const alert of alerts) assert.equal(alert.message.includes("do-not-leak-this"), false);
  } finally {
    await discord.close();
  }
});
