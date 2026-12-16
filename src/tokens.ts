import type { Db } from "./d1.ts";
import type { Member } from "./sync.ts";
import { randomToken, sha256Hex } from "./crypto.ts";
import type { Caller } from "./session.ts";
import { AuthFailure } from "./session.ts";

/**
 * Personal API tokens, for the Hermes Desktop panel, MCP clients and a member's own agent.
 *
 * docs/tech-spec.md "Identity": created in settings, shown once, stored hashed, revocable,
 * two permissions - `read` (the default) and `write` (may record contributions and
 * claim/release tasks). Sent as `Authorization: Bearer <token>`.
 *
 * The token value exists in the response to its creation and nowhere else: the database
 * holds a SHA-256 hash, so a dump of `api_tokens` cannot be replayed (A2, A20). Revocation
 * sets `revoked_at`; every check looks at it, so a revoked token stops at the next request.
 */

const TOKEN_PREFIX = "ol_";
export type TokenPermission = "read" | "write";

export interface TokenRow {
  id: string;
  name: string;
  permission: TokenPermission;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface CreatedToken {
  id: string;
  name: string;
  permission: TokenPermission;
  created_at: string;
  /** The only time the value is ever returned. */
  token: string;
}

/**
 * @param {Db} db
 * @param {Member} member
 * @param {{ name: string, permission: TokenPermission }} input
 * @param {string} now
 * @returns {Promise<CreatedToken>}
 */
export async function createToken(
  db: Db,
  member: Member,
  input: { name: string; permission: TokenPermission },
  now: string,
): Promise<CreatedToken> {
  const id = crypto.randomUUID();
  const value = `${TOKEN_PREFIX}${randomToken(32)}`;
  await db
    .prepare(
      "INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id, member.id, await sha256Hex(value), input.name, input.permission, now)
    .run();
  return { id, name: input.name, permission: input.permission, created_at: now, token: value };
}

/**
 * @param {Db} db
 * @param {Member} member
 * @returns {Promise<TokenRow[]>}
 */
export async function listTokens(db: Db, member: Member): Promise<TokenRow[]> {
  const rows = (
    await db
      .prepare(
        "SELECT id, name, permission, created_at, last_used_at, revoked_at FROM api_tokens " +
          "WHERE user_id = ? ORDER BY created_at DESC, id DESC",
      )
      .bind(member.id)
      .all<TokenRow>()
  ).results;
  return rows;
}

/**
 * Revoke one of the caller's own tokens. Another member's id answers false, so the route
 * says 404 and an id cannot be probed with.
 * @param {Db} db
 * @param {Member} member
 * @param {string} id
 * @param {string} now
 * @returns {Promise<boolean>}
 */
export async function revokeToken(db: Db, member: Member, id: string, now: string): Promise<boolean> {
  const existing = await db
    .prepare("SELECT id, revoked_at FROM api_tokens WHERE id = ? AND user_id = ?")
    .bind(id, member.id)
    .first<{ id: string; revoked_at: string | null }>();
  if (existing === null) return false;
  if (existing.revoked_at === null) {
    await db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ?").bind(now, id, member.id).run();
  }
  return true;
}

/**
 * Resolve an `Authorization: Bearer` header to a caller.
 *
 * A revoked token answers 401, not 403: it is no longer a credential at all. A token used
 * for something its permission does not cover is refused by the route, which knows the
 * permission it needs (A20).
 * @param {Db} db
 * @param {Request} request
 * @param {string} now
 * @returns {Promise<Caller | null>}
 */
export async function callerFromToken(db: Db, request: Request, now: string): Promise<Caller | null> {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match === null) throw new AuthFailure(401, "invalid_token");

  const value = (match[1] ?? "").trim();
  if (!value.startsWith(TOKEN_PREFIX)) throw new AuthFailure(401, "invalid_token");

  const row = await db
    .prepare(
      "SELECT t.id AS id, t.permission AS permission, t.revoked_at AS revoked_at, " +
        "u.id AS user_id, u.github_id AS github_id, u.login AS login " +
        "FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?",
    )
    .bind(await sha256Hex(value))
    .first<{
      id: string;
      permission: TokenPermission;
      revoked_at: string | null;
      user_id: string;
      github_id: string;
      login: string;
    }>();

  if (row === null) throw new AuthFailure(401, "invalid_token");
  if (row.revoked_at !== null) throw new AuthFailure(401, "revoked_token");

  await db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").bind(now, row.id).run();

  return {
    member: { id: row.user_id, githubId: row.github_id, login: row.login },
    via: "token",
    permission: row.permission,
    sessionIdHash: null,
    tokenId: row.id,
  };
}
