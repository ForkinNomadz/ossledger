import type { Env } from "./env.ts";
import type { Member } from "./sync.ts";
import { newBudget, createGithubClient } from "./github.ts";
import { githubApiBase } from "./hosts.ts";
import { countingDb, runSyncChunk, type SyncChunkResult } from "./sync.ts";
import { readMemberToken } from "./oauth.ts";
// lane B / M5: delivery of anything the chunk raised, for a member who opted in.
import { deliverPending, sweepCheckRuns } from "./alerts.ts";
// FEAT-1 (D22): one followed repository's daily refresh, inside the tick's own budgets.
import {
  FOLLOWED_CALLS_PER_TICK,
  FOLLOWED_QUERY_ALLOWANCE,
  refreshFollowedForMember,
  type RefreshResult,
} from "./followed.ts";
// FEAT-PDC (D26): the pod's Discord channel queue is delivered here, oldest first, at most two a
// tick, only when the tick has the query room for it.
import { deliverPodChannelPosts, type PodDeliveryResult } from "./pod-channel.ts";

/**
 * The sync tick: one Cron Trigger, one member, one chunk (tech-spec "Sync").
 *
 * "picks the member with the oldest cursor and does one chunk" is the whole rule, and the
 * cursor is the fairness queue: whoever has gone longest without a turn goes next, so a
 * member with 500 pull requests cannot starve a member with five. A member with no cursor at
 * all (just signed up) sorts first.
 *
 * Three things this deliberately does not do:
 *  - it does not fan out. One tick is one chunk, so the free tier's 10-call and 40-query
 *    budgets are spent by exactly one member's work.
 *  - it does not touch a member whose token is missing or invalid. Their sync has stopped,
 *    and the route that stopped it already raised the alert; ticking them would spend calls
 *    to learn the same 401 again.
 *  - it does not throw. A cron that throws is a cron that keeps throwing; a failure is
 *    recorded on the run row and the next tick tries the next member.
 */

export const SYNC_CALL_BUDGET = 10;

export interface TickResult {
  /** False when there was nobody to sync (no member with a valid token). */
  ran: boolean;
  member: string | null;
  result: SyncChunkResult | null;
  error: string | null;
  /**
   * FEAT-1: the followed-repository refresh this tick made, or why it made none. `deferred`
   * means the tick's sync chunk had already spent the room the free tier's 50 D1 queries a
   * invocation leave (A38), and the next tick will take it.
   */
  followed: RefreshResult | "deferred" | "nothing_due" | null;
  /** FEAT-PDC (D26): what the pod's Discord channel delivery did this tick, or null when it had no room. */
  pod_channel: PodDeliveryResult | null;
}

interface TickRow {
  id: string;
  github_id: string;
  login: string;
  oldest: string | null;
}

/**
 * @param {Env} env
 * @param {string} now
 * @returns {Promise<TickResult>}
 */
export async function runSyncTick(env: Env, now: string): Promise<TickResult> {
  const queries = countingDb(env.DB, 50);
  env = { ...env, DB: queries.db };
  // The member with a valid token whose sync went longest without attention. `COALESCE` puts
  // a member with no cursor at all ahead of everyone: their first import matters most.
  const row = await env.DB.prepare(
    "SELECT u.id AS id, u.github_id AS github_id, u.login AS login, MIN(c.updated_at) AS oldest " +
      "FROM users u " +
      "JOIN tokens t ON t.user_id = u.id AND t.status = 'valid' " +
      "LEFT JOIN sync_cursors c ON c.user_id = u.id " +
      "GROUP BY u.id ORDER BY COALESCE(MIN(c.updated_at), '') ASC, u.id ASC LIMIT 1",
  ).first<TickRow>();

  if (row === null) {
    // FEAT-PDC (D26): nobody to sync, but the pod's channel queue still needs its tick.
    const podChannel = await deliverPodChannelAfterTick(env, now, queries.reserve());
    return { ran: false, member: null, result: null, error: null, followed: null, pod_channel: podChannel };
  }

  const member: Member = { id: row.id, githubId: row.github_id, login: row.login };

  const stored = await readMemberToken(env, env.DB, member.id);
  if (stored === null || stored.status !== "valid" || stored.token === "") {
    const podChannel = await deliverPodChannelAfterTick(env, now, queries.reserve());
    return { ran: false, member: member.id, result: null, error: "token_unavailable", followed: null, pod_channel: podChannel };
  }

  const base = githubApiBase(env);
  const client = createGithubClient({ base, token: stored.token, budget: newBudget(SYNC_CALL_BUDGET) });

  try {
    const result = await runSyncChunk({ db: env.DB, github: client, member, now: () => now });
    // ---- lane B / M5: deliver what this chunk raised ---------------------------
    // Every ten minutes at most, and only for a member who opted in; a member who has not
    // gives one query that finds nothing. A delivery failure is recorded on the alert and
    // never retried here, so a dead webhook cannot become a request loop.
    await deliverPending(env, member.id, now).catch(() => undefined);
    // ---- end lane B / M5 -------------------------------------------------------
    // ---- FEAT-1: one followed repository, on this member's own token ------------
    await sweepChecksAfterTick(env, now);
    const followed = result.status === "token_invalid" || result.status === "rate_limited"
      ? null
      : await refreshFollowedAfterTick(env, member, stored.token, now, result.queries, SYNC_CALL_BUDGET - result.githubCalls, queries.reserve());
    const podChannel = await deliverPodChannelAfterTick(env, now, queries.reserve());
    return { ran: true, member: member.id, result, error: result.error, followed, pod_channel: podChannel };
  } catch (error) {
    // runSyncChunk records its own failures; reaching here means something outside it broke.
    await sweepChecksAfterTick(env, now);
    const podChannel = await deliverPodChannelAfterTick(env, now, queries.reserve());
    return {
      ran: false,
      member: member.id,
      result: null,
      error: error instanceof Error ? error.message : String(error),
      followed: null,
      pod_channel: podChannel,
    };
  }
}

/**
 * D1 queries a tick must not spend: the check-runs sweep's measured worst case, and the Discord
 * delivery that runs before it. Held back so the followed-repo refresh cannot be the reason a
 * free-tier invocation is refused its last queries.
 */
export const TICK_QUERY_RESERVES = { sweep: 8, delivery: 4 } as const;

/**
 * Is there room for one followed-repository refresh in this tick (A38)?
 *
 * The free tier allows 50 D1 queries per invocation. The sync chunk's own count is known once it
 * has run, so the room is what is left after it and after the two jobs that run around it. A
 * chunk that spent its 40 leaves nothing, which is the normal case at the ceiling - the refresh
 * is then deferred to the next tick rather than overrunning the invocation.
 * @param {number} chunkQueries the queries the tick's sync chunk used
 * @returns {boolean}
 */
export function followedHasRoom(chunkQueries: number): boolean {
  const room = 50 - chunkQueries - TICK_QUERY_RESERVES.sweep - TICK_QUERY_RESERVES.delivery;
  return room >= FOLLOWED_QUERY_ALLOWANCE;
}

/**
 * The tick's followed-repository step: one due repository, on the tick's own member and their
 * own token, only when the tick has the query room for it. It never throws and never fails the
 * tick: a repository that cannot be read records why and is retried tomorrow (A36).
 * @param {Env} env
 * @param {Member} member
 * @param {string} token
 * @param {string} now
 * @param {number} chunkQueries
 * @returns {Promise<RefreshResult | "deferred" | "nothing_due">}
 */
export async function refreshFollowedAfterTick(
  env: Env,
  member: Member,
  token: string,
  now: string,
  chunkQueries: number,
  remainingCalls = FOLLOWED_CALLS_PER_TICK,
  remainingQueries = 50 - chunkQueries - TICK_QUERY_RESERVES.sweep - TICK_QUERY_RESERVES.delivery,
): Promise<RefreshResult | "deferred" | "nothing_due"> {
  if (token === "") return "nothing_due";
  if (remainingCalls < 1 || remainingQueries < FOLLOWED_QUERY_ALLOWANCE) return "deferred";
  try {
    const result = await refreshFollowedForMember(env, member, {
      token,
      now,
      callBudget: Math.min(FOLLOWED_CALLS_PER_TICK, remainingCalls),
    });
    return result ?? "nothing_due";
  } catch {
    // A followed repository is never a reason for a tick to fail.
    return "nothing_due";
  }
}

/**
 * The day's check-runs calls, a few on every tick (AUD-15). One check-runs call per open pull
 * request per day needs 200 calls for 200 pull requests; the nightly run alone could afford ten.
 * Spread over the day's 144 ticks, `CHECK_CALLS_PER_RUN` calls each, the whole set is covered
 * with room to spare, and the oldest check always goes first (src/alerts.ts, `sweepCheckRuns`).
 *
 * It runs whether or not this tick's sync worked: the sweep reads other members' tokens and
 * stored timelines, not the one the sync just tried. It never throws.
 */
async function sweepChecksAfterTick(env: Env, now: string): Promise<void> {
  await sweepCheckRuns(env, now).catch(() => undefined);
}

/**
 * FEAT-PDC (D26): deliver the pod's Discord channel queue, last in the tick and only when the
 * tick has room for its two queries (one SELECT, one batch of result writes). The counting
 * database's `reserve()` already holds back the two bookkeeping queries, so `reserve() >= 2`
 * means used + 2 stays at or under 48 of the 50 the free tier allows. With no room the posts
 * wait for the next tick rather than overrunning the invocation.
 */
export async function deliverPodChannelAfterTick(
  env: Env,
  now: string,
  remainingQueries: number,
): Promise<PodDeliveryResult | null> {
  if (remainingQueries < 2) return null;
  try {
    return await deliverPodChannelPosts(env, now);
  } catch {
    // A pod channel is never a reason for a tick to fail; the rows stay queued for the next one.
    return null;
  }
}