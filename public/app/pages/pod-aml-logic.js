// @ts-check
/**
 * The pure rules behind the Activity, Metrics and Leaderboard tabs (FEAT-AML): the day fold,
 * the compare ordering and the season ordering. No DOM here, so tests/node/feataml-*.test.ts
 * can call them directly and a refactor that changes a rule fails a test even without a browser.
 */

/**
 * @typedef {{ login: string, kind: string, repo: string }} FoldEvent
 */

/**
 * Within one day, one person doing the same thing in the same project folds into one line.
 * Groups are returned in the order their newest event appears, and every event of a group
 * stays in the order it arrived (newest first).
 * @template {FoldEvent} T
 * @param {T[]} events
 * @returns {T[][]}
 */
export function foldRuns(events) {
  /** @type {Map<string, T[]>} */
  const groups = new Map();
  for (const event of events) {
    const key = `${event.login}\u0000${event.kind}\u0000${event.repo}`;
    const run = groups.get(key);
    if (run === undefined) groups.set(key, [event]);
    else run.push(event);
  }
  return [...groups.values()];
}

/**
 * What a compare bar is measuring.
 * @param {"merged" | "opened" | "rate" | "median"} measure
 * @returns {string}
 */
export function compareNote(measure) {
  if (measure === "opened") return "Pull requests opened in the period.";
  if (measure === "rate") return "Merged out of those finished (merged or closed) in the period.";
  if (measure === "median") return "Half of each member's merges landed faster than this. Shorter is quicker.";
  return "Merged in the period, in any repository.";
}

/**
 * The numeric value a compare bar draws for a member, or null when there is nothing to draw.
 * @param {any} member
 * @param {"merged" | "opened" | "rate" | "median"} measure
 * @returns {number | null}
 */
export function compareValue(member, measure) {
  if (measure === "opened") return Number(member.opened ?? 0);
  if (measure === "rate") return member.rate === null || member.rate === undefined ? null : Number(member.rate);
  if (measure === "median") return member.median_days === null || member.median_days === undefined ? null : Number(member.median_days);
  return Number(member.merged ?? 0);
}

/**
 * The compare ordering: merged, opened and merge rate high to low; time to merge short to long
 * (shorter is quicker), with a member who has no figure last.
 * @param {any[]} members
 * @param {"merged" | "opened" | "rate" | "median"} measure
 * @returns {any[]}
 */
export function compareSort(members, measure) {
  const value = (/** @type {any} */ member) => compareValue(member, measure);
  return members.slice().sort((a, b) => {
    const left = value(a);
    const right = value(b);
    if (left === null && right === null) return String(a.login).localeCompare(String(b.login));
    if (left === null) return 1;
    if (right === null) return -1;
    const order = measure === "median" ? left - right : right - left;
    return order !== 0 ? order : String(a.login).localeCompare(String(b.login));
  });
}

/**
 * The season table's three orders: season total, weeks won, current streak. Ties fall back to
 * the season total, then the member's name.
 * @param {any[]} members
 * @param {"total" | "won" | "streak"} sort
 * @returns {any[]}
 */
export function seasonSort(members, sort) {
  const key = sort === "won" ? "weeks_won" : sort === "streak" ? "streak" : "total";
  return members.slice().sort((a, b) => {
    const order = Number(b[key] ?? 0) - Number(a[key] ?? 0);
    if (order !== 0) return order;
    const total = Number(b.total ?? 0) - Number(a.total ?? 0);
    if (total !== 0) return total;
    return String(a.login).localeCompare(String(b.login));
  });
}
