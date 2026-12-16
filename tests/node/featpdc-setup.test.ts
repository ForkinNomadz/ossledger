import { test } from "node:test";
import assert from "node:assert/strict";
import { dumpTable } from "./sqlite-d1.ts";
import { OWNER, MEMBER, QUIET, OUTSIDER, pdcWorld, seedChannel, call, fakeDiscord, webhookUrl } from "./featpdc-helpers.ts";

/**
 * FEAT-PDC (D26), PDC-1 and part of PDC-2: setting up, seeing and removing the pod's Discord
 * channel through the real routes. The webhook is never returned by any of them.
 */

test("PDC-1: the owner adds a channel; the response has the kinds and never the webhook", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    const url = webhookUrl(discord);
    const saved = await call(w, "/api/v1/spaces/sp-1/channel", {
      method: "PUT",
      body: { webhook_url: url },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.channel.configured, true);
    assert.equal(saved.body.channel.can_manage, true);
    assert.deepEqual(saved.body.channel.kinds, { rotation: true, review_asked: true, review_done: true, weekly: true });
    assert.equal(saved.text.includes("secret-token-value"), false, "the route returned the webhook");

    // Sealed at rest: the row is not the plain value and the row's key id is recorded.
    const rows = dumpTable(w.handle, "pod_channels") as { webhook_ciphertext: string; key_id: string; space_id: string }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.space_id, "sp-1");
    assert.notEqual(rows[0]?.webhook_ciphertext, url);
    assert.equal(Buffer.from(rows[0]?.webhook_ciphertext ?? "", "base64").toString("utf8").includes("secret-token-value"), false);
    assert.equal(rows[0]?.key_id, "1");
  } finally {
    await discord.close();
  }
});

test("PDC-1: a member sees the status and kinds, no controls and never the webhook; writes are owner-only", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord), { kinds: { weekly: false } });

    const memberGet = await call(w, "/api/v1/spaces/sp-1/channel", { userId: MEMBER.id });
    assert.equal(memberGet.status, 200);
    assert.equal(memberGet.body.channel.configured, true);
    assert.equal(memberGet.body.channel.can_manage, false);
    assert.deepEqual(memberGet.body.channel.kinds, { rotation: true, review_asked: true, review_done: true, weekly: false });
    assert.equal(memberGet.text.includes("secret-token-value"), false);

    // A member who does not share still gets the pod's channel status (it is pod-level, not theirs).
    const quietGet = await call(w, "/api/v1/spaces/sp-1/channel", { userId: QUIET.id });
    assert.equal(quietGet.status, 200);
    assert.equal(quietGet.body.channel.can_manage, false);

    // Every write refuses a member, and changes nothing.
    for (const [method, path, body] of [
      ["PUT", "/api/v1/spaces/sp-1/channel", { kinds: { weekly: true } }],
      ["POST", "/api/v1/spaces/sp-1/channel/test", undefined],
      ["DELETE", "/api/v1/spaces/sp-1/channel", undefined],
    ] as const) {
      const refused = await call(w, path, { method, userId: MEMBER.id, body });
      assert.equal(refused.status, 403, `${method} ${path} did not refuse a member`);
      assert.equal(refused.body.error, "owner_only");
    }
    assert.equal((dumpTable(w.handle, "pod_channels") as unknown[]).length, 1);
    assert.equal(discord.requests.length, 0, "a refused member triggered a Discord request");

    // An outsider gets 404 on every route, never 403. The owner adds a channel on their pod
    // first so the test is not answered by "no channel".
    void OWNER;
    for (const [method, path, body] of [
      ["GET", "/api/v1/spaces/sp-1/channel", undefined],
      ["PUT", "/api/v1/spaces/sp-1/channel", { webhook_url: webhookUrl(discord) }],
      ["POST", "/api/v1/spaces/sp-1/channel/test", undefined],
      ["DELETE", "/api/v1/spaces/sp-1/channel", undefined],
    ] as const) {
      const refused = await call(w, path, { method, userId: OUTSIDER.id, body });
      assert.equal(refused.status, 404, `${method} ${path} did not answer 404 to an outsider`);
    }
  } finally {
    await discord.close();
  }
});

test("PDC-1: bad webhook addresses are refused with a plain reason and nothing is written", async () => {
  const w = pdcWorld({ DISCORD_WEBHOOK_BASE: "https://discord.com/api/webhooks" });
  for (const bad of [
    "https://evil.example/api/webhooks/1/token",
    "http://discord.com/api/webhooks/1234/token",
    "https://discord.com/api/webhooks/",
    "https://discord.com/api/webhooks/1234/token/../../other",
    "https://discord.com.evil.example/api/webhooks/1234/token",
    "not a url",
  ]) {
    const refused = await call(w, "/api/v1/spaces/sp-1/channel", { method: "PUT", body: { webhook_url: bad } });
    assert.equal(refused.status, 400, `accepted ${JSON.stringify(bad)}`);
    assert.equal(refused.body.error, "webhook_not_allowed");
    assert.equal(typeof refused.body.reason, "string");
    assert.ok(refused.body.reason.length > 0, "no plain reason was given");
  }
  assert.equal((dumpTable(w.handle, "pod_channels") as unknown[]).length, 0, "a refused webhook was written anyway");
});

test("PDC-1: the owner turns kinds on and off, sends a test post and removes the channel", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));

    const toggled = await call(w, "/api/v1/spaces/sp-1/channel", {
      method: "PUT",
      body: { kinds: { rotation: false, review_done: false } },
    });
    assert.equal(toggled.status, 200, JSON.stringify(toggled.body));
    assert.deepEqual(toggled.body.channel.kinds, { rotation: false, review_asked: true, review_done: false, weekly: true });

    const sent = await call(w, "/api/v1/spaces/sp-1/channel/test", { method: "POST" });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.sent, true);
    assert.equal(discord.requests.length, 1, "the test post did not arrive at the stand-in Discord");
    const posted = JSON.parse(discord.requests[0]?.body ?? "{}") as { content?: string; allowed_mentions?: { parse?: unknown[] } };
    assert.ok((posted.content ?? "").includes("Test post"), "the test post has no plain content");
    assert.deepEqual(posted.allowed_mentions, { parse: [] }, "a test post could ping the channel");

    // Removing drops the channel and any queued posts.
    w.handle.raw
      .prepare(
        "INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) " +
          "VALUES ('p1', 'sp-1', 'rotation', 'rot-1', 'queued', '2026-12-15T01:00:00.000Z')",
      )
      .run();
    const removed = await call(w, "/api/v1/spaces/sp-1/channel", { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.equal((dumpTable(w.handle, "pod_channels") as unknown[]).length, 0);
    assert.equal((dumpTable(w.handle, "pod_channel_posts") as unknown[]).length, 0, "queued posts survived the removal");
    const after = await call(w, "/api/v1/spaces/sp-1/channel");
    assert.equal(after.body.channel.configured, false);
    assert.equal(after.body.channel.kinds, null);
  } finally {
    await discord.close();
  }
});

test("PDC-2: the webhook never appears in any response body, header or error of the channel routes", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    const url = webhookUrl(discord, "4321", "very-secret-token");
    const secret = "very-secret-token";
    const responses: { text: string; headers: Headers }[] = [];
    const record = (res: { text: string; headers: Headers }) => {
      responses.push(res);
    };

    record(await call(w, "/api/v1/spaces/sp-1/channel", { method: "PUT", body: { webhook_url: url } }));
    record(await call(w, "/api/v1/spaces/sp-1/channel"));
    record(await call(w, "/api/v1/spaces/sp-1/channel", { userId: MEMBER.id }));
    record(await call(w, "/api/v1/spaces/sp-1/channel/test", { method: "POST" }));
    // Errors while the channel is set: a bad kinds body, then a removal and a stale write.
    record(await call(w, "/api/v1/spaces/sp-1/channel", { method: "PUT", body: { kinds: { rotation: "yes" } } }));
    record(await call(w, "/api/v1/spaces/sp-1/channel", { method: "DELETE" }));
    record(await call(w, "/api/v1/spaces/sp-1/channel/test", { method: "POST" }));

    for (const res of responses) {
      assert.equal(res.text.includes(secret), false, `a response body carried the webhook: ${res.text}`);
      for (const [name, value] of res.headers) {
        assert.equal(value.includes(secret), false, `a response header ${name} carried the webhook`);
      }
    }
    // And nothing logged in delivery_error either.
    const posts = dumpTable(w.handle, "pod_channel_posts") as { delivery_error: string | null }[];
    for (const post of posts) assert.equal((post.delivery_error ?? "").includes(secret), false);
  } finally {
    await discord.close();
  }
});
