/**
 * Display formatting for the interface.
 *
 * Every figure the dashboard shows is formatted here, on the server, and travels to
 * the browser as a finished string. That is the point: the client renders text it is
 * given and never does arithmetic, so a number on screen cannot drift from the API's
 * answer, and the wording of a count ("1 day" / "3 days") is decided once, in one
 * place, by code a Node test can call directly.
 *
 * Wording follows design/reference/structure.js: its number, plural and relative-time
 * helpers are reproduced here as the server-side originals.
 */

const NUMBER = new Intl.NumberFormat("en-GB");
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** 1204 -> "1,204". */
export function n(value: number): string {
  return NUMBER.format(Math.trunc(value));
}

/** countWithUnit(1, "day") -> "1 day"; countWithUnit(3, "day") -> "3 days". */
export function countWithUnit(count: number, word: string, plural?: string): string {
  return `${n(count)} ${count === 1 ? word : (plural ?? `${word}s`)}`;
}

/** part/whole as a whole percentage, or "n/a" when there is nothing to divide by. */
export function pct(part: number, whole: number): string {
  if (whole <= 0) return "n/a";
  return `${Math.round((part / whole) * 100)}%`;
}

/** Whole days between two timestamps, never negative. */
export function daysBetween(fromIso: string, toIso: string): number {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (Number.isNaN(from) || Number.isNaN(to)) return 0;
  return Math.max(0, Math.floor((to - from) / DAY_MS));
}

/** A wait in days, as the reference phrases it: "1 day", "12 days". */
export function waitedLabel(days: number): string {
  return countWithUnit(days, "day");
}

/**
 * A duration from hours, the reference's fmtDays: "6 h" under a day, then one
 * decimal of a day. Null (nothing to average) reads "n/a".
 */
export function durationLabel(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "n/a";
  const days = hours / 24;
  if (days < 1) return `${Math.max(1, Math.round(hours))} h`;
  return `${Math.round(days * 10) / 10} days`;
}

/** Median of a list, or null for an empty list (the definition metrics.ts uses). */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** "under an hour ago" / "3 hours ago" / "yesterday" / "5 days ago". */
export function agoLabel(iso: string, nowIso: string): string {
  const at = Date.parse(iso);
  const now = Date.parse(nowIso);
  if (Number.isNaN(at) || Number.isNaN(now)) return "";
  const ms = Math.max(0, now - at);
  if (ms < HOUR_MS) return "under an hour ago";
  if (ms < DAY_MS) return `${countWithUnit(Math.floor(ms / HOUR_MS), "hour")} ago`;
  const days = Math.floor(ms / DAY_MS);
  return days === 1 ? "yesterday" : `${countWithUnit(days, "day")} ago`;
}

/** HH:MM in UTC, for "at 15:04 UTC" in the sync banner. */
/**
 * A calendar day, "12 Nov 2026". Used where the reader wants the date itself - when a member
 * joined a pod, when a pull request merged - rather than a distance from now.
 * @param {string} iso
 * @returns {string}
 */
export function nDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

export function timeUtc(iso: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  return new Date(at).toISOString().slice(11, 16);
}

/** "11 December 2026 at 15:04 UTC" - the line under the Overview heading. */
export function dateTimeUtc(iso: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const date = new Date(at);
  const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return `${day} at ${timeUtc(iso)} UTC`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function monthLabel(monthIndex: number): string {
  return MONTHS[monthIndex] ?? "";
}

/** "owner/repo" is untrusted text; this only ever shortens it for display. */
export function repoShortName(repo: string): string {
  const slash = repo.indexOf("/");
  return slash === -1 ? repo : repo.slice(slash + 1);
}
