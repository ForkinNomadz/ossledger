#!/usr/bin/env node
/**
 * Planted-failure proofs for round T: the theme picker and the guided tour.
 *
 * A test that has never failed is not evidence - it may be asserting something that is always
 * true. For each rule this round adds, this script plants one specific defect the rule exists to
 * catch and shows the matching check fail. Two of the plants are browser plants: the picker's
 * geometry and the tour's focus return are claims about a real browser, so they are proved by
 * running the same narrow browser journey on a planted copy.
 *
 * The control runs first, on the unplanted tree: each node plant's test file, and (for the two
 * browser plants) the same narrow run the plant will use. A copy that broke for an unrelated
 * reason therefore cannot be mistaken for a caught defect.
 *
 * Nothing here touches the working tree: the copies live in the scratch directory.
 *
 *   node scripts/featt_planted_failures.mjs            # proof run
 *   node scripts/featt_planted_failures.mjs --keep     # leave the copies in place
 *   node scripts/featt_planted_failures.mjs --only picker-pill
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const ONLY = (() => {
  const index = process.argv.indexOf("--only");
  return index === -1 ? "" : (process.argv[index + 1] ?? "");
})();
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-T");

/** The narrow browser run each browser plant uses, and the control runs with. */
const PICKER_RUN = { FEATT_ONLY: "picker", FEATT_LOOKS: "tide:light", FEATT_WIDTHS: "1440", FEATT_PORT: "8876", FEATT_SECOND_PORT: "8877", FEATT_CDP_PORT: "9476" };
const FOCUS_RUN = { FEATT_ONLY: "focus", FEATT_LOOKS: "tide:light", FEATT_WIDTHS: "1440", FEATT_PORT: "8876", FEATT_SECOND_PORT: "8877", FEATT_CDP_PORT: "9476" };

/**
 * Each entry: the defect, the edits that plant it, and the check that must catch it.
 * @type {{ id: string, claim: string, kind: "node" | "browser", edits: { file: string, find: string, replace: string, all?: boolean }[], test?: string, env?: Record<string, string>, expect: string }[]}
 */
const PLANTS = [
  {
    id: "tour-restarts-after-skip",
    claim: "a tour that was skipped does not start again on the next visit",
    kind: "node",
    test: "tests/node/featt-tour.test.ts",
    edits: [
      {
        file: "public/app/tourState.js",
        find: "  return stored === TOUR_DONE || stored === TOUR_SKIPPED;",
        replace: "  return stored === TOUR_DONE; // planted: a skip is not remembered",
      },
    ],
    expect: "a skipped tour counts as seen",
  },
  {
    id: "tour-wrong-page",
    claim: "a step highlights an element on the page it is about",
    kind: "node",
    test: "tests/node/feathow-tours.test.ts",
    edits: [
      {
        file: "public/app/tourSteps.js",
        find: '        id: "work",\n        page: "work",',
        replace: '        id: "work",\n        page: "overview", // planted: the step points at another page',
      },
    ],
    expect: "every step's element and try-it control is on the step's own page",
  },
  {
    id: "tour-word-before-explained",
    claim: "every app word is explained in the step where it first appears",
    kind: "node",
    test: "tests/node/feathow-tours.test.ts",
    edits: [
      {
        file: "public/app/tourSteps.js",
        find: '"This is Overview, where every visit starts: the pull requests that need you come first. A pull request is a change you have asked a project to accept.",',
        replace: '"This is Overview, where every visit starts: your pod\'s pull requests that need you come first. A pull request is a change you have asked a project to accept.", // planted: "pod" before any step explains it',
      },
    ],
    expect: "each tour explains every app word where it first appears, on both paths",
  },
  {
    id: "picker-pill",
    claim: "a theme's shared button rule cannot draw a theme choice as a pill",
    kind: "browser",
    env: PICKER_RUN,
    edits: [
      {
        file: "public/themes/tide.css",
        find: "[data-variant=tide] button:not(.theme), [data-variant=tide] .btn {",
        replace: "[data-variant=tide] button, [data-variant=tide] .btn {", // planted: the pill covers the picker again
      },
      {
        file: "public/app.css",
        find: ".themes button.theme",
        replace: "button.theme", // planted: the picker's rule is no longer more specific
        all: true,
      },
      {
        file: "public/app.css",
        find: "\n  border-radius: var(--r);\n  white-space: normal;",
        replace: "\n  white-space: normal;", // planted: the picker rule no longer states its own radius
      },
    ],
    expect: "no choice is drawn as a pill",
  },
  {
    id: "tour-focus-lost",
    claim: "closing the tour gives focus back to the control that opened it",
    kind: "browser",
    env: FOCUS_RUN,
    edits: [
      {
        file: "public/app/tour.js",
        find: '  if (back !== null && back.isConnected) back.focus();\n  else document.getElementById("main")?.focus();',
        replace: "  // planted: focus is not returned",
      },
    ],
    expect: "focus returns to the page when the tour closes",
  },
];

/** Copy the repository (without .git, the installed packages or large evidence). */
function copyRepo() {
  const copy = mkdtempSync(join(tmpdir(), "featt-plant-"));
  cpSync(ROOT, copy, {
    recursive: true,
    filter: (source) =>
      !source.endsWith("/.git") && !source.includes("/.git/") && !source.includes("node_modules") && !source.includes("docs/evidence"),
  });
  symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
  return copy;
}

/**
 * @param {{ file: string, find: string, replace: string, all?: boolean }[]} edits
 * @param {string} copy
 * @returns {string | null} a reason when an anchor has moved, else null
 */
function plant(edits, copy) {
  for (const edit of edits) {
    const path = join(copy, edit.file);
    const source = readFileSync(path, "utf8");
    if (!source.includes(edit.find)) return `the plant's anchor is not in ${edit.file} any more`;
    if (edit.all === true) {
      writeFileSync(path, source.split(edit.find).join(edit.replace));
    } else {
      writeFileSync(path, source.replace(edit.find, edit.replace));
    }
  }
  return null;
}

/** @param {string} test @param {string} cwd */
function runNodeTest(test, cwd) {
  const run = spawnSync("node", ["--test", test], { cwd, encoding: "utf8", timeout: 300_000 });
  return { ok: run.status === 0, output: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
}

/** @param {Record<string, string>} env @param {string} cwd */
function runBrowserRun(env, cwd) {
  const run = spawnSync("node", ["scripts/featt_e2e.mjs"], {
    cwd,
    encoding: "utf8",
    timeout: 900_000,
    env: { ...process.env, ...env },
  });
  return { ok: run.status === 0, output: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
}

const lines = [
  "Planted-failure proofs for round T (the theme picker and the guided tour).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];

/** @param {string} line */
function say(line) {
  lines.push(line);
  console.log(line);
}

/** The unplanted control: the node test file, and the two narrow browser runs. */
function control() {
  const node = runNodeTest("tests/node/featt-tour.test.ts", ROOT);
  say(`CONTROL  ${node.ok ? "PASS" : "FAIL"}  tests/node/featt-tour.test.ts, unplanted`);
  if (!node.ok) console.error(node.output.slice(-2000));

  let browserOk = true;
  for (const [name, env] of [
    ["picker", PICKER_RUN],
    ["focus", FOCUS_RUN],
  ]) {
    const run = runBrowserRun(env, ROOT);
    say(`CONTROL  ${run.ok ? "PASS" : "FAIL"}  the narrow ${name} browser run, unplanted`);
    if (!run.ok) {
      browserOk = false;
      console.error(run.output.slice(-3000));
    }
  }
  return node.ok && browserOk;
}

const controlOk = control();
if (!controlOk) {
  say("");
  say("RESULT: the control failed, so no plant can be judged. Nothing here is evidence of a caught defect.");
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);
  process.exitCode = 1;
  process.exit();
}

let caught = 0;
let judged = 0;

for (const entry of PLANTS) {
  if (ONLY !== "" && entry.id !== ONLY) continue;
  judged += 1;
  const copy = copyRepo();
  try {
    const moved = plant(entry.edits, copy);
    if (moved !== null) {
      say(`MISSED   ${entry.id.padEnd(28)} ${entry.claim}`);
      say(`         ${moved}`);
      continue;
    }
    const run = entry.kind === "node" ? runNodeTest(String(entry.test), copy) : runBrowserRun(entry.env ?? {}, copy);
    const named = run.output.includes(entry.expect);
    const ok = run.ok === false && named;
    if (ok) caught += 1;
    say(`${ok ? "CAUGHT" : "MISSED"}   ${entry.id.padEnd(28)} ${entry.claim}`);
    if (!ok) {
      say(`         ${run.ok ? "the check still passed" : "failed, but not the named check"}`);
      console.log(
        run.output
          .split("\n")
          .filter((row) => row.includes("FAIL") || row.includes("not ok") || row.includes("✖"))
          .slice(0, 6)
          .join("\n"),
      );
    }
  } finally {
    if (!KEEP) rmSync(copy, { recursive: true, force: true });
  }
}

say("");
say(`RESULT: ${caught} of ${judged} planted defects caught.`);
mkdirSync(EVIDENCE, { recursive: true });
writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);
if (caught !== judged) process.exitCode = 1;
