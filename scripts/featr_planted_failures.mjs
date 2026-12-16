#!/usr/bin/env node
/**
 * Planted-failure proofs for feature lane R (the peer-review screen and the nested menu).
 *
 * "A test that has never failed is not evidence" (build plan). For each rule this round adds, this
 * script copies the repository, plants one specific defect the rule exists to catch, and shows the
 * test named on the acceptance row fail.
 *
 * Seven of the eight are defects only a browser can see - a card that rebuilds itself on a click, a
 * row without its project's colour, a dropdown a keyboard cannot drive, a nested list the menu's
 * redraw loses, a missing sharing banner, a failed read drawn as an empty list, and a marker left
 * behind when its item changes size - so those plants run `scripts/featr_e2e.mjs` in the copy and
 * must fail with the check named below. The eighth (a credit figure typed into the copy) is caught
 * by `tests/node/featr-screen.test.ts` in the copy, which is much cheaper.
 *
 *   node scripts/featr_planted_failures.mjs           # the proof run
 *   node scripts/featr_planted_failures.mjs --only marker-before-fonts
 *   node scripts/featr_planted_failures.mjs --keep    # leave the copies in place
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
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-R");

/**
 * Each plant: the defect, the file it lives in, and the test that must catch it. A `browser` plant
 * runs the lane's browser run in the copy and must fail with `expect` among its failures.
 */
const PLANTS = [
  {
    id: "glance-rebuilds",
    claim: "the At a glance card is built once and a click never rebuilds it (the owner's bug)",
    file: "public/app/pages/pods.js",
    find: `    updateGlance();
    // The list is rebuilt under the search box, so the caret is put back where it was: typing must`,
    replace: `    glance = null; // planted: every click rebuilds the card, so its fill animation replays
    updateGlance();
    // The list is rebuilt under the search box, so the caret is put back where it was: typing must`,
    kind: "browser",
    expect: "a click rebuilt the At a glance card",
  },
  {
    id: "row-without-project-colour",
    claim: "every row wears its project's colour as its left edge",
    file: "public/app/pages/pods.js",
    find: `    item.style.setProperty("--pc", \`var(--project-\${project.slot >= 1 && project.slot <= 5 ? project.slot : "none"})\`);`,
    replace: `    void project; // planted: a row does not wear its project's colour`,
    kind: "browser",
    expect: "a row's edge is not its project's colour",
  },
  {
    id: "dropdown-no-keyboard",
    claim: "every dropdown opens and picks by keyboard",
    file: "public/app/pages/pods.js",
    find: `  button.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  });`,
    replace: `  // planted: a keyboard cannot open the dropdown`,
    kind: "browser",
    expect: "ArrowDown does not open the dropdown",
  },
  {
    id: "nested-list-lost",
    claim: "the nested list under Pods survives every menu redraw",
    file: "public/app/chrome.js",
    find: `      nav.appendChild(pair);
      nav.appendChild(entry.key === "pods" ? podsNested(state) : prsNested(state));
      continue;`,
    replace: `      nav.appendChild(pair);
      // planted: nothing puts the nested list back after the menu is cleared
      if (entry.key === "prs") nav.appendChild(prsNested(state));
      continue;`,
    kind: "browser",
    expect: "the nested list does not hold every one of the member's pods",
  },
  {
    id: "not-sharing-banner-missing",
    claim: "a member who does not share is told that reviews need sharing, and offered nothing else",
    file: "public/app/pages/pods.js",
    find: `    if (data.sharing !== true) {
      renderSharesOff();
      return;
    }`,
    replace: `    // planted: a member who does not share is shown the tab as if they did`,
    kind: "browser",
    expect: "the not-sharing banner does not say reviews need sharing",
  },
  {
    id: "failed-read-empty",
    claim: "a read that fails says so, and is never drawn as an empty list",
    file: "public/app/pages/pods.js",
    find: `      const waiting = root.querySelector(".rev-loading");
      if (waiting !== null) waiting.remove();
      fail(error);
      return;`,
    replace: `      const waiting = root.querySelector(".rev-loading");
      if (waiting !== null) waiting.remove();
      // planted: a failed read is drawn as an empty pod
      data = {
        sharing: true, you: "", lapse_days: 7, review_points: 3, projects: [], counts: { waiting: 0, in_review: 0, reviewed: 0, closed: 0 },
        weekly: [], typical_wait_hours: null, your_finished: { total: 0, credits: 0, rows: [] }, askable: { rows: [] },
        asked_of_you: { rows: [] }, you_asked: { rows: [] },
      };
      render();
      return;`,
    kind: "browser",
    expect: "a failed read does not say so",
  },
  {
    id: "marker-before-fonts",
    claim: "the menu and tab markers are re-placed when the current item changes size",
    file: "public/app/effects.js",
    find: `  followCurrentSize(box, slot, group);`,
    replace: `  // planted: the marker is placed once, from the size the item had before its font arrived`,
    kind: "browser",
    expect: "did not follow its item when the item changed size",
  },
  {
    id: "credits-typed-into-copy",
    claim: "the credits a review earns are read from the server's constant, never typed into the copy",
    file: "public/app/pages/pods.js",
    find: "      `Finishing earns you ${points} review credits, counts as your rotation turn for this repository, and tells ${row.mine ? \"you\" : row.requester} straight away.`,",
    replace: "      `Finishing earns you 3 review credits, counts as your rotation turn for this repository, and tells ${row.mine ? \"you\" : row.requester} straight away.`, // planted: the figure is typed in",
    kind: "node",
    test: "tests/node/featr-screen.test.ts",
    expect: "the copy types a credit figure in instead of reading it",
  },
];

/**
 * Copy the repository, plant one defect, and run the test that should catch it.
 * @param {typeof PLANTS[number]} plant
 * @param {number} index
 */
function runPlant(plant, index) {
  const copy = mkdtempSync(join(tmpdir(), `featr-plant-${index}-`));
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
    const run = spawnSync(
      "node",
      isBrowser ? ["scripts/featr_e2e.mjs"] : ["--test", String(plant.test)],
      {
        cwd: copy,
        encoding: "utf8",
        timeout: isBrowser ? 420_000 : 120_000,
        env: {
          ...process.env,
          // Its own ports, so a plant's run cannot collide with the real one. The base is an env
          // variable so the proof can be re-run while another run holds the defaults.
          FEATR_PORT: String(Number(process.env.FEATR_PLANT_PORT_BASE ?? 8900) + index),
          FEATR_CDP_PORT: String(Number(process.env.FEATR_PLANT_CDP_BASE ?? 9500) + index),
        },
      },
    );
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

/** The control: the same checks on the unpainted tree must pass. */
function control() {
  const node = spawnSync("node", ["--test", "tests/node/featr-screen.test.ts", "tests/node/featr-route.test.ts", "tests/node/featr-menu.test.ts"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180_000,
  });
  const browser = spawnSync("node", ["scripts/featr_e2e.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 420_000,
    env: { ...process.env, FEATR_PORT: String(Number(process.env.FEATR_PLANT_PORT_BASE ?? 8900) - 2), FEATR_CDP_PORT: String(Number(process.env.FEATR_PLANT_CDP_BASE ?? 9500) - 2) },
  });
  return {
    ok: node.status === 0 && browser.status === 0,
    output: `${node.stdout ?? ""}\n${node.stderr ?? ""}\n${browser.stdout ?? ""}\n${browser.stderr ?? ""}`,
  };
}

const lines = [
  "Planted-failure proofs for feature lane R (the peer-review screen and the nested menu).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];

console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  the lane's three node files and its browser run, unplanted`);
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
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(26)} ${plant.claim}`;
  lines.push(line);
  console.log(result.ok ? "caught" : `MISSED (${result.reason})`);
  if (!result.ok) {
    lines.push(`        ${result.reason}`);
    console.log(
      result.output
        .split("\n")
        .filter((row) => row.includes("FAIL") || row.includes("not ok") || row.includes("✖"))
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
