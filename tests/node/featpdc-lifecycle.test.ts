import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { deletionPlan, scopedTableNames } from "../../src/deletion.ts";
import { dumpTable } from "./sqlite-d1.ts";
import { OWNER, pdcWorld, seedChannel, call, fakeDiscord, webhookUrl } from "./featpdc-helpers.ts";

/**
 * FEAT-PDC (D26), PDC-7: the schema is additive and re-appliable, and deleting a pod removes its
 * channel and queued posts through the schema-read deletion plan.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url).toString());
const SCHEMA = readFileSync(join(ROOT, "schema.sql"), "utf8");
const MARKER = "-- ---------------------------------------------------------------------------\n-- FEAT-PDC: the pod's Discord channel (D26)";
const cut = SCHEMA.indexOf(MARKER);
if (cut < 0) throw new Error("the FEAT-PDC block is not in schema.sql");
const BEFORE = SCHEMA.slice(0, cut);

test("PDC-7: schema.sql is additive and applying it twice to a populated database loses nothing", () => {
  assert.ok(BEFORE.length > 0);
  assert.ok(SCHEMA.slice(cut).includes("pod_channel_posts"));
  assert.doesNotMatch(SCHEMA, /ALTER\s+TABLE/i, "schema.sql alters a table");
  assert.doesNotMatch(SCHEMA, /DROP\s+TABLE/i, "schema.sql drops a table");
  assert.doesNotMatch(SCHEMA, /CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/i, "a CREATE without IF NOT EXISTS");

  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(BEFORE);
  const at = "2026-12-01T00:00:00.000Z";
  db.exec(`
    INSERT INTO users (id, github_id, login, created_at) VALUES ('u1', 1001, 'alice', '${at}');
    INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp1', 'Rocket Pod', 'u1', 'ROCKET', '${at}');
    INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp1', 'u1', 'owner', '${at}');
  `);
  const beforeUsers = Number((db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n);

  assert.doesNotThrow(() => db.exec(SCHEMA), "the new schema did not apply to a database with rows in it");
  assert.doesNotThrow(() => db.exec(SCHEMA), "the new schema did not apply twice");

  // Add rows to the new tables, then apply twice more: they and the old rows survive.
  db.exec(`
    INSERT INTO pod_channels (space_id, webhook_ciphertext, webhook_iv, key_id, updated_at)
      VALUES ('sp1', 'ct', 'iv', '1', '${at}');
    INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at)
      VALUES ('p1', 'sp1', 'weekly', 'k1', 'a post', '${at}');
  `);
  assert.doesNotThrow(() => db.exec(SCHEMA));
  assert.doesNotThrow(() => db.exec(SCHEMA));
  const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  assert.equal(count("users"), beforeUsers);
  assert.equal(count("pod_channels"), 1);
  assert.equal(count("pod_channel_posts"), 1);

  // The tables carry the constraints the spec names.
  assert.throws(
    () => db.exec(`INSERT INTO pod_channels (space_id, webhook_ciphertext, webhook_iv, key_id, updated_at) VALUES ('sp1', 'ct', 'iv', '1', '${at}')`),
    /UNIQUE|PRIMARY|constraint/i,
  );
  assert.throws(
    () =>
      db.exec(
        `INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) VALUES ('p2', 'sp1', 'other', 'k2', 'x', '${at}')`,
      ),
    /CHECK|constraint/i,
  );
  assert.throws(
    () =>
      db.exec(
        `INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) VALUES ('p3', 'sp1', 'weekly', 'k1', 'x', '${at}')`,
      ),
    /UNIQUE|constraint/i,
  );
  db.close();
});

test("PDC-7: the deletion plan scopes both new tables to the pod and removes them with it", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    const scoped = await scopedTableNames(w.handle.db, "spaces");
    assert.ok(scoped.includes("pod_channels"), "the deletion plan does not cover pod_channels");
    assert.ok(scoped.includes("pod_channel_posts"), "the deletion plan does not cover pod_channel_posts");
    const plan = await deletionPlan(w.handle.db, "spaces", "sp-1");
    assert.ok(plan.some((entry) => entry.sql.includes("pod_channel_posts")));
    assert.ok(plan.some((entry) => entry.sql.includes("pod_channels")));

    await seedChannel(w, webhookUrl(discord));
    w.handle.raw
      .prepare(
        "INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) VALUES ('p1', 'sp-1', 'rotation', 'rot-1', 'queued', '2026-12-15T01:00:00.000Z')",
      )
      .run();

    const deleted = await call(w, "/api/v1/spaces/sp-1", { method: "DELETE" });
    assert.equal(deleted.status, 204, "pod deletion left queued posts behind");
    assert.equal((dumpTable(w.handle, "pod_channels") as unknown[]).length, 0, "the channel survived pod deletion");
    assert.equal((dumpTable(w.handle, "pod_channel_posts") as unknown[]).length, 0, "queued posts survived pod deletion");
    assert.equal((dumpTable(w.handle, "spaces") as unknown[]).length, 0);
    void OWNER;
  } finally {
    await discord.close();
  }
});

test("PDC-7: removing the channel drops its queued posts in the same request", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    for (const id of ["a", "b"]) {
      w.handle.raw
        .prepare(
          "INSERT INTO pod_channel_posts (id, space_id, kind, dedup_key, body, created_at) VALUES (?, 'sp-1', 'weekly', ?, 'queued', '2026-12-15T01:00:00.000Z')",
        )
        .run(id, `k-${id}`);
    }
    const removed = await call(w, "/api/v1/spaces/sp-1/channel", { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.equal((dumpTable(w.handle, "pod_channels") as unknown[]).length, 0);
    assert.equal((dumpTable(w.handle, "pod_channel_posts") as unknown[]).length, 0);
  } finally {
    await discord.close();
  }
});

test("PDC-7: an owner cannot leave (no handover), so the channel stays with the pod's owner", async () => {
  const discord = await fakeDiscord();
  try {
    const w = pdcWorld({ DISCORD_WEBHOOK_BASE: discord.webhookBase });
    await seedChannel(w, webhookUrl(discord));
    const refused = await call(w, "/api/v1/spaces/sp-1/members/u-owner", { method: "DELETE" });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "owner_cannot_leave");
    assert.equal((dumpTable(w.handle, "pod_channels") as unknown[]).length, 1, "the channel was lost when its owner tried to leave");
    void OWNER;
  } finally {
    await discord.close();
  }
});
