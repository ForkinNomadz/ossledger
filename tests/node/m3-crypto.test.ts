import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { DecryptFailedError, openForMember, sealForMember } from "../../src/crypto.ts";
import { m3Env, OLD_TOKEN_KEY, TEST_TOKEN_KEY } from "./m3-helpers.ts";

/**
 * A2 and A22: what a dump of the database shows, and what happens to a ciphertext that is
 * moved into another member's row.
 *
 * A2 (dump `tokens` and `alert_prefs`): ciphertext only; decrypt fails with a wrong key; the
 * stored bytes are not the base64 of the plain value. A22: copy A's ciphertext and iv into
 * B's row - the decrypt fails, because the member's id is the additional authenticated data.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };
const PLAINTEXT = "gho_a_test_token_value_that_must_never_appear_in_a_dump";

function fresh(): SqliteDb {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  return handle;
}

test("a stored token is ciphertext only, and cannot be read with the wrong key", async () => {
  const handle = fresh();
  const env = m3Env(handle);

  const sealed = await sealForMember(env, A.id, PLAINTEXT);
  handle.raw
    .prepare("INSERT INTO tokens (user_id, ciphertext, iv, key_id, status, created_at) VALUES (?, ?, ?, ?, 'valid', ?)")
    .run(A.id, sealed.ciphertext, sealed.iv, sealed.key_id, "2026-12-11T00:00:00.000Z");

  const dump = JSON.stringify(handle.raw.prepare("SELECT * FROM tokens").all());
  assert.equal(dump.includes(PLAINTEXT), false, "the plaintext is in the table");
  assert.equal(dump.includes(Buffer.from(PLAINTEXT).toString("base64")), false, "the stored bytes are base64 of the plaintext");
  assert.equal(dump.includes(TEST_TOKEN_KEY), false, "the key is in the table");

  // Right key, right member: it opens.
  assert.equal(await openForMember(env, A.id, sealed), PLAINTEXT);

  // A different key material under the same id fails.
  const wrongKey = m3Env(handle, { TOKEN_KEY_1: Buffer.from("ffffffffffffffffffffffffffffffff").toString("base64") }); // secret-scan:allow - a generated test key, not a credential
  await assert.rejects(
    async () => openForMember(wrongKey, A.id, sealed),
    (error: unknown) => error instanceof DecryptFailedError,
    "a ciphertext opened with the wrong key",
  );

  // A key id that is no longer configured fails the same way, rather than throwing something
  // the caller might mistake for a bug.
  const rotated = m3Env(handle, { TOKEN_KEY_1: TEST_TOKEN_KEY });
  await assert.rejects(
    async () => openForMember(rotated, A.id, { ...sealed, key_id: "99" }),
    (error: unknown) => error instanceof DecryptFailedError,
  );
  handle.close();
});

test("A22: A's ciphertext in B's row does not decrypt", async () => {
  const handle = fresh();
  const env = m3Env(handle);

  const sealedForA = await sealForMember(env, A.id, PLAINTEXT);
  // The attack: copy the two stored columns into another member's row, keeping the key id.
  handle.raw
    .prepare("INSERT INTO tokens (user_id, ciphertext, iv, key_id, status, created_at) VALUES (?, ?, ?, ?, 'valid', ?)")
    .run(B.id, sealedForA.ciphertext, sealedForA.iv, sealedForA.key_id, "2026-12-11T00:00:00.000Z");

  const row = handle.raw
    .prepare("SELECT ciphertext, iv, key_id FROM tokens WHERE user_id = ?")
    .get(B.id) as { ciphertext: string; iv: string; key_id: string };

  await assert.rejects(
    async () => openForMember(env, B.id, row),
    (error: unknown) => error instanceof DecryptFailedError,
    "another member's ciphertext decrypted in B's row",
  );
  // And it still opens for the member it was written for, so the test above is about the
  // binding and not about a broken ciphertext.
  assert.equal(await openForMember(env, A.id, row), PLAINTEXT);
  handle.close();
});

test("two seals of the same value differ: a fresh IV every write", async () => {
  const handle = fresh();
  const env = m3Env(handle);
  const first = await sealForMember(env, A.id, PLAINTEXT);
  const second = await sealForMember(env, A.id, PLAINTEXT);

  assert.notEqual(first.iv, second.iv, "the IV was reused");
  assert.notEqual(first.ciphertext, second.ciphertext, "the same plaintext produced the same ciphertext");
  assert.equal(Buffer.from(first.iv, "base64").length, 12, "the IV is not 96 bits");
  handle.close();
});

test("no key configured is an error the caller sees, not a plaintext fallback", async () => {
  const handle = fresh();
  const env = m3Env(handle, { TOKEN_KEY_1: "" });
  await assert.rejects(
    async () => sealForMember(env, A.id, PLAINTEXT),
    (error: unknown) => error instanceof Error && error.name === "CryptoUnavailableError",
  );
  handle.close();
});

test("the newest key seals, and an older one still opens its rows", async () => {
  const handle = fresh();
  const oldKey = OLD_TOKEN_KEY;
  const withOld = m3Env(handle, { TOKEN_KEY_1: oldKey });
  const sealedUnderOne = await sealForMember(withOld, A.id, PLAINTEXT);
  assert.equal(sealedUnderOne.key_id, "1");

  const rotated = m3Env(handle, { TOKEN_KEY_1: oldKey, TOKEN_KEY_2: TEST_TOKEN_KEY });
  const sealedUnderTwo = await sealForMember(rotated, A.id, PLAINTEXT);
  assert.equal(sealedUnderTwo.key_id, "2", "a new write did not use the newest key");
  assert.equal(await openForMember(rotated, A.id, sealedUnderOne), PLAINTEXT);
  assert.equal(await openForMember(rotated, A.id, sealedUnderTwo), PLAINTEXT);
  handle.close();
});
