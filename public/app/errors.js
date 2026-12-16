// @ts-check
/**
 * A failed read, in a sentence a member can use.
 *
 * One copy, so the page-level error card and a tab that reads for itself cannot describe the same
 * failure two different ways. The server's own word for the failure is kept in brackets for whoever
 * has to report it.
 */

/**
 * @param {unknown} error
 * @returns {string}
 */
export function plainReason(error) {
  const code = error instanceof Error ? error.message : String(error);
  if (/not_found|HTTP 404/.test(code)) return `it was not found (${code})`;
  if (/HTTP 5\d\d|unavailable|did not answer/.test(code)) return `the server did not answer properly (${code})`;
  if (/Failed to fetch|NetworkError|network/i.test(code)) return `the connection to the server dropped (${code})`;
  return `the server refused it (${code})`;
}
