#!/usr/bin/env node
/**
 * Planted-failure proofs for round T2: everything findable, everything explained.
 *
 * A test that has never failed is not evidence - it may be asserting something that is always
 * true. For each rule this round adds, this script plants one specific defect the rule exists to
 * catch and shows the matching check fail. One plant is a browser plant: the step-6 rule ("a
 * try-it is offered only where its control can act") is a claim about a real page, so it is proved
 * by running the narrow newcomer journey on a planted copy.
 *
 * The control runs first, on the unplanted tree, so a copy that broke for an unrelated reason
 * cannot be mistaken for a caught defect.
 *
 * Nothing here touches the working tree: the copies live in the scratch directory.
 *
 *   node scripts/featt2_planted_failures.mjs            # proof run
 *   node scripts/featt2_planted_failures.mjs --keep     # leave the copies in place
 *   node scripts/featt2_planted_failures.mjs --only step6-disabled-invite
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
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-T2");

/** The narrow browser run the step-6 plant uses, and the control runs with. */
const TOUR_PORT = Number(process.env.FEATT2_PLANT_PORT_BASE ?? 8886);
const TOUR_RUN = {
  FEATT2_ONLY: "newcomer",
  FEATT2_PORT: String(TOUR_PORT),
  FEATT2_SECOND_PORT: String(TOUR_PORT + 1),
  FEATT2_CDP_PORT: String(Number(process.env.FEATT2_PLANT_CDP_BASE ?? 9486)),
};

/**
 * Each entry: the defect, the edits that plant it, and the check that must catch it.
 * @type {{ id: string, claim: string, kind: "node" | "browser", edits: { file: string, find: string, replace: string, all?: boolean }[], test?: string, env?: Record<string, string>, expect: string }[]}
 */
const PLANTS = [
  {
    id: "pods-hidden-again",
    claim: "Pods is in the menu for a member with no pod",
    kind: "node",
    test: "tests/node/featt2-pods-explained.test.ts",
    edits: [
      {
        file: "public/app/chrome.js",
        find: '    if (entry.key === "how") continue;\n    const link = el("a");',
        // planted: the M4 rule again - a menu entry that leads to "you have no pod" is a dead button
        replace:
          '    if (entry.key === "pods" && state.hasPod !== true) continue;\n    if (entry.key === "how") continue;\n    const link = el("a");',
      },
    ],
    expect: "the menu still asks whether the member has a pod",
  },
  {
    id: "default-riso-light",
    claim: "A device with no stored choice opens Riso in dark mode",
    kind: "node",
    test: "tests/node/featt2-default-look.test.ts",
    edits: [
      {
        file: "public/app/theme.js",
        find: '    blurb: "Two-ink print on paper, hard outlines, pixel type.",\n    mode: "dark",',
        replace: '    blurb: "Two-ink print on paper, hard outlines, pixel type.",\n    mode: "light", // planted: the old default',
      },
    ],
    expect: "the default mode is not dark",
  },
  {
    id: "how-number-drifts",
    claim: "every number on How it works is the server's own constant",
    kind: "node",
    test: "tests/node/feathow-content.test.ts",
    edits: [
      {
        file: "public/app/howFacts.js",
        find: "  reviewPoints: 3, // credits.ts REVIEW_POINTS",
        replace: "  reviewPoints: 4, // planted: a number typed in by hand, drifting from the code",
      },
    ],
    expect: "the page says reviewPoints is 4",
  },
  {
    id: "step-without-fallback",
    claim: "every step carries fallback wording",
    kind: "node",
    test: "tests/node/feathow-tours.test.ts",
    edits: [
      {
        file: "public/app/tourSteps.js",
        find: `        fallback:
          "Repos you follow are yours, not the pod's. Add a public repository in Settings and its open issues are listed here.",`,
        replace: "        // planted: no fallback for a member who has not added a repository",
      },
    ],
    expect: "has no fallback wording",
  },
  {
    id: "tryit-without-control",
    claim: "a try-it names a control that is on the step's own page",
    kind: "node",
    test: "tests/node/feathow-tours.test.ts",
    edits: [
      {
        file: "public/app/tourSteps.js",
        find: '        tryIt: { text: "Click a row to open it.", control: "#main tbody button.pr" },',
        // planted: a control that lives on another page
        replace: '        tryIt: { text: "Click a row to open it.", control: \'[data-card="issues"]\' },',
      },
    ],
    expect: "try-it names a control on another page",
  },
  {
    id: "step6-disabled-invite",
    claim: "a try-it is shown only when its control can act (the round-T step-6 defect)",
    kind: "node",
    test: "tests/node/feathow-tours.test.ts",
    edits: [
      {
        file: "public/app/tour.js",
        find: "    const show = step.tryIt !== undefined && target.fallback === false && canTry(step);",
        // planted: the wording is offered whether or not the button can act - the step-6 defect
        replace: "    const show = step.tryIt !== undefined && target.fallback === false;",
      },
    ],
    expect: "the try-it is not gated on the control being able to act",
  },
];

/** Copy the repository (without .git, the installed packages or large evidence). */
function copyRepo() {
  const copy = mkdtempSync(join(tmpdir(), "featt2-plant-"));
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
  const run = spawnSync("node", ["scripts/featt2_e2e.mjs"], {
    cwd,
    encoding: "utf8",
    timeout: 900_000,
    env: { ...process.env, ...env },
  });
  return { ok: run.status === 0, output: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
}

const lines = [
  "Planted-failure proofs for round T2 (findability, the tour, How it works, the dark default).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];

/** @param {string} line */
function say(line) {
  lines.push(line);
  console.log(line);
}

/** The unplanted control: the three node test files, and the narrow browser run. */
function control() {
  let ok = true;
  for (const test of [
    "tests/node/featt2-pods-explained.test.ts",
    "tests/node/featt2-default-look.test.ts",
    "tests/node/featt2-how-it-works.test.ts",
    "tests/node/featt-tour.test.ts",
  ]) {
    const run = runNodeTest(test, ROOT);
    say(`CONTROL  ${run.ok ? "PASS" : "FAIL"}  ${test}, unplanted`);
    if (!run.ok) {
      ok = false;
      console.error(run.output.slice(-2000));
    }
  }
  const browser = runBrowserRun(TOUR_RUN, ROOT);
  say(`CONTROL  ${browser.ok ? "PASS" : "FAIL"}  the narrow newcomer tour run, unplanted`);
  if (!browser.ok) {
    ok = false;
    console.error(browser.output.slice(-3000));
  }
  return ok;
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
      say(`MISSED   ${entry.id.padEnd(26)} ${entry.claim}`);
      say(`         ${moved}`);
      continue;
    }
    const run = entry.kind === "node" ? runNodeTest(String(entry.test), copy) : runBrowserRun(entry.env ?? {}, copy);
    const named = run.output.includes(entry.expect);
    const ok = run.ok === false && named;
    if (ok) caught += 1;
    say(`${ok ? "CAUGHT" : "MISSED"}   ${entry.id.padEnd(26)} ${entry.claim}`);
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
