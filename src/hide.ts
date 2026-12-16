import { affectedRows, type Db } from "./d1.ts";
import type { Member } from "./sync.ts";

/**
 * Snooze and handled (decision D22).
 *
 * A member can hide an open pull request for three days, or mark one that needs them
 * as handled. Both are listed under Hidden and can be brought back. A handled one
 * returns by itself when something new happens on it.
 *
 * Two rules shape this module:
 *
 * 1. It is per member. The row is keyed on (user_id, pr_id) and every statement binds
 *    the caller's user id, so member B cannot hide, bring back, or even observe
 *    member A's state. A pull request that is not the caller's is answered as "not
 *    found" rather than "forbidden", because whether someone else's pull request
 *    exists is not the caller's business.
 *
 * 2. Neither rule needs a job. A snooze is over when `snooze_until` has passed; a
 *    handled item is back when `pr_events` holds an event newer than `seen_event_at`.
 *    Both are comparisons made when the list is read, so a missed cron tick cannot
 *    leave a pull request hidden for ever, and a read never writes.
 */

export type HideMode = "snoozed" | "handled";

/** Days a snooze lasts (D22: three). */
export const SNOOZE_DAYS = 3;

export interface HideRow {
  pr_id: string;
  mode: HideMode;
  hidden_at: string;
  snooze_until: string | null;
  seen_event_at: string;
}

export interface HideState {
  mode: HideMode;
  hidden_at: string;
  /** Set for a snooze, null for handled. */
  until: string | null;
}

/** The moment a snooze started now runs out. */
export function snoozeUntil(now: string, days: number = SNOOZE_DAYS): string {
  const at = Date.parse(now);
  const base = Number.isNaN(at) ? Date.now() : at;
  return new Date(base + days * 86_400_000).toISOString();
}

/**
 * Is this hide still in force? `lastEventAt` is the newest pr_events.at for the pull
 * request, or "" when it has none. A handled item with a newer event is already back.
 */
function hideIsActive(hide: HideState & { seen_event_at: string }, lastEventAt: string, nowIso: string): boolean {
  if (hide.mode === "snoozed") {
    if (hide.until === null) return false;
    const until = Date.parse(hide.until);
    const now = Date.parse(nowIso);
    return !Number.isNaN(until) && !Number.isNaN(now) && until > now;
  }
  // handled: back as soon as something newer than the moment it was handled exists.
  return lastEventAt === "" || lastEventAt <= hide.seen_event_at;
}

/** The hide state of one row as the API reports it (null when the member never hid it). */
export interface HideView {
  mode: HideMode;
  active: boolean;
  hidden_at: string;
  until: string | null;
  /** Why it is no longer hidden, when it is not. */
  ended: "snooze_expired" | "newer_event" | null;
}

export function hideView(hide: HideState & { seen_event_at: string }, lastEventAt: string, nowIso: string): HideView {
  const active = hideIsActive(hide, lastEventAt, nowIso);
  let ended: HideView["ended"] = null;
  if (!active) {
    if (hide.mode === "snoozed") ended = "snooze_expired";
    else ended = "newer_event";
  }
  return { mode: hide.mode, active, hidden_at: hide.hidden_at, until: hide.until, ended };
}

/** Every hide row the member has, keyed by pull request id. */
export async function loadHides(db: Db, member: Member): Promise<Map<string, HideRow>> {
  const rows = (
    await db
      .prepare(
        "SELECT pr_id, mode, hidden_at, snooze_until, seen_event_at FROM member_pr_state WHERE user_id = ?",
      )
      .bind(member.id)
      .all<HideRow>()
  ).results;

  const byPr = new Map<string, HideRow>();
  for (const row of rows) byPr.set(row.pr_id, row);
  return byPr;
}

/** The newest stored event time per pull request, for the member's own rows only. */
export async function loadLastEventTimes(db: Db, member: Member): Promise<Map<string, string>> {
  const rows = (
    await db
      .prepare(
        "SELECT e.pr_id AS pr_id, MAX(e.at) AS last_event_at FROM pr_events e " +
          "JOIN pull_requests p ON p.id = e.pr_id WHERE p.user_id = ? GROUP BY e.pr_id",
      )
      .bind(member.id)
      .all<{ pr_id: string; last_event_at: string }>()
  ).results;

  const byPr = new Map<string, string>();
  for (const row of rows) byPr.set(row.pr_id, row.last_event_at);
  return byPr;
}

export type HideResult =
  | { ok: true; hide: HideState }
  | { ok: false; code: "not_found" };

/**
 * Hide one of the caller's pull requests. A pull request belonging to someone else is
 * reported as not found: the caller's own ids only, exactly like every other route.
 */
export async function setHide(
  db: Db,
  member: Member,
  prId: string,
  mode: HideMode,
  now: string,
): Promise<HideResult> {
  const owned = await db
    .prepare("SELECT id FROM pull_requests WHERE id = ? AND user_id = ?")
    .bind(prId, member.id)
    .first<{ id: string }>();
  if (owned === null) return { ok: false, code: "not_found" };

  const newest = await db
    .prepare("SELECT COALESCE(MAX(at), '') AS last_event_at FROM pr_events WHERE pr_id = ?")
    .bind(prId)
    .first<{ last_event_at: string }>();
  const seenEventAt = newest?.last_event_at ?? "";

  const until = mode === "snoozed" ? snoozeUntil(now) : null;

  await db
    .prepare(
      "INSERT INTO member_pr_state (user_id, pr_id, mode, hidden_at, snooze_until, seen_event_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(user_id, pr_id) DO UPDATE SET mode = excluded.mode, hidden_at = excluded.hidden_at, " +
        "snooze_until = excluded.snooze_until, seen_event_at = excluded.seen_event_at",
    )
    .bind(member.id, prId, mode, now, until, seenEventAt)
    .run();

  return { ok: true, hide: { mode, hidden_at: now, until } };
}

/** Bring one of the caller's pull requests back. False when it was not hidden. */
export async function clearHide(db: Db, member: Member, prId: string): Promise<boolean> {
  const owned = await db
    .prepare("SELECT id FROM pull_requests WHERE id = ? AND user_id = ?")
    .bind(prId, member.id)
    .first<{ id: string }>();
  if (owned === null) return false;

  const result = await db
    .prepare("DELETE FROM member_pr_state WHERE user_id = ? AND pr_id = ?")
    .bind(member.id, prId)
    .run();
  return affectedRows(result) > 0;
}
