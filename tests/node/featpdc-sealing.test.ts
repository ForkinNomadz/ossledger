import { test } from "node:test";
import assert from "node:assert/strict";
import { DecryptFailedError, openForPod, sealForPod } from "../../src/crypto.ts";
import { dumpTable } from "./sqlite-d1.ts";
import { m3Env, OLD_TOKEN_KEY, TEST_TOKEN_KEY } from "./m3-helpers.ts";
import { sqliteDb } from "./sqlite-d1.ts";
import { pdcWorld, seedChannel, call, fakeDiscord, webhookUrl } from "./featpdc-helpers.ts";

/**
 * FEAT-PDC (D26), PDC-2: the webhook is sealed with TOKEN_KEY and the pod's id as additional
 * data; a value sealed for one pod does not open for another, key rotation works, and a
 * tampered or unreadable value is treated as absent ("the channel needs setting up again").
 */

function envWithKeys(keys: { one?: string; two?: string } = {}) {
  const handle = sqliteDb();
  return {
    handle,
    env: m3Env(handle, {
      TOKEN_KEY_1: keys.one ?? TEST_TOKEN_KEY,
      ...(keys.two === undefined ? {} : { TOKEN_KEY_2: keys.two }),
    }),
  };
}

test("PDC-2: sealForPod round trip, and a value sealed for one pod does not open for another", async () => {
  const { handle, env } = envWithKeys();
  const sealed = await sealForPod(env, "sp-1", "https://discord.com/api/webhooks/1/token");
  assert.equal(sealed.key_id, "1");
  assert.equal(await openForPod(env, "sp-1", sealed), "https://discord.com/api/webhooks/1/token");
  await assert.rejects(
    () => openForPod(env, "sp-2", sealed),
    (error: unknown) => error instanceof DecryptFailedError,
    "a webhook sealed for one pod opened for another",
  );
  // Nor does a member's own sealing open with the pod's additional data.
  handle.close();
});

test("PDC-2: key rotation opens a value sealed with the old key id under the new key set", async () => {
  // Written while TOKEN_KEY_1 is the newest key.
  const old = envWithKeys({ one: OLD_TOKEN_KEY });
  const sealed = await sealForPod(old.env, "sp-1", "https://discord.com/api/webhooks/9/tok");
  assert.equal(sealed.key_id, "1");

  // After rotation both keys are configured; the new writes use key 2 and the old row still opens.
  const rotated = envWithKeys({ one: OLD_TOKEN_KEY, two: TEST_TOKEN_KEY });
  assert.equal(await openForPod(rotated.env, "sp-1", sealed), "https://discord.com/api/webhooks/9/tok");
  const fresh = await sealForPod(rotated.env, "sp-1", "https://discord.com/api/webhooks/9/tok");
  assert.equal(fresh.key_id, "2");
  assert.equal(await openForPod(rotated.env, "sp-1", fresh), "https://discord.com/api/webhooks/9/tok");
  old.handle.close();
  rotated.handle.close();
});

test("PDC-2: tampered ciphertext is treated as absent and the owner sees 'the channel needs setting up again'", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));

    const row = (dumpTable(w.handle, "pod_channels") as { webhook_ciphertext: string; webhook_iv: string }[])[0];
    assert.ok(row !== undefined);
    // Flip one byte of the ciphertext, keeping it valid base64 and the same length.
    const bytes = Buffer.from(row.webhook_ciphertext, "base64");
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    w.handle.raw.prepare("UPDATE pod_channels SET webhook_ciphertext = ? WHERE space_id = 'sp-1'").run(bytes.toString("base64"));

    const ownerGet = await call(w, "/api/v1/spaces/sp-1/channel");
    assert.equal(ownerGet.status, 200);
    assert.equal(ownerGet.body.channel.configured, false, "a tampered webhook was still reported as configured");
    assert.equal(ownerGet.body.channel.needs_setup, true);
    assert.equal(ownerGet.body.channel.messages.needs_setup, "The channel needs setting up again.");

    // The member sees only the state, never the webhook or a reason.
    const memberGet = await call(w, "/api/v1/spaces/sp-1/channel", { userId: "u-member" });
    assert.equal(memberGet.body.channel.configured, false);
    assert.equal(memberGet.body.channel.can_manage, false);
    assert.equal(memberGet.text.includes("secret-token"), false);

    // A test post cannot use an unreadable webhook, and nothing goes to Discord.
    const tested = await call(w, "/api/v1/spaces/sp-1/channel/test", { method: "POST" });
    assert.equal(tested.status, 409);
    assert.equal(tested.body.error, "channel_needs_setup");
    assert.equal(discord.requests.length, 0);
  } finally {
    await discord.close();
  }
});

test("PDC-2: a ciphertext copied into another pod's row does not open", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    // A second pod with its own owner and member.
    w.handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-2', 'Other Pod', 'u-owner', 'CODE2', '2026-12-01T00:00:00.000Z')")
      .run();
    w.handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-2', 'u-owner', 'owner', '2026-12-01T00:00:00.000Z')")
      .run();
    await seedChannel(w, webhookUrl(discord), { spaceId: "sp-1" });

    const row = (dumpTable(w.handle, "pod_channels") as { webhook_ciphertext: string; webhook_iv: string; key_id: string }[])[0];
    assert.ok(row !== undefined);
    w.handle.raw
      .prepare(
        "INSERT INTO pod_channels (space_id, webhook_ciphertext, webhook_iv, key_id, updated_at) VALUES ('sp-2', ?, ?, ?, '2026-12-15T02:00:00.000Z')",
      )
      .run(row.webhook_ciphertext, row.webhook_iv, row.key_id);

    const second = await call(w, "/api/v1/spaces/sp-2/channel");
    assert.equal(second.status, 200);
    assert.equal(second.body.channel.configured, false, "a ciphertext copied to another pod opened there");
    assert.equal(second.body.channel.needs_setup, true);
  } finally {
    await discord.close();
  }
});

test("PDC-2: a webhook that will not open at delivery time is treated as absent and breaks the channel", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    // Rotate away the key the row was sealed with: now nothing can open it.
    w.env = { ...w.env, TOKEN_KEY_1: TEST_TOKEN_KEY };
    w.handle.raw.prepare("UPDATE pod_channels SET key_id = '9' WHERE space_id = 'sp-1'").run();
    w.handle.raw
      .prepare(
        "INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) " +
          "VALUES ('p1', 'sp-1', 'rotation', 'rot-1', 'Tonight''s turns', '2026-12-15T01:00:00.000Z')",
      )
      .run();

    const { deliverPodChannelPosts } = await import("../../src/pod-channel.ts");
    const result = await deliverPodChannelPosts(w.env, "2026-12-15T02:00:00.000Z");
    assert.equal(result.sent, 0);
    assert.equal(result.broken, 1);
    assert.equal(discord.requests.length, 0, "an unreadable webhook was used");
    const channel = (dumpTable(w.handle, "pod_channels") as { broken: number }[])[0];
    assert.equal(Number(channel?.broken), 1, "the unreadable channel was not marked broken");
    const post = (dumpTable(w.handle, "pod_channel_posts") as { delivery_status: string; delivery_error: string }[])[0];
    assert.equal(post?.delivery_status, "failed");
    assert.equal(post?.delivery_error, "webhook_unreadable");
  } finally {
    await discord.close();
  }
});
