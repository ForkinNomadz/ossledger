/**
 * GET / - the dashboard shell.
 *
 * The shell is deliberately small: the markup below, links to the stylesheet and the
 * three theme stylesheets, and one module script. Everything else is served by Workers
 * Static Assets (see the M2u preflight: asset requests are free and unlimited and cost no
 * Worker CPU), and the interface itself is built in the browser from JSON the Worker
 * returns.
 *
 * Nothing here interpolates anything: no member data, no counts, no state. The shell is
 * identical for every caller and every value arrives from /api/v1, so there is no
 * server-side HTML escaping to get wrong.
 *
 * Requests: every reference in this document is a path on this origin ("/app.css",
 * "/app/main.js"). No script, style, font or image is fetched from anywhere else, and the
 * Content-Security-Policy below makes that enforceable rather than a convention.
 */

const SPA_HTML = `<!doctype html>
<html lang="en-GB" data-variant="riso" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OSSLedger</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/app.css">
<link rel="stylesheet" href="/themes/riso.css">
<link rel="stylesheet" href="/themes/ember.css">
<link rel="stylesheet" href="/themes/tide.css">
<script type="module" src="/app/main.js"></script>
</head>
<body>
<aside class="side">
  <div class="brand">OSSLedger<span id="brand-who"></span></div>
  <div class="fx-ctl"></div>
  <nav id="nav" aria-label="Pages"></nav>
</aside>
<main id="main" tabindex="-1"></main>
<div id="panel" hidden></div>
<div id="toast" role="status" hidden></div>
</body>
</html>
`;

/**
 * The policy the shell is served with.
 *
 * `default-src 'none'` with no external origin listed anywhere is what makes "no request
 * leaves the origin" enforceable: a script, font, image or stylesheet from anywhere else
 * is refused by the browser. `style-src` keeps 'unsafe-inline' because the interface sets
 * CSS custom properties from script (the live background's light position, the chart
 * columns); no style string is ever built from member data, so there is nothing to inject
 * into.
 */
const SHELL_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "font-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function spaResponse(): Response {
  return new Response(SPA_HTML, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": SHELL_CSP,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}
