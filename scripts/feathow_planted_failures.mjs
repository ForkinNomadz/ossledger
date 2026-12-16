#!/usr/bin/env node
/**
 * Planted-failure proofs for FEAT-HOW: each rule this round adds that could be broken quietly
 * gets one planted defect, and the check named on the acceptance row must fail on it.
 *
 *   node scripts/feathow_planted_failures.mjs
 *   node scripts/feathow_planted_failures.mjs --only <id>
 *   node scripts/feathow_planted_failures.mjs --keep
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const ONLY = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-HOW");
const PLANT_PORT_BASE = Number(process.env.FEATHOW_PLANT_PORT_BASE ?? 8980);
const PLANT_CDP_BASE = Number(process.env.FEATHOW_PLANT_CDP_BASE ?? 9580);

const PLANTS = [
  {
    id: "spotlight-not-following-move",
    claim: "the spotlight follows a moved or grown target (T2)",
    kind: "browser",
    edits: [
      { file: "public/app/tour.js", find: "  follow(target);", replace: "  // planted: no observer follows the target" },
      {
        file: "public/app/tour.js",
        find: "    if (key !== spotSignature) layout();",
        replace: "    void key; // planted: the poll never re-measures a moved or grown target",
      },
      {
        file: "public/app/tour.js",
        find: "  window.setTimeout(() => layout(), 350);\n  window.setTimeout(() => layout(), 820);",
        replace: "  // planted: no late re-measure after the step is drawn",
      },
    ],
    expect: "T2 moved: the spotlight follows content inserted above it",
  },
  {
    id: "spotlight-not-following-replace",
    claim: "the spotlight re-finds a redrawn target (T2)",
    kind: "browser",
    edits: [
      {
        file: "public/app/tour.js",
        find: "    const again = step === undefined ? null : resolveTarget(step);",
        replace: "    const again = null; // planted: a redrawn target is never re-found",
      },
    ],
    expect: "T2 replace: the spotlight re-finds a redrawn target that moved",
  },
  {
    id: "tour-step-no-fallback",
    claim: "every step on a pod page has a no-pod fallback element (R1)",
    kind: "node",
    test: "tests/node/feathow-tours.test.ts",
    edits: [
      {
        file: "public/app/tourSteps.js",
        find: '        selector: \'[data-tour="pod-members"]\',\n        fallbackSelector: \'[data-tour="pod-explainer"]\',',
        replace: '        selector: \'[data-tour="pod-members"]\', // planted: no fallback selector',
      },
    ],
    expect: "has no explainer card to point at",
  },
  {
    id: "number-typed-in-topic",
    claim: "no rule number is typed into a topic sentence (H2)",
    kind: "node",
    test: "tests/node/feathow-content.test.ts",
    edits: [
      {
        file: "public/app/howFacts.js",
        find: "`After ${f.followUpDays} days waiting on maintainers (you can change the number), the row offers a polite follow-up message to copy and post yourself.`",
        replace: "`After 14 days waiting on maintainers (you can change the number), the row offers a polite follow-up message to copy and post yourself.`",
      },
    ],
    expect: "types a number into its own words",
  },
  {
    id: "themes-button-still-in-panel",
    claim: "the top of the side panel has no Light, Themes or Tour buttons (S1)",
    kind: "browser",
    edits: [
      {
        file: "public/app/chrome.js",
        find: "  if (control instanceof HTMLElement) clear(control);",
        replace: '  if (control instanceof HTMLElement) clear(control);\n  if (control instanceof HTMLElement) control.appendChild(el("a", "btn", "Themes")); // planted: the old cluster is back',
      },
    ],
    expect: "no Light, Themes or Tour at the top",
  },
  {
    id: "mode-switch-no-aria-checked",
    claim: "the mode switch announces its state (S2)",
    kind: "browser",
    edits: [
      {
        file: "public/app/chrome.js",
        find: '  sw.setAttribute("aria-checked", String(dark));',
        replace: "  // planted: the switch no longer says whether it is on",
      },
    ],
    expect: "the switch announces its state",
  },
  {
    id: "topic-missing-example",
    claim: "every topic renders its worked example (H2)",
    kind: "browser",
    edits: [
      {
        file: "public/app/pages/how.js",
        find: "  card.appendChild(ex);",
        replace: "  // planted: the worked example is never drawn",
      },
    ],
    expect: "renders all seven parts",
  },
  {
    id: "marker-left-in-list",
    claim: "no sliding marker is left in the list when the page is in the footer (S3)",
    kind: "browser",
    edits: [
      {
        file: "public/app/chrome.js",
        find: '  if (state.page === "how") {\n    nav.querySelector(":scope > .fx-ind")?.remove();\n  } else {\n    slideMarker(nav, "nav", "nav");\n  }',
        replace: '  slideMarker(nav, "nav", "nav");\n  if (state.page === "how") nav.appendChild(el("i", "fx-ind")); // planted: a stray marker in the list',
      },
    ],
    expect: "the sliding marker is not left in the list",
  },
];

function runPlant(plant, index) {
  const copy = mkdtempSync(join(tmpdir(), `feathow-plant-${index}-`));
  cpSync(ROOT, copy, {
    recursive: true,
    filter: (source) => !source.endsWith("/.git") && !source.includes("/.git/") && !source.includes("node_modules") && !source.includes("docs/evidence"),
  });
  try {
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
    for (const edit of plant.edits) {
      const path = join(copy, edit.file);
      const source = readFileSync(path, "utf8");
      if (!source.includes(edit.find)) return { ok: false, reason: `the plant's anchor is not in ${edit.file} any more`, output: "" };
      writeFileSync(path, source.replace(edit.find, edit.replace));
    }
    const isBrowser = plant.kind === "browser";
    const run = spawnSync("node", isBrowser ? ["scripts/feathow_e2e.mjs"] : ["--test", String(plant.test)], {
      cwd: copy,
      encoding: "utf8",
      timeout: isBrowser ? 600_000 : 180_000,
      env: isBrowser
        ? { ...process.env, FEATHOW_PORT: String(PLANT_PORT_BASE + index * 2), FEATHOW_NEW_PORT: String(PLANT_PORT_BASE + index * 2 + 1), FEATHOW_CDP_PORT: String(PLANT_CDP_BASE + index) }
        : process.env,
    });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const failed = run.status !== 0;
    const named = output.includes(plant.expect);
    return { ok: failed && named, reason: failed ? (named ? "caught" : "failed, but not on the named check") : "the check still passed", output };
  } finally {
    if (!KEEP) rmSync(copy, { recursive: true, force: true });
  }
}

function control() {
  const node = spawnSync("node", ["--test", "tests/node/feathow-tours.test.ts", "tests/node/feathow-content.test.ts"], { cwd: ROOT, encoding: "utf8", timeout: 180_000 });
  const browser = spawnSync("node", ["scripts/feathow_e2e.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, FEATHOW_PORT: String(PLANT_PORT_BASE - 2), FEATHOW_NEW_PORT: String(PLANT_PORT_BASE - 1), FEATHOW_CDP_PORT: String(PLANT_CDP_BASE - 2) },
  });
  return { ok: node.status === 0 && browser.status === 0, output: `${node.stdout ?? ""}\n${node.stderr ?? ""}\n${browser.stdout ?? ""}\n${browser.stderr ?? ""}` };
}

const lines = [
  "Planted-failure proofs for feature lane HOW (the tour, the sidebar and How it works).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];
console.log(lines[0]);
const controlRun = control();
console.log(lines[1]);
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  the lane's two node files and its browser run, unplanted`);
console.log(lines[lines.length - 1]);
if (!controlRun.ok) {
  writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);
  console.log(controlRun.output.slice(-2000));
  process.exit(1);
}
let caught = 0;
let total = 0;
for (const [index, plant] of PLANTS.entries()) {
  if (ONLY !== "" && plant.id !== ONLY) continue;
  total += 1;
  process.stdout.write(`planting ${plant.id} … `);
  const result = runPlant(plant, index);
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(32)} ${plant.claim}${result.ok ? "" : ` — ${result.reason}`}`;
  console.log(result.ok ? "caught" : `MISSED (${result.reason})`);
  lines.push(line);
  if (result.ok) caught += 1;
}
lines.push("", `RESULT: ${caught} of ${total} planted defects caught.`, "");
console.log(`\nRESULT: ${caught} of ${total} planted defects caught.`);
if (ONLY === "") {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);
}
process.exit(caught === total ? 0 : 1);
