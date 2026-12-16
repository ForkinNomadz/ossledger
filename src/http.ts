/** Small response helpers. Every route answers JSON; nothing echoes input raw. */

const BASE_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
};

export function json(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

/**
 * Error body shape is fixed so the SPA and the desktop plugin can branch on
 * `error` without parsing prose. Out-of-scope ids answer 404, never 403, so ids
 * cannot be probed (docs/tech-spec.md, REST API section).
 */
export function jsonError(
  status: number,
  code: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return json(status, { error: code }, extraHeaders);
}
