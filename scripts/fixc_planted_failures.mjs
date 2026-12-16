#!/usr/bin/env node
/**
 * Planted-failure proofs for the fix-round lane C findings (AUD-12, 26, 27, 15, 22, 23, 19 and
 * the extra findings).
 *
 * For each rule this script copies the repo to a scratch directory, plants the one defect the
 * rule exists to catch, and shows the matching test fail. The control run comes first, so a
 * copy that is broken for an unrelated reason cannot be mistaken for a caught defect. Nothing
 * here touches the working tree.
 *
 *   node scripts/fixc_planted_failures.mjs          # proof run
 *   node scripts/fixc_planted_failures.mjs --keep   # leave the copies in place
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const EVIDENCE = join(ROOT, "docs", "evidence", "FIX-C");
// `--only=<id>[,<id>]` reruns just those plants (and prints, without rewriting the evidence file).
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) ?? "").slice("--only=".length).split(",").filter(Boolean);

/** Each entry: the defect, the file it lives in, and the test that must catch it. */
const ALL_PLANTS = [
  {
    id: "AUD-12-post-contents",
    claim: "the lessons writer sends the contents call as PUT, as GitHub requires",
    file: "src/upstream.ts",
    find: "await client.put(`/repos/${repo}/contents/${path}`",
    replace: "await client.post(`/repos/${repo}/contents/${path}`",
    test: "tests/node/m6-lessons.test.ts",
    expect: "an approved lesson makes exactly one branch, one file and one pull request, in that order",
  },
  {
    id: "A2-config-schema-list",
    claim: "the plugin's config_schema is a mapping, as the host's validator requires",
    file: "desktop/plugin.yaml",
    find: "config_schema:\n  platform_url:",
    replace: "config_schema:\n  - platform_url:",
    test: "tests/node/m7-package.test.ts",
    expect: "config_schema is a mapping of key to spec",
  },
  {
    id: "A2-dashboard-name",
    claim: "the backend half's name matches plugin.yaml's name",
    file: "desktop/dashboard/manifest.json",
    find: '"name": "ossledger"',
    replace: '"name": "ossledger-x"',
    test: "tests/node/m7-package.test.ts",
    expect: "the backend half is declared the way the host mounts it",
  },
  {
    id: "AUD-26-host-shape",
    claim: "the backend reads the settings under the keys the host writes (platform_url, not platformUrl)",
    file: "desktop/dashboard/plugin_api.py",
    find: 'saved.get("platform_url")',
    replace: 'saved.get("platformUrl")',
    test: "tests/python/test_plugin_backend.py",
    expect: "test_reads_the_values_the_host_wrote",
  },
  {
    id: "AUD-26-token-store",
    claim: "the token comes from the credential store under the name plugin.yaml gives it",
    file: "desktop/dashboard/plugin_api.py",
    find: 'TOKEN_ENV = "OSSLEDGER_API_TOKEN"',
    replace: 'TOKEN_ENV = "OSSLEDGER_TOKEN"',
    test: "tests/python/test_plugin_backend.py",
    expect: "test_reads_the_values_the_host_wrote",
  },
  {
    id: "AUD-27-raw-code",
    claim: "a failed section shows a sentence, never the raw code",
    file: "desktop/desktop/plugin.js",
    find: "return looksLikeACode ? `The ${what} could not be loaded.` : message;",
    replace: "return message || what;",
    test: "tests/node/m7-plugin.test.ts",
    expect: "a section that fails shows its own sentence and never blanks the others",
  },
  {
    id: "AUD-27-silent-failure",
    claim: "a failed section explains itself instead of vanishing",
    file: "desktop/desktop/plugin.js",
    find: "function failedSection(title, message, retry) {",
    replace: "function failedSection(title, message, retry) {\n  return null;",
    test: "tests/node/m7-plugin.test.ts",
    expect: "a section that fails shows its own sentence and never blanks the others",
  },
  {
    id: "AUD-19-open-proxy",
    claim: "the backend refuses every platform path but the three read routes",
    file: "desktop/dashboard/plugin_api.py",
    find: "if not any(route.fullmatch(path) for route in _PLATFORM_ROUTES):",
    replace: "if False:",
    test: "tests/python/test_plugin_backend.py",
    expect: "test_anything_but_the_three_read_routes_is_refused_before_any_request",
  },
  {
    id: "AUD-19-redirect",
    claim: "the token never follows a redirect",
    file: "desktop/dashboard/plugin_api.py",
    find: "    def redirect_request(self, *_args, **_kwargs):  # noqa: D401\n        return None",
    replace: "    def redirect_request(self, *args, **kwargs):  # noqa: D401\n        return super().redirect_request(*args, **kwargs)",
    test: "tests/python/test_plugin_backend.py",
    expect: "test_a_redirect_is_never_followed_with_the_token",
  },
  {
    id: "AUD-19-plain-http",
    claim: "the token is never sent over plain http to another machine",
    file: "desktop/dashboard/plugin_api.py",
    find: 'if parsed.scheme == "https" or (parsed.scheme == "http" and local):',
    replace: 'if parsed.scheme in ("https", "http"):',
    test: "tests/python/test_plugin_backend.py",
    expect: "test_the_token_is_never_sent_over_plain_http_to_another_machine",
  },
  {
    id: "AUD-19-no-reconnect",
    claim: "a revoked token (401) shows the plain reconnect message",
    file: "desktop/dashboard/plugin_api.py",
    find: '        if error.code == 401:\n            return _failure("reconnect")',
    replace: '        if error.code == 401:\n            return _failure("failed")',
    test: "tests/python/test_plugin_backend.py",
    expect: "test_a_revoked_token_shows_a_plain_reconnect_message_at_once",
  },
  {
    id: "AUD-19-renderer-fetch",
    claim: "the renderer makes no request of its own and holds no credential",
    file: "desktop/desktop/plugin.js",
    find: "const answer = await ctx.rest(path);",
    replace: "const answer = await ctx.rest(path); fetch(\"https://x.example\", { headers: { authorization: \"Bearer x\" } }).catch(() => {});",
    test: "tests/node/m7-plugin.test.ts",
    expect: "the renderer holds no credential",
  },
  {
    id: "AUD-15-no-tick-sweep",
    claim: "the check-runs sweep runs on the ticks, not only nightly",
    file: "src/tick.ts",
    find: "await sweepCheckRuns(env, now).catch(() => undefined);",
    replace: "void now;",
    test: "tests/node/fixc-ci-sweep.test.ts",
    expect: "ticks cover all 200 open pull requests once a day",
  },
  {
    id: "AUD-15-failure-not-stamped",
    claim: "a pull request whose call fails is tried again tomorrow, not on every tick",
    file: "src/alerts.ts",
    find: '      await env.DB.prepare("UPDATE pull_requests SET ci_checked_at = ? WHERE id = ? AND user_id = ?")\n        .bind(now, row.id, row.user_id)\n        .run();\n    }\n  }\n\n  return result;',
    replace: "    }\n  }\n\n  return result;",
    test: "tests/node/fixc-ci-sweep.test.ts",
    expect: "is tried again tomorrow, not on every tick",
  },
  {
    id: "AUD-15-budget-too-big",
    claim: "a tick spends no more than the room the free tier leaves it",
    file: "src/alerts.ts",
    find: "export const CHECK_CALLS_PER_RUN = 3;",
    replace: "export const CHECK_CALLS_PER_RUN = 30;",
    test: "tests/node/fixc-ci-sweep.test.ts",
    expect: "ticks cover all 200 open pull requests once a day",
  },
  {
    id: "AUD-15-waiting-hidden",
    claim: "the overview counts the pull requests still waiting for a check",
    file: "src/dashboard.ts",
    find: "THEN 1 ELSE 0 END) AS waiting",
    replace: "THEN 0 ELSE 0 END) AS waiting",
    test: "tests/node/fixc-ci-sweep.test.ts",
    expect: "the overview says how many open pull requests are still waiting",
  },
  {
    id: "AUD-22-program-kept",
    claim: "the program a theme switch replaces is deleted",
    file: "public/app/effects.js",
    find: "if (background.program !== null) gl.deleteProgram(background.program);\n  background.program = program;",
    replace: "background.program = program;",
    test: "tests/node/fixc-webgl.test.ts",
    expect: "switching theme and mode many times does not grow the count of live GPU objects",
  },
  {
    id: "AUD-22-shaders-kept",
    claim: "the shaders are deleted once the program is linked",
    file: "public/app/effects.js",
    find: "  gl.detachShader(program, fragment);\n  gl.deleteShader(vertex);\n  gl.deleteShader(fragment);",
    replace: "  gl.detachShader(program, fragment);",
    test: "tests/node/fixc-webgl.test.ts",
    expect: "switching theme and mode many times does not grow the count of live GPU objects",
  },
  {
    id: "AUD-22-teardown-buffer",
    claim: "teardown deletes the buffer",
    file: "public/app/effects.js",
    find: "if (buffer !== null) gl.deleteBuffer(buffer);",
    replace: "",
    test: "tests/node/fixc-webgl.test.ts",
    expect: "tearing the background down deletes everything it created",
  },
  {
    id: "AUD-22-failed-compile",
    claim: "a shader that fails to compile is deleted",
    file: "public/app/effects.js",
    find: "      gl.deleteShader(created);\n      return null;",
    replace: "      return null;",
    test: "tests/node/fixc-webgl.test.ts",
    expect: "a shader that fails to compile does not leak the ones that did",
  },
  {
    id: "AUD-23-silent-chrome",
    claim: "a failed Overview read on a borrowing page is shown, not swallowed",
    file: "public/app/main.js",
    find: 'if (typeof reason !== "string" || reason === "") return null;',
    replace: "return null;",
    test: "browser:overview-failure",
    expect: "FAIL  Find work says the sync status could not be loaded",
  },
  {
    id: "AUD-23-no-retry",
    claim: "the Overview error card offers Try again",
    file: "public/app/main.js",
    find: '  const retry = buttonOf("Try again");\n  retry.addEventListener("click", () => void route(true));\n  card.appendChild(retry);\n  return card;',
    replace: "  return card;",
    test: "browser:overview-failure",
    expect: "FAIL  the Overview error card offers Try again",
  },
  {
    id: "AUD-16-calls-and-queries-mixed",
    claim: "5,760 is a D1 query figure and is not called GitHub calls",
    file: "docs/tech-spec.md",
    find: "**5,760** sync queries a day",
    replace: "**5,760** GitHub calls a day",
    test: "tests/node/fixc-docs.test.ts",
    expect: "the Sync budget keeps calls and queries apart",
  },
  {
    id: "AUD-16-trigger-missing",
    claim: "the second upgrade trigger D9 names is written in the Sync budget",
    file: "docs/tech-spec.md",
    find: "2. **A free ceiling is near**",
    replace: "2. A free ceiling is near",
    test: "tests/node/fixc-docs.test.ts",
    expect: "both upgrade triggers D9 names are written",
  },
  {
    id: "AUD-20-fixed-count",
    claim: "no document quotes a fixed conflict count",
    file: "docs/tech-spec.md",
    find: "so no document states one.",
    replace: "so no document states one, except that 27 open PRs conflict today.",
    test: "tests/node/fixc-docs.test.ts",
    expect: "no document states a fixed count of conflicting pull requests",
  },
  {
    id: "A1-note-confirmed",
    claim: "a font folder's note says the permission is given, never that it is still pending (owner confirmed 2026-12-14)",
    file: "public/app/fonts/array/LICENCE.txt",
    find: "given to the project owner (confirmed by the owner, 2026-12-14). The licence",
    replace: "given to the project owner; written confirmation of that permission is pending. The licence",
    test: "tests/node/fixc-fonts.test.ts",
    expect: "each ITF font folder's note says",
  },
  {
    id: "A1-licence-allows",
    claim: "no notice claims the ITF licence itself allows redistribution",
    file: "THIRD-PARTY-NOTICES.md",
    find: "kept for reference; nothing in",
    replace: "kept for reference, and the licence permits redistribution; nothing in",
    test: "tests/node/fixc-fonts.test.ts",
    expect: "THIRD-PARTY-NOTICES.md says the same",
  },
  {
    id: "A14-rule-off",
    claim: "the seed check reports a credit for somebody else's pull request",
    file: "fixtures/seed-check.mjs",
    find: "if (entry.user_id !== entry.author)",
    replace: "if (false)",
    test: "tests/node/fixc-seed.test.ts",
    expect: "the control seed is valid, and each rule fails on the row that breaks it",
  },
  {
    id: "A14-merged-close-time",
    claim: "a merged pull request in the fixture has its close time",
    file: "fixtures/m2u-seed.mjs",
    find: "const closedAt = mergedAt ?? (",
    replace: "const closedAt = (",
    test: "tests/node/fixc-seed.test.ts",
    expect: "the M2u fixture (with its pod) is valid",
  },
  {
    id: "A14-credit-wrong-author",
    claim: "the fixture's credit entry names the pull request's author",
    file: "fixtures/m2u-seed.mjs",
    find: "'credit-m2u-1', '${FIXTURE_POD.id}', '${FIXTURE_NEIGHBOUR.id}', 'pr-pod-1'",
    replace: "'credit-m2u-1', '${FIXTURE_POD.id}', '${FIXTURE_MEMBER.id}', 'pr-pod-1'",
    test: "tests/node/fixc-seed.test.ts",
    expect: "the M2u fixture (with its pod) is valid",
  },
  {
    id: "A14-run-unchecked",
    claim: "the browser run checks its fixture before it starts a Worker",
    file: "scripts/m2u_e2e.mjs",
    find: 'assertSeedValid(seedText, "M2u", { now: seededAt });',
    replace: "void seededAt;",
    test: "tests/node/fixc-seed.test.ts",
    expect: "both browser runs check their fixture",
  },
  {
    id: "CLEANUP-getjson",
    claim: "the unused getJson stays out of the client's api module",
    file: "public/app/api.js",
    find: "export const api = {",
    replace: "export function getJson(path) {\n  return read(path);\n}\n\nexport const api = {",
    test: "tests/node/fixc-cleanup.test.ts",
    expect: "the unused getJson is gone",
  },
  {
    id: "CLEANUP-lint-copy",
    claim: "the standard-lint scripts share one TEXT_EXT, not a copy each",
    file: "scripts/g2_scan.mjs",
    find: 'import { WHOLE_FILE_EXEMPT, parseStandardArg, walkTextFiles } from "./lib/standard-lint.mjs";',
    replace: 'import { WHOLE_FILE_EXEMPT, parseStandardArg, walkTextFiles } from "./lib/standard-lint.mjs";\nconst TEXT_EXT = new Set([".md"]);',
    test: "tests/node/fixc-cleanup.test.ts",
    expect: "the three standard-lint scripts share one set of helpers",
  },
  {
    id: "CLEANUP-probe-scheme",
    claim: "the precedence probe opens only http and https endpoints",
    file: "scripts/precedence_probe.py",
    find: 'if urllib.parse.urlsplit(endpoint).scheme not in ("http", "https"):',
    replace: "if False:",
    test: "tests/python/test_probe_lint.py",
    expect: "test_only_http_and_https_endpoints_are_opened",
  },
  {
    id: "SPEC-merger-unknown",
    claim: "the spec lists the merger_unknown credit reason",
    file: "docs/tech-spec.md",
    find: "recorded with the reason `merger_unknown`",
    replace: "recorded with a reason",
    test: "tests/node/fixc-docs.test.ts",
    expect: "the spec says what the plugin and the fix round changed",
  },
  {
    id: "SPEC-plugin-token",
    claim: "the spec says the token never reaches the renderer",
    file: "docs/tech-spec.md",
    find: "**The token never reaches the renderer.**",
    replace: "**The token is kept safe.**",
    test: "tests/node/fixc-docs.test.ts",
    expect: "the spec says what the plugin and the fix round changed",
  },
  {
    id: "HG-route-anchor",
    claim: "a route with a trailing newline is not one of the three read routes",
    file: "desktop/dashboard/plugin_api.py",
    find: "if not any(route.fullmatch(path) for route in _PLATFORM_ROUTES):",
    replace: "if not any(route.match(path + '') and re.search(r'\\Z|\\n\\Z', path) for route in _PLATFORM_ROUTES):",
    test: "tests/python/test_plugin_backend.py",
    expect: "test_a_route_with_a_trailing_newline_is_refused",
  },
  {
    id: "HG-blocking-routes",
    claim: "the backend's routes do not block the gateway's event loop",
    file: "desktop/dashboard/plugin_api.py",
    find: "def needs() -> dict:",
    replace: "async def needs() -> dict:",
    test: "tests/python/test_plugin_backend.py",
    expect: "test_no_route_blocks_the_gateway_event_loop",
  },
  {
    id: "HG-answer-cap",
    claim: "the backend refuses an answer bigger than its cap",
    file: "desktop/dashboard/plugin_api.py",
    find: "body = response.read(MAX_ANSWER_BYTES + 1)",
    replace: "body = response.read()",
    test: "tests/python/test_plugin_backend.py",
    expect: "test_the_answer_is_read_with_a_bound",
  },
  {
    id: "HG-url-query",
    claim: "a platform URL with a query or fragment is refused",
    file: "desktop/dashboard/plugin_api.py",
    find: "if clean and not parsed.query and not parsed.fragment:",
    replace: "if clean:",
    test: "tests/python/test_plugin_backend.py",
    expect: "test_a_platform_url_with_a_query_or_fragment_is_refused",
  },
  {
    id: "HG-retry-stuck",
    claim: "a panel that failed once recovers when the read works again",
    file: "desktop/desktop/plugin.js",
    find: "statusFailed: false,",
    replace: "",
    test: "tests/node/m7-plugin.test.ts",
    expect: "Try again after a failed status read brings the panel back",
  },
  {
    id: "HG-sweep-room",
    claim: "the check-runs sweep stays inside the room a sync tick leaves",
    file: "src/alerts.ts",
    find: "      await env.DB.prepare(\"UPDATE pull_requests SET ci_state = ?, ci_checked_at = ? WHERE id = ? AND user_id = ?\")",
    replace: "      for (let extra = 0; extra < 4; extra += 1) await env.DB.prepare(\"SELECT 1\").first();\n      await env.DB.prepare(\"UPDATE pull_requests SET ci_state = ?, ci_checked_at = ? WHERE id = ? AND user_id = ?\")",
    test: "tests/node/fixc-ci-sweep.test.ts",
    expect: "the worst sweep a tick can add",
  },
];

/** A node test file, or a python test file (`*.py`), run in `cwd`. */
function runTest(test, cwd, timeout = 180_000) {
  if (test === "browser:overview-failure") {
    // The AUD-23 journey of the browser run, alone: a real Worker, a real Chrome, ports in this lane's range.
    return spawnSync("node", ["scripts/m2u_e2e.mjs"], {
      cwd,
      encoding: "utf8",
      timeout: 280_000,
      env: {
        ...process.env,
        FIXC_ONLY: "overview-failure",
        M2U_PORT_MAIN: process.env.M2U_PORT_MAIN ?? "8900",
        M2U_PORT_FAIL: process.env.M2U_PORT_FAIL ?? "8901",
        M3_PORT_DEAD: process.env.M3_PORT_DEAD ?? "8902",
        M3_PORT_LIMITED: process.env.M3_PORT_LIMITED ?? "8903",
        M3_PORT_DELETE: process.env.M3_PORT_DELETE ?? "8904",
        M2U_CDP_PORT: process.env.M2U_CDP_PORT ?? "9500",
      },
    });
  }
  if (test.endsWith(".py")) {
    return spawnSync("python3", ["-m", "unittest", test], { cwd, encoding: "utf8", timeout });
  }
  return spawnSync("node", ["--test", test], { cwd, encoding: "utf8", timeout });
}

const PLANTS = ONLY.length === 0 ? ALL_PLANTS : ALL_PLANTS.filter((plant) => ONLY.includes(plant.id));

function runPlant(plant) {
  const copy = mkdtempSync(join(tmpdir(), "fixc-plant-"));
  cpSync(ROOT, copy, {
    recursive: true,
    filter: (source) => !source.includes(`${"/"}.git${"/"}`) && !source.includes("node_modules") && !source.includes("docs/evidence"),
  });
  try {
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
    const path = join(copy, plant.file);
    const source = readFileSync(path, "utf8");
    if (!source.includes(plant.find)) {
      return { ok: false, reason: `the plant's anchor is not in ${plant.file} any more`, output: "" };
    }
    writeFileSync(path, source.replace(plant.find, plant.replace));
    const run = runTest(plant.test, copy);
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const failed = run.status !== 0;
    const named = output.includes(plant.expect);
    return { ok: failed && named, reason: failed ? (named ? "caught" : "failed, but not the named test") : "the test still passed", output };
  } finally {
    if (!KEEP) rmSync(copy, { recursive: true, force: true });
  }
}

function control() {
  const files = [...new Set(PLANTS.map((plant) => plant.test))];
  let ok = true;
  let output = "";
  for (const file of files) {
    const run = runTest(file, ROOT, 600_000);
    ok = ok && run.status === 0;
    output += `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  }
  return { ok, files, output };
}

const lines = ["Planted-failure proofs for fix lane C.", "Each plant is one defect a rule exists to catch; the unplanted control runs first.", ""];
console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  ${controlRun.files.join(", ")}, unplanted`);
console.log(lines.at(-1));
if (!controlRun.ok) {
  console.error(controlRun.output.slice(-2000));
  process.exitCode = 1;
}

let caught = 0;
for (const plant of PLANTS) {
  const result = runPlant(plant);
  if (result.ok) caught += 1;
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(26)} ${plant.claim}`;
  lines.push(line);
  console.log(line);
  if (!result.ok) {
    lines.push(`        ${result.reason}`);
    console.log(`        ${result.reason}`);
  }
}

lines.push("", `RESULT: ${caught} of ${PLANTS.length} planted defects caught.`);
console.log(`\n${caught} of ${PLANTS.length} planted defects caught.`);
if (ONLY.length === 0) {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);
}
if (caught !== PLANTS.length) process.exitCode = 1;
