#!/usr/bin/env node
/**
 * Planted-failure proofs for feature lane CR (the Credits tab and the Rotation tab).
 *
 * "A test that has never failed is not evidence." For each rule this round adds that could be broken
 * quietly, this script copies the repository, plants one specific defect the rule exists to catch, and
 * shows the check named on the acceptance row fail.
 *
 * Four are defects only a browser can see - a tab that rebuilds itself on a filter click, a statement
 * that opens by itself, a forecast re-animated by a pause, and a number typed into the copy - so those
 * run `scripts/featcr_e2e.mjs` (or the screen test, for the copy) in the copy. The rest are server
 * rules, caught by the lane's node files, which is much cheaper.
 *
 *   node scripts/featcr_planted_failures.mjs            # the proof run
 *   node scripts/featcr_planted_failures.mjs --only quiet-turn-not-returned
 *   node scripts/featcr_planted_failures.mjs --keep     # leave the copies in place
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
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-CR");

/** Each plant: the defect, the file, and the check that must catch it. */
const PLANTS = [
  {
    id: "credits-tab-rebuilt-on-filter",
    claim: "a filter click replaces the list only, never the pod card or the week chart (CR-8)",
    file: "public/app/pages/pod-credits.js",
    find: `          box.querySelector(".cr-rows")?.replaceWith(rowsList());\n        });\n        segmented.appendChild(chip);`,
    replace: `          box.querySelector(".cr-rows")?.replaceWith(rowsList());\n          // planted: a filter click rebuilds a card that did not change\n          document.querySelector('[data-section="pod"]')?.replaceWith(podCard());\n        });\n        segmented.appendChild(chip);`,
    kind: "browser",
    expect: "a filter click rebuilt the pod card",
  },
  {
    id: "statement-open-by-default",
    claim: "the full statement is folded until the member opens it (CR-4)",
    file: "public/app/pages/pod-credits.js",
    find: `const view = { open: false, show: "all", from: "all", week: 7, pick: "", opened: "" };`,
    replace: `const view = { open: true, show: "all", from: "all", week: 7, pick: "", opened: "" }; // planted: open on arrival`,
    kind: "browser",
    expect: "the statement is open before anyone asked for it",
  },
  {
    id: "number-typed-into-copy",
    claim: "the copy reads its figures from the server's own constants (CR-6)",
    file: "public/app/pages/pod-credits.js",
    find: "`A finished pod review is always ${data.rules.review_points} credits.`",
    replace: '"A finished pod review is always 3 credits."',
    kind: "node",
    test: "tests/node/featcr-screen.test.ts",
    expect: "the copy types a credit figure in",
  },
  {
    id: "rotation-bars-replayed",
    claim: "pausing a member redraws the standing card only, never the forecast (CR-17)",
    file: "public/app/pages/pod-rotation.js",
    find: `      if (touches === "queue") {`,
    replace: `      if (touches !== "queue") nextNode?.replaceWith(nextCard()); // planted: a pause redraws the forecast too\n      if (touches === "queue") {`,
    kind: "browser",
    expect: "pausing rebuilt the forecast card",
  },
  {
    id: "forecast-differs-from-offer",
    claim: "the forecast's first entry is the turn the offer function would create (CR-10)",
    file: "src/rotation.ts",
    find: `    const free = repos\n      .filter((repo) => (repoBusy.get(repo.repo_id) ?? 0) <= at)\n      .sort((a, b) => (lastServed.get(a.repo_id) ?? 0) - (lastServed.get(b.repo_id) ?? 0) || a.repo_id.localeCompare(b.repo_id));`,
    replace: `    const free = repos\n      .filter((repo) => (repoBusy.get(repo.repo_id) ?? 0) <= at)\n      .sort((a, b) => (lastServed.get(a.repo_id) ?? 0) - (lastServed.get(b.repo_id) ?? 0) || a.repo_id.localeCompare(b.repo_id))\n      .slice(1); // planted: the forecast skips the repository the offer would pick`,
    kind: "node",
    test: "tests/node/featcr-forecast.test.ts",
    expect: "the forecast's first repository is not the one the offer picked",
  },
  {
    id: "quiet-turn-not-returned",
    claim: "a turn quiet for two weeks goes back to the queue (CR-15)",
    file: "src/rotation.ts",
    find: `  return wholeDays(last, now) >= QUIET_RETURN_DAYS ? "quiet" : "keep";`,
    replace: `  return wholeDays(last, now) >= 86_400 ? "quiet" : "keep"; // planted: never returned`,
    kind: "node",
    test: "tests/node/featcr-quiet.test.ts",
    expect: "the quiet turn was not returned",
  },
  {
    id: "extension-without-pull-request",
    claim: "a turn cannot be extended without a pull request on its claim (CR-14)",
    file: "src/rotation.ts",
    find: `  if (turn.pr_id === null || turn.pr_id === "" || turn.pr_state !== "open") return { ok: false, reason: "no_pull_request" };`,
    replace: `  // planted: an extension with no pull request is allowed`,
    kind: "node",
    test: "tests/node/featcr-extend.test.ts",
    expect: "an extension was allowed with no pull request",
  },
  {
    id: "non-owner-sets-turn-length",
    claim: "only a repository's owner, the member who added it, or the pod's owner sets its turn length (CR-13)",
    file: "src/rotation.ts",
    find: `  if (\n    !canSetTurnLength({ owner: repo.owner, addedBy: repo.added_by, podOwnerId: repo.pod_owner }, { id: input.userId, login: input.login })\n  ) {\n    return { ok: false, reason: "not_owner" };\n  }`,
    replace: `  // planted: anybody in the pod may set the length`,
    kind: "node",
    test: "tests/node/featcr-turnlength.test.ts",
    expect: "a member who is not the repository's owner set its turn length",
  },
];

/** Copy the repository, plant one defect, and run the check that should catch it. */
function runPlant(plant, index) {
  const copy = mkdtempSync(join(tmpdir(), `featcr-plant-${index}-`));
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

    const isBrowser = plant.kind === "browser";
    const run = spawnSync("node", isBrowser ? ["scripts/featcr_e2e.mjs"] : ["--test", String(plant.test)], {
      cwd: copy,
      encoding: "utf8",
      timeout: isBrowser ? 420_000 : 180_000,
      env: {
        ...process.env,
        FEATCR_PORT: String(8930 + index),
        FEATCR_CDP_PORT: String(9530 + index),
      },
    });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const failed = run.status !== 0;
    const named = output.includes(plant.expect);
    return {
      ok: failed && named,
      reason: failed ? (named ? "caught" : "failed, but not on the named check") : "the check still passed",
      output,
    };
  } finally {
    if (!KEEP) rmSync(copy, { recursive: true, force: true });
  }
}

/** The control: the same checks on the unpainted tree must pass. */
function control() {
  const node = spawnSync(
    "node",
    [
      "--test",
      "tests/node/featcr-screen.test.ts",
      "tests/node/featcr-route.test.ts",
      "tests/node/featcr-forecast.test.ts",
      "tests/node/featcr-extend.test.ts",
      "tests/node/featcr-turnlength.test.ts",
      "tests/node/featcr-quiet.test.ts",
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 240_000 },
  );
  const browser = spawnSync("node", ["scripts/featcr_e2e.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, FEATCR_PORT: "8929", FEATCR_CDP_PORT: "9529" },
  });
  return {
    ok: node.status === 0 && browser.status === 0,
    output: `${node.stdout ?? ""}\n${node.stderr ?? ""}\n${browser.stdout ?? ""}\n${browser.stderr ?? ""}`,
  };
}

const lines = [
  "Planted-failure proofs for feature lane CR (the Credits tab and the Rotation tab).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];
console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  the lane's six node files and its browser run, unplanted`);
console.log(lines.at(-1));
if (!controlRun.ok) {
  console.error(
    controlRun.output
      .split("\n")
      .filter((row) => row.includes("FAIL") || row.includes("not ok") || row.includes("✖") || row.includes("checks passed"))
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
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(32)} ${plant.claim}`;
  lines.push(line);
  console.log(result.ok ? "caught" : `MISSED (${result.reason})`);
  if (!result.ok) {
    lines.push(`        ${result.reason}`);
    console.log(
      result.output
        .split("\n")
        .filter((row) => row.includes("FAIL") || row.includes("not ok") || row.includes("✖") || row.includes("Error"))
        .slice(-8)
        .join("\n"),
    );
  }
}

lines.push("");
lines.push(`RESULT: ${caught} of ${chosen.length} planted defects caught.`);
lines.push("");
mkdirSync(EVIDENCE, { recursive: true });
writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);
console.log("");
console.log(lines.at(-3));
if (caught !== chosen.length) process.exitCode = 1;
