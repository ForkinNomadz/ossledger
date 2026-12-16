#!/usr/bin/env node
/**
 * Planted-failure proofs for FIX-PAGES (the six bugs from the 14 Dec page audit).
 *
 * "A test that has never failed is not evidence" (build plan). For each rule this round adds,
 * this script copies the repository, plants one specific defect the rule exists to catch, and
 * shows the test named on the acceptance row fail - on the named check, not merely fail.
 *
 * All six are defects only a browser can see (a 19px column at 390, an invisible current tab, a
 * Find work row without its points, a fixed credits line, a Show more that skips one alert, a
 * sentence printed twice), so each plant runs `scripts/fixpages_e2e.mjs` in the copy with the
 * section that holds the rule (`--only=`) and must fail with `expect` among its failures.
 *
 *   node scripts/fixpages_planted_failures.mjs            # the proof run
 *   node scripts/fixpages_planted_failures.mjs --only stack-column-19px
 *   node scripts/fixpages_planted_failures.mjs --keep     # leave the copies in place
 *
 * Nothing here touches the working tree: the copies live in the scratch directory.
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const ONLY = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";
const EVIDENCE = join(ROOT, "docs", "evidence", "FIX-PAGES");

/**
 * Each plant: the defect, the file it lives in, the browser section that holds the rule and the
 * check it must fail on.
 */
const PLANTS = [
  {
    id: "stack-column-19px",
    claim: "FP-1: below 600px a data table stacks instead of squeezing a column to 19px",
    file: "public/app.css",
    find: ` * and is not drawn.
 */
@media (max-width: 600px) {
  table { display: block; width: 100%; overflow-x: visible; }`,
    replace: ` * and is not drawn.
 */
/* planted: the stacked phone layout is switched off, so the columns squeeze as they did */
@media (max-width: 1px) {
  table { display: block; width: 100%; overflow-x: visible; }`,
    section: "tables",
    expect: "every table is stacked",
  },
  {
    id: "tab-on-marker-ink-on-phone",
    claim: "FP-2: on a phone the current tab wears the marker's own look, so its label is readable",
    file: "public/themes/riso.css",
    find: `  [data-variant=riso] .tabs a[aria-current="page"] {
    background: var(--nav-on-bg); color: var(--nav-on-ink); box-shadow: 3px 3px 0 var(--s2);
  }`,
    replace: `  /* planted: the tab keeps the marker's ink with no marker drawn behind it */
  [data-variant=riso] .tabs a[aria-current="page"] { background: transparent; }`,
    section: "tabs",
    expect: "the current tab's label meets AA",
  },
  {
    id: "work-row-without-points",
    claim: "FP-3: every Find work row shows the task's points and where they came from",
    file: "public/app/pages/work.js",
    find: `  if (task.points === null || task.points === undefined || task.points_source === "none") {`,
    replace: `  if (true) { // planted: every task is drawn as having no points`,
    section: "work",
    expect: "the labelled task shows the server's points",
  },
  {
    id: "overview-credits-fixed-text",
    claim: "FP-4: Overview's credit line shows the pod's real balance",
    file: "public/app/pages/overview.js",
    find: `  const creditsValue = el("b", undefined, String(pod.credits?.display ?? "0"));`,
    replace: `  const creditsValue = el("b", undefined, "And every entry behind it"); // planted: fixed text`,
    section: "pod",
    expect: "the credit line is the API's own balance",
  },
  {
    id: "show-more-skips-one",
    claim: "FP-5: Show more reaches every alert exactly once",
    file: "public/app/pages/alerts.js",
    find: `      for (const row of /** @type {AlertRow[]} */ (next.rows ?? [])) {`,
    replace: `      for (const row of /** @type {AlertRow[]} */ (next.rows ?? []).slice(1)) { // planted: one alert skipped`,
    section: "alerts",
    expect: "Show more appends the second page, keeping the first",
  },
  {
    id: "lessons-sentence-twice",
    claim: "FP-6: Lessons prints the empty sentence once",
    file: "public/app/pages/lessons.js",
    find: `    card.appendChild(empty(note === "" ? "Nothing is waiting for a decision." : note));`,
    replace:
      `    card.appendChild(el("p", "hint", note)); // planted: the sentence is drawn twice again\n` +
      `    card.appendChild(empty("Nothing is waiting for a decision."));`,
    section: "lessons",
    expect: "the empty sentence appears once",
  },
];

/** @param {any} plant @param {number} index */
function runPlant(plant, index) {
  mkdirSync(tmpdir(), { recursive: true });
  const copy = mkdtempSync(join(tmpdir(), "fixpages-plant-"));
  cpSync(ROOT, copy, {
    recursive: true,
    filter: (source) =>
      !source.endsWith("/.git") && !source.includes("/.git/") && !source.includes("node_modules") && !source.includes("docs/evidence"),
  });
  try {
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));

    const path = join(copy, plant.file);
    const source = readFileSync(path, "utf8");
    if (!source.includes(plant.find)) {
      return { ok: false, reason: `the plant's anchor is not in ${plant.file} any more`, output: "" };
    }
    writeFileSync(path, source.replace(plant.find, plant.replace));

    const run = spawnSync("node", ["scripts/fixpages_e2e.mjs", `--only=${plant.section}`], {
      cwd: copy,
      encoding: "utf8",
      timeout: 720_000,
      env: {
        ...process.env,
        // Its own ports, so a plant's run cannot collide with the real one or another plant. The
        // base is an env variable so the proof can be re-run while another run holds the defaults.
        FIXPAGES_PORT: String(Number(process.env.FIXPAGES_PLANT_PORT_BASE ?? 8930) + index),
        FIXPAGES_CDP_PORT: String(Number(process.env.FIXPAGES_PLANT_CDP_BASE ?? 9530) + index),
      },
    });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    // Caught means: the run failed AND the check named on the acceptance row is among the failures.
    const failed = run.status !== 0;
    const named = output.includes(plant.expect);
    return {
      ok: failed && named,
      reason: failed ? (named ? "caught" : "failed, but not on the named check") : "the test still passed",
      output,
    };
  } finally {
    if (!KEEP) rmSync(copy, { recursive: true, force: true });
  }
}

/** The control: the node files and the whole browser run on the unpainted tree must pass. */
function control() {
  const node = spawnSync(
    "node",
    [
      "--test",
      "tests/node/fixpages-alerts.test.ts",
      "tests/node/fixpages-work.test.ts",
      "tests/node/fixpages-overview.test.ts",
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 300_000 },
  );
  const browser = spawnSync("node", ["scripts/fixpages_e2e.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 900_000,
    env: { ...process.env, FIXPAGES_PORT: String(Number(process.env.FIXPAGES_PLANT_PORT_BASE ?? 8930) + 8), FIXPAGES_CDP_PORT: String(Number(process.env.FIXPAGES_PLANT_CDP_BASE ?? 9530) + 8) },
  });
  return {
    ok: node.status === 0 && browser.status === 0,
    output: `${node.stdout ?? ""}\n${node.stderr ?? ""}\n${browser.stdout ?? ""}\n${browser.stderr ?? ""}`,
  };
}

const lines = [
  "Planted-failure proofs for FIX-PAGES (the six bugs from the 14 Dec page audit).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];

console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  the round's three node files and its browser run, unplanted`);
console.log(lines.at(-1));
if (!controlRun.ok) {
  console.error(
    controlRun.output
      .split("\n")
      .filter((row) => row.includes("FAIL") || row.includes("not ok") || row.includes("✖") || row.includes("RESULT:"))
      .slice(-12)
      .join("\n"),
  );
  process.exitCode = 1;
  process.exit();
}

let caught = 0;
const chosen = ONLY === "" ? PLANTS : PLANTS.filter((plant) => plant.id === ONLY);
for (const [index, plant] of chosen.entries()) {
  process.stdout.write(`planting ${plant.id} … `);
  const result = runPlant(plant, index);
  if (result.ok) caught += 1;
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(28)} ${plant.claim}`;
  lines.push(line);
  console.log(result.ok ? "caught" : `MISSED (${result.reason})`);
  if (!result.ok) {
    lines.push(`        ${result.reason}`);
    console.log(
      result.output
        .split("\n")
        .filter((row) => row.includes("FAIL") || row.includes("FAILED") || row.includes("✖"))
        .slice(0, 6)
        .join("\n"),
    );
  }
}

lines.push("");
lines.push(`RESULT: ${caught} of ${chosen.length} planted defects caught.`);
console.log(`\n${caught} of ${chosen.length} planted defects caught.`);

mkdirSync(EVIDENCE, { recursive: true });
writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);

if (caught !== chosen.length) process.exitCode = 1;
