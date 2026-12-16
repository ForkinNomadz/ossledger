import { jsonError } from "./http.ts";
import type { Env } from "./env.ts";
import type { Caller } from "./session.ts";
import { AuthFailure, callerFromSession, devMember } from "./session.ts";
import { callerFromToken } from "./tokens.ts";
import type { AuthRequirement } from "./routes.ts";

/**
 * One place decides who is calling and what they are allowed to do.
 *
 * The route table says what a route needs (`auth`); this module answers it. Four things can
 * identify a caller, in this order:
 *
 *   1. an `Authorization: Bearer` personal API token - the only credential a machine gets;
 *   2. the `__Host-session` cookie - a browser that signed in;
 *   3. the development identity header, and only while ENVIRONMENT is "development";
 *   4. nothing, which is a 401 on a route that needs someone.
 *
 * A token never satisfies a session-only route: session routes can delete an account and
 * change where alerts go, and a token that can do that is a token that can do everything
 * (A20). A read token on a write route is a 403, and a revoked token is a 401 because it is
 * no longer a credential at all.
 *
 * State-changing requests that arrive on a session must carry an `Origin` header equal to
 * this instance (tech-spec "Identity") - that is the CSRF guard for the cookie. A token
 * request carries no ambient authority, so it is exempt; so is the development seam, which
 * has no cookie to borrow.
 */

export type Resolution = { ok: true; caller: Caller } | { ok: false; response: Response };

const NEEDS: Record<AuthRequirement, { session: boolean; token: "read" | "write" | null }> = {
  none: { session: false, token: null },
  session: { session: true, token: null },
  "token:read": { session: false, token: "read" },
  "token:write": { session: false, token: "write" },
  "session-or-token:read": { session: true, token: "read" },
  "session-or-token:write": { session: true, token: "write" },
};

/** @param {string} origin @param {string} expected */
function sameOrigin(origin: string, expected: string): boolean {
  try {
    return new URL(origin).origin === new URL(expected).origin;
  } catch {
    return false;
  }
}

/**
 * @param {Request} request
 * @param {Env} env
 * @param {string} now
 * @param {AuthRequirement} requirement
 * @returns {Promise<Resolution>}
 */
export async function resolveCaller(
  request: Request,
  env: Env,
  now: string,
  requirement: AuthRequirement,
): Promise<Resolution> {
  const needs = NEEDS[requirement];
  const hasBearer = request.headers.get("authorization") !== null;

  if (hasBearer) {
    let caller: Caller | null = null;
    try {
      caller = await callerFromToken(env.DB, request, now);
    } catch (error) {
      if (error instanceof AuthFailure) return { ok: false, response: jsonError(error.status, error.code) };
      throw error;
    }
    if (caller === null) return { ok: false, response: jsonError(401, "auth_required") };
    if (needs.token === null) return { ok: false, response: jsonError(403, "session_required") };
    if (needs.token === "write" && caller.permission !== "write") {
      return { ok: false, response: jsonError(403, "insufficient_permission") };
    }
    return { ok: true, caller };
  }

  const fromSession = await callerFromSession(env.DB, request, now);
  if (fromSession !== null) {
    // A token-only route (`token:read` / `token:write`) is not satisfied by a session: the MCP
    // endpoint, for one, exists for a machine, and a browser must not be able to drive it by
    // being signed in. This was a real hole: the resolver only checked what the caller had, not
    // what the route insists on.
    if (needs.session === false && needs.token !== null) {
      return { ok: false, response: jsonError(403, "token_required") };
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      const origin = request.headers.get("origin");
      if (origin === null || !sameOrigin(origin, request.url)) {
        return { ok: false, response: jsonError(403, "origin_mismatch") };
      }
    }
    return { ok: true, caller: fromSession };
  }

  const dev = await devMember(env.DB, request, env, now);
  if (dev !== null) {
    // The M2/M2u seam: development only, no cookie to borrow, no ambient authority - and it is
    // not a token, so a token-only route refuses it for the same reason it refuses a session.
    if (needs.session === false && needs.token !== null) {
      return { ok: false, response: jsonError(403, "token_required") };
    }
    return { ok: true, caller: { member: dev, via: "session", permission: null, sessionIdHash: null, tokenId: null } };
  }

  return { ok: false, response: jsonError(401, "auth_required") };
}
