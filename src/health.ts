import { json } from "./http.ts";
import type { Env } from "./env.ts";

/** Bumped with the release tag; reported by /health only. */
const SERVICE_VERSION = "0.1.0";

/**
 * GET /health - liveness plus the time of the last successful sync run.
 *
 * A23 (unauth GET /health): the body carries no login, no user id and no
 * per-member field, and the handler reads no cookie. Everything here is either a
 * constant or fleet-wide aggregate state.
 */
export async function health(env: Env): Promise<Response> {
  let lastSuccessfulSyncAt: string | null = null;
  let database = "ok";

  try {
    const row = await env.DB.prepare(
      "SELECT finished_at FROM sync_runs WHERE status = 'ok' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1",
    ).first<{ finished_at: string | null }>();
    lastSuccessfulSyncAt = row?.finished_at ?? null;
  } catch {
    // Fail visible, never silent: the route stays up and says the ledger is
    // unreachable instead of answering a cheerful 200 that hides a dead database.
    database = "unavailable";
  }

  return json(
    200,
    {
      status: "ok",
      service: "ossledger",
      version: SERVICE_VERSION,
      database,
      last_successful_sync_at: lastSuccessfulSyncAt,
    },
    { "cache-control": "no-store" },
  );
}
