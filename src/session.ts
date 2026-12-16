import type { Db } from "./d1.ts";
import type { Env } from "./env.ts";
import type { Member } from "./sync.ts";
import { randomToken, sha256Hex, timingSafeEqual } from "./crypto.ts";

/**
 * Sessions: a cookie the browser carries, a hash in the database.
 *
 * docs/tech-spec.md, "Identity": cookie `__Host-session`, HttpOnly, Secure, SameSite=Lax,
 * 30-day lifetime; the database holds only a SHA-256 hash of the session id. The cookie
 * value is the only copy of the id - if the row is deleted the cookie is worthless, which
 * is what "sign out" and "delete account" rely on.
 *
 * The `__Host-` prefix makes the browser require Secure, no Domain attribute and Path=/, so
 * a subdomain cannot set or overwrite this cookie.
 */

export const SESSION_COOKIE = "__Host-session";
export const STATE_COOKIE = "__Host-oauth-state";
const SESSION_DAYS = 30;
const STATE_MINUTES = 10;

/** The user-facing shape of the caller, resolved on every authenticated request. */
export interface Caller {
  member: Member;
  /** How the caller proved who they are. */
  via: "session" | "token";
  /** Token permission, when the caller used one. */
  permission: "read" | "write" | null;
  sessionIdHash: string | null;
  /** The personal API token's id, when the caller used one; the MCP call log keys on it. */
  tokenId: string | null;
}

export class AuthFailure extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (header === null || header === "") return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const equals = trimmed.indexOf("=");
    if (equals === -1) continue;
    if (trimmed.slice(0, equals) === name) return decodeURIComponent(trimmed.slice(equals + 1));
  }
  return null;
}

export function cookie(
  name: string,
  value: string,
  options: { maxAgeSeconds: number; secure?: boolean },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${options.maxAgeSeconds}`,
  ];
  // A `__Host-` cookie MUST be Secure, whatever the scheme: a browser rejects the cookie
  // outright otherwise. Chrome and Firefox both treat localhost as a trustworthy origin, so
  // a local http checkout still works - which is why this is not conditioned on https.
  parts.push("Secure");
  return parts.join("; ");
}

export function clearedCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`;
}

/**
 * Create a session for a member and return the cookie value.
 * @param {Db} db
 * @param {string} userId
 * @param {string} now
 * @returns {Promise<{ id: string, expiresAt: string }>}
 */
export async function createSession(db: Db, userId: string, now: string): Promise<{ id: string; expiresAt: string }> {
  const id = randomToken(32);
  const expiresAt = new Date(Date.parse(now) + SESSION_DAYS * 86_400_000).toISOString();
  await db
    .prepare("INSERT INTO sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(id), userId, now, expiresAt)
    .run();
  return { id, expiresAt };
}

/**
 * Resolve the session cookie, if any, to a member. Expired sessions are refused and left
 * for the cleanup the nightly run does; nothing is extended on use.
 * @param {Db} db
 * @param {Request} request
 * @param {string} now
 * @returns {Promise<Caller | null>}
 */
export async function callerFromSession(db: Db, request: Request, now: string): Promise<Caller | null> {
  const id = readCookie(request, SESSION_COOKIE);
  if (id === null || id === "") return null;
  const idHash = await sha256Hex(id);

  const row = await db
    .prepare(
      "SELECT s.id_hash AS id_hash, s.expires_at AS expires_at, u.id AS user_id, u.github_id AS github_id, u.login AS login " +
        "FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?",
    )
    .bind(idHash)
    .first<{ id_hash: string; expires_at: string; user_id: string; github_id: string; login: string }>();

  if (row === null || row.expires_at <= now) return null;
  return {
    member: { id: row.user_id, githubId: row.github_id, login: row.login },
    via: "session",
    permission: null,
    sessionIdHash: row.id_hash,
    tokenId: null,
  };
}

/** @param {Db} db @param {string} sessionIdHash */
export async function deleteSession(db: Db, sessionIdHash: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(sessionIdHash).run();
}

/* --------------------------------------------------------------------------- */
/* The CSRF state of the sign-in flow                                            */
/* --------------------------------------------------------------------------- */

/**
 * The OAuth `state` is a nonce held in a short-lived cookie and echoed in the query.
 *
 * The spec says only that the callback checks the state value it issued. A cookie
 * double-submit needs no table and no secret: the authorise request sets the cookie,
 * GitHub sends the same value back, and the callback compares the two in constant time.
 * Another site cannot set this cookie on our origin (SameSite=Lax plus the `__Host-`
 * prefix), so it cannot make a victim's browser complete a flow it did not start.
 * @returns {{ nonce: string, cookie: string }}
 */
export function issueState(): { nonce: string, cookie: string } {
  const nonce = randomToken(32);
  return { nonce, cookie: cookie(STATE_COOKIE, nonce, { maxAgeSeconds: STATE_MINUTES * 60 }) };
}

/**
 * @param {Request} request
 * @param {string} presented the `state` query value
 * @returns {boolean}
 */
export function checkState(request: Request, presented: string): boolean {
  const held = readCookie(request, STATE_COOKIE);
  if (held === null || held === "" || presented === "") return false;
  return timingSafeEqual(held, presented);
}

/* --------------------------------------------------------------------------- */
/* Dev seam                                                                      */
/* --------------------------------------------------------------------------- */

/**
 * The M2/M2u development identity, unchanged in shape and still only available when
 * ENVIRONMENT is "development": a header names a GitHub id and login, and the member row
 * is created on first use. A deployed instance has no path through this.
 * @param {Db} db
 * @param {Request} request
 * @param {Env} env
 * @param {string} now
 * @returns {Promise<Member | null>}
 */
export async function devMember(db: Db, request: Request, env: Env, now: string): Promise<Member | null> {
  if (env.ENVIRONMENT !== "development") return null;
  const headerId = request.headers.get("x-ossledger-dev-github-id") ?? "";
  // An unset variable is the same as an empty one here, and neither names anybody.
  const githubId = headerId !== "" ? headerId : (env.DEV_USER_GITHUB_ID ?? "");
  const headerLogin = request.headers.get("x-ossledger-dev-login") ?? "";
  const login = headerLogin !== "" ? headerLogin : (env.DEV_USER_LOGIN ?? "");
  if (githubId === "" || login === "") return null;
  return ensureUser(db, githubId, login, now);
}

/** @param {Db} db @param {string} githubId @param {string} login @param {string} now */
export async function ensureUser(db: Db, githubId: string, login: string, now: string): Promise<Member> {
  const existing = await db
    .prepare("SELECT id, github_id, login FROM users WHERE github_id = ?")
    .bind(githubId)
    .first<{ id: string; github_id: string; login: string }>();

  if (existing !== null) {
    if (existing.login !== login) {
      await db.prepare("UPDATE users SET login = ? WHERE id = ?").bind(login, existing.id).run();
    }
    return { id: existing.id, githubId, login };
  }

  const id = crypto.randomUUID();
  await db
    .prepare("INSERT INTO users (id, github_id, login, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, githubId, login, now)
    .run();
  return { id, githubId, login };
}
