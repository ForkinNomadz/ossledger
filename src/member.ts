import { jsonError } from "./http.ts";
import type { Env } from "./env.ts";
import type { Member } from "./sync.ts";
import { devMember, ensureUser } from "./session.ts";

/**
 * The M2/M2u development identity seam, kept as a compatibility shim over src/session.ts.
 *
 * In M3 the real resolver is src/auth.ts (token, then session, then - in development only -
 * this seam). This module remains because the M2 tests address it directly, and because the
 * rule it enforces is the one that matters: with ENVIRONMENT not "development" there is no
 * way to be anyone by naming a header, and the answer says so.
 */

export interface Identity {
  member: Member;
}

export interface IdentityFailure {
  response: Response;
}

export { ensureUser };

export async function resolveDevMember(
  request: Request,
  env: Env,
  now: string,
): Promise<Identity | IdentityFailure> {
  const member = await devMember(env.DB, request, env, now);
  if (member === null) {
    return {
      response: jsonError(401, env.ENVIRONMENT === "development" ? "dev_identity_missing" : "auth_not_configured", {
        "cache-control": "no-store",
      }),
    };
  }
  return { member };
}
