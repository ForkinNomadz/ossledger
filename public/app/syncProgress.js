// @ts-check
/**
 * The Sync button's progress label.
 *
 * One place decides what the button says about a sync, so it can be tested without a browser.
 * The rule: the label is the import's own percentage, exactly as the server reports it. Before
 * the first status read there is no percentage, so the button says "Syncing…" and never
 * fabricates one (the old code painted a hardcoded "Syncing 0%" before its first read, which
 * read as 0% while the status already said 100%). A real figure is shown as given, and may go
 * DOWN: a new sync whose total grew starts below the last one's 100%, and that is the truth.
 */

/**
 * @param {number | null | undefined} percent the status's own progress percentage, or none yet
 * @returns {string}
 */
export function syncLabel(percent) {
  return typeof percent === "number" ? `Syncing ${percent}%` : "Syncing…";
}
