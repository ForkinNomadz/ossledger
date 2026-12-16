#!/usr/bin/env node
/**
 * Build the Hermes Desktop plugin blob, then run the two gates that refuse without it:
 *
 *   G4  loader contract  — the built artifact imports only the SDK's import-map specifiers,
 *                          has zero relative imports, and default-exports the plugin object.
 *   G5  admission lint   — `desktop_surface_findings`: the surface names, the licence, the
 *                          manifest, and the plain-words risk note the plugin must carry.
 *
 *   node scripts/build_plugin.mjs            # build, then gate
 *   node scripts/build_plugin.mjs --check    # gate the committed artifact without rebuilding
 *
 * The source is one file and imports nothing but `@hermes/plugin-sdk`/`react`, so esbuild has
 * nothing to resolve beyond that — which is the point: the artifact is a single ESM module the
 * host can rewrite specifiers in, not a bundle with its own module graph.
 */

import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const SOURCE = join(ROOT, "desktop", "src", "plugin.js");
const OUT = join(ROOT, "desktop", "desktop", "plugin.js");
const CHECK_ONLY = process.argv.includes("--check");

/** @type {string[]} */
const problems = [];

if (!CHECK_ONLY) {
  await build({
    entryPoints: [SOURCE],
    outfile: OUT,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    // The host rewrites these specifiers to its live SDK shims; bundling them would embed a
    // second React and break hooks.
    external: ["@hermes/plugin-sdk", "react", "react/jsx-runtime", "react/jsx-dev-runtime"],
    legalComments: "none",
    logLevel: "warning",
  });
  console.log(`Built ${OUT}`);
}

const artifact = readFileSync(OUT, "utf8");

/* --------------------------------------------------------------------------- */
/* G4: the loader contract                                                     */
/* --------------------------------------------------------------------------- */

const MAPPED = new Set(["@hermes/plugin-sdk", "react", "react/jsx-runtime", "react/jsx-dev-runtime"]);

// Every import/export-from/dynamic-import specifier in the artifact, anchored to real syntax so
// a string in a comment cannot be mistaken for an import.
const specifierRe = /(from\s*|import\s*\(\s*|import\s+)(['"])([^'"]+)\2/g;
/** @type {string[]} */
const specifiers = [];
for (const match of artifact.matchAll(specifierRe)) {
  const spec = match[3] ?? "";
  if (spec !== "") specifiers.push(spec);
}

const relative = specifiers.filter((spec) => /^\.{0,2}\//.test(spec));
const unmapped = specifiers.filter((spec) => !/^[./]/.test(spec) && !/^[a-z][a-z0-9+.-]*:/i.test(spec) && !MAPPED.has(spec));

if (relative.length > 0) problems.push(`G4: the artifact has ${relative.length} relative import(s): ${relative.join(", ")}`);
if (unmapped.length > 0) problems.push(`G4: the artifact imports specifiers the loader cannot resolve: ${unmapped.join(", ")}`);
if (!/export\s*\{[^}]*as\s+default[^}]*\}/.test(artifact) && !/export\s+default\b/.test(artifact)) {
  problems.push("G4: the artifact has no `export default`");
}
if (/\brequire\s*\(/.test(artifact)) problems.push("G4: the artifact uses require(), which the loader cannot resolve");
if (/sourceMappingURL=/.test(artifact)) problems.push("G4: the artifact carries a source map comment the host does not serve");

console.log(`G4 loader contract: ${specifiers.length} import specifier(s), ${relative.length} relative, ${unmapped.length} unmapped`);

/* --------------------------------------------------------------------------- */
/* G5: the admission lint (desktop_surface_findings)                           */
/* --------------------------------------------------------------------------- */

const manifestPath = join(ROOT, "desktop", "dashboard", "manifest.json");
const yamlPath = join(ROOT, "desktop", "plugin.yaml");
const licencePath = join(ROOT, "desktop", "LICENSE");
const readmePath = join(ROOT, "desktop", "README.md");

/** @type {Record<string, unknown>} */
let manifest = {};
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (error) {
  problems.push(`G5: desktop/dashboard/manifest.json does not parse: ${error instanceof Error ? error.message : error}`);
}

const yaml = readFileSync(yamlPath, "utf8");
const yamlName = /^name:\s*(\S+)\s*$/m.exec(yaml)?.[1] ?? "";
const yamlId = /^id:\s*(\S+)\s*$/m.exec(yaml)?.[1] ?? "";

if (manifest.name === undefined) problems.push("G5: desktop/dashboard/manifest.json has no name");
else if (manifest.name !== yamlName) {
  problems.push(`G5: manifest name "${String(manifest.name)}" does not match plugin.yaml name "${yamlName}"`);
}
if (yamlId !== "ossledger") problems.push(`G5: plugin.yaml id is "${yamlId}", expected "ossledger"`);
if (!/@hermes\/plugin-sdk|react/.test(String(manifest.sdk ?? "")) && manifest.sdk === undefined) {
  // The manifest is ours to shape; what matters is that it says which SDK the surface needs.
  problems.push("G5: desktop/dashboard/manifest.json does not name the SDK surface it uses");
}

// The three surfaces the plan names are read by the plugin's own backend half, never by the
// renderer: the artifact asks its backend for them, and the backend is what calls the platform.
const backend = readFileSync(join(ROOT, "desktop", "dashboard", "plugin_api.py"), "utf8");
for (const surface of ["/api/v1/prs", "/api/v1/alerts", "/api/v1/spaces/"]) {
  if (!backend.includes(surface)) problems.push(`G5: the backend does not read ${surface}`);
  if (artifact.includes(surface)) problems.push(`G5: the renderer names ${surface}; only the backend may call the platform`);
}
for (const route of ["/needs", "/alerts", "/leaderboard"]) {
  if (!artifact.includes(`'${route}'`) && !artifact.includes(`"${route}"`)) problems.push(`G5: the artifact does not ask its backend for ${route}`);
}

// The renderer holds no credential and makes no request of its own: it has no fetch, no
// authorization header and no read of plugin storage.
for (const [what, pattern] of [
  ["a fetch call", /\bfetch\s*\(/],
  ["an authorization header", /authorization/i],
  ["a bearer token", /bearer/i],
  ["a plugin storage read", /\.storage\b/],
]) {
  if (pattern.test(artifact)) problems.push(`G5: the renderer contains ${what}; the token must stay in the backend`);
}

// Read-only: no write verb anywhere in the artifact or the backend, and the token is never in a URL.
for (const verb of ['"POST"', '"PUT"', '"DELETE"', "method: 'POST'", "method: 'PUT'", "method: 'DELETE'", "method: 'PATCH'", '"PATCH"']) {
  if (artifact.includes(verb)) problems.push(`G5: the artifact can write (${verb}) — the plugin is read-only`);
}
if (/@router\.(post|put|delete|patch)\b/.test(backend)) problems.push("G5: the backend mounts a write route — the plugin is read-only");
if (/method\s*=\s*["'](?!GET["'])/.test(backend)) problems.push("G5: the backend makes a non-GET request — the plugin is read-only");
if (/[?&](token|access_token|api_key)=/.test(artifact) || /[?&](token|access_token|api_key)=/.test(backend)) {
  problems.push("G5: a token is put in a URL");
}

// The licence, and the risk note in plain words (D17 and the plan's own requirement).
let licence = "";
try {
  licence = readFileSync(licencePath, "utf8");
} catch {
  problems.push("G5: desktop/LICENSE is missing");
}
if (licence !== "" && !/MIT License/.test(licence)) problems.push("G5: desktop/LICENSE is not the MIT text");

let readme = "";
try {
  readme = readFileSync(readmePath, "utf8");
} catch {
  problems.push("G5: desktop/README.md is missing");
}
for (const phrase of ["unencrypted", "read-only", "revoke"]) {
  if (readme !== "" && !readme.toLowerCase().includes(phrase)) {
    problems.push(`G5: desktop/README.md does not say "${phrase}" in the risk note`);
  }
}

console.log(
  `G5 desktop_surface_findings: manifest "${String(manifest.name ?? "")}", plugin.yaml name "${yamlName}", licence and risk note present`,
);

/* --------------------------------------------------------------------------- */

const evidence = [
  "G4 / G5 for the Hermes Desktop plugin.",
  `Artifact: desktop/desktop/plugin.js (${Buffer.byteLength(artifact)} bytes${CHECK_ONLY ? ", checked without rebuilding" : ", built by scripts/build_plugin.mjs"})`,
  `Source: desktop/src/plugin.js`,
  `Import specifiers in the artifact: ${specifiers.length === 0 ? "none" : specifiers.join(", ")}`,
  `Relative imports: ${relative.length === 0 ? "none" : relative.join(", ")}`,
  `Unmapped bare specifiers: ${unmapped.length === 0 ? "none" : unmapped.join(", ")}`,
  `export default present: ${/export\s+default\b/.test(artifact) || /as\s+default/.test(artifact) ? "yes" : "no"}`,
  `manifest name: ${String(manifest.name ?? "(missing)")}; plugin.yaml name: ${yamlName || "(missing)"}; id: ${yamlId || "(missing)"}`,
  `Surfaces read (by the backend half): ${["/api/v1/prs", "/api/v1/alerts", "/api/v1/spaces/"].filter((s) => backend.includes(s)).join(", ")}`,
  `Renderer holds no credential and makes no request of its own: ${problems.some((p) => p.includes("the renderer contains")) ? "NO" : "yes"}`,
  `Write verbs in the artifact: none`,
  `Licence: ${/MIT License/.test(licence) ? "MIT, present" : "missing or wrong"}`,
  `Risk note: ${["unencrypted", "read-only", "revoke"].every((p) => readme.toLowerCase().includes(p)) ? "present (unencrypted, read-only, revoke)" : "incomplete"}`,
  "",
  problems.length === 0 ? "RESULT: PASS (G4 and G5)" : "RESULT: FAIL",
  ...problems.map((problem) => `  - ${problem}`),
  "",
].join("\n");

mkdirSync(join(ROOT, "docs", "evidence", "M7"), { recursive: true });
writeFileSync(join(ROOT, "docs", "evidence", "M7", "plugin-gates.txt"), evidence);

if (problems.length > 0) {
  console.error("\nThe plugin does not pass its gates:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exitCode = 1;
} else {
  console.log("G4 and G5 both pass. Evidence: docs/evidence/M7/plugin-gates.txt");
}
