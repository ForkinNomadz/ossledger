import type { Env } from "../../src/env.ts";
import type { Member } from "../../src/sync.ts";
import type { SqliteDb } from "./sqlite-d1.ts";
import { sealForMember } from "../../src/crypto.ts";
import { createSession } from "../../src/session.ts";

/**
 * Test helpers for M3: a real sealed token, a real session cookie, and an environment with
 * a real encryption key.
 *
 * Nothing here invents a shortcut around the product: the token is sealed by the same
 * function the sign-in callback uses and stored in the same row, and the cookie value is a
 * session row created by the same function, so a test that passes with these would pass with
 * a browser that had actually signed in.
 */

/**
 * Two valid TOKEN_KEY values: base64 of exactly 32 bytes. Not secrets - they exist only in
 * tests, and they are generated rather than typed so their length cannot drift.
 */
export const TEST_TOKEN_KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
export const OLD_TOKEN_KEY = Buffer.from("fedcba9876543210fedcba9876543210").toString("base64");

export const OAUTH_CLIENT_ID = "test-client-id";
export const OAUTH_CLIENT_SECRET = "test-client-secret";

/**
 * @param {SqliteDb} handle
 * @param {Partial<Env>} [overrides]
 * @returns {Env}
 */
export function m3Env(handle: SqliteDb, overrides: Partial<Env> = {}): Env {
  return {
    DB: handle.db,
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "http://fake.local",
    DEV_USER_GITHUB_ID: "",
    DEV_USER_LOGIN: "",
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
    GITHUB_OAUTH_BASE: "http://fake.local",
    OAUTH_CLIENT_ID,
    OAUTH_CLIENT_SECRET,
    INSTANCE_URL: "https://ossledger.test",
    OWNER_GITHUB_ID: "1001",
    TOKEN_KEY_1: TEST_TOKEN_KEY,
    ...overrides,
  };
}

/**
 * Seal a token into `tokens` for a user, exactly as the sign-in callback does.
 * @param {SqliteDb} handle
 * @param {Env} env
 * @param {string} userId
 * @param {string} token
 * @param {"valid" | "invalid"} [status]
 */
export async function storeToken(
  handle: SqliteDb,
  env: Env,
  userId: string,
  token: string,
  status: "valid" | "invalid" = "valid",
): Promise<void> {
  const sealed = await sealForMember(env, userId, token);
  handle.raw
    .prepare(
      "INSERT INTO tokens (user_id, ciphertext, iv, key_id, status, last_verified_at, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET ciphertext = excluded.ciphertext, " +
        "iv = excluded.iv, key_id = excluded.key_id, status = excluded.status",
    )
    .run(userId, sealed.ciphertext, sealed.iv, sealed.key_id, status, "2026-12-11T00:00:00.000Z", "2026-12-11T00:00:00.000Z");
}

/**
 * A real session row, and the cookie header a browser would send.
 * @param {SqliteDb} handle
 * @param {string} userId
 * @returns {Promise<string>}
 */
export async function sessionCookie(handle: SqliteDb, userId: string): Promise<string> {
  const session = await createSession(handle.db, userId, "2026-12-11T00:00:00.000Z");
  return `__Host-session=${session.id}`;
}

/** @param {SqliteDb} handle @param {{ id: string, githubId: string, login: string }} member */
export function seedUser(handle: SqliteDb, member: Member & { githubId: string }): void {
  handle.raw
    .prepare("INSERT OR REPLACE INTO users (id, github_id, login, created_at) VALUES (?, ?, ?, ?)")
    .run(member.id, member.githubId, member.login, "2026-12-01T00:00:00.000Z");
}
