#!/usr/bin/env node
/**
 * Planted-failure proofs for feature lane AML (the Activity, Metrics and Leaderboard tabs).
 *
 * "A test that has never failed is not evidence." For each rule this round adds that could be
 * broken quietly, this script copies the repository, plants one specific defect the rule exists
 * to catch, and shows the check named on the acceptance row fail.
 *
 * Six are defects only a browser can see - the Activity tab rebuilt on a filter, a Metrics chart
 * replayed on a click, the open bar at full width, tied members on one row, a sort redrawing the
 * rank chart, and a failed read drawn as empty - so those run `scripts/featAML_e2e.mjs` in the
 * copy. The rest are server rules caught by the lane's node files, which is much cheaper.
 *
 *   node scripts/featAML_planted_failures.mjs            # the proof run
 *   node scripts/featAML_planted_failures.mjs --only tied-members-one-row
 *   node scripts/featAML_planted_failures.mjs --keep     # leave the copies in place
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
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-AML");
/** The plant copies' Worker and CDP ports start here; raise the base if another run holds them. */
const PLANT_PORT_BASE = Number(process.env.FEATAML_PLANT_PORT_BASE ?? 8960);
const PLANT_CDP_BASE = Number(process.env.FEATAML_PLANT_CDP_BASE ?? 9460);

/** Each plant: the defect, the file, and the check that must catch it. */
const PLANTS = [
  {
    id: "page-returns-26-rows",
    claim: "a page never holds more than 25 events (AML-4)",
    file: "src/pod-activity.ts",
    find: "  const page = rows.slice(0, ACTIVITY_PAGE_SIZE);",
    replace: "  const page = rows; // planted: a page returns the 26 rows the LIMIT fetched",
    kind: "node",
    test: "tests/node/feataml-activity.test.ts",
    expect: "page 1 did not hold 25 rows",
  },
  {
    id: "older-skips-an-event",
    claim: "the cursor neither skips nor repeats an event that shares a timestamp (AML-4)",
    file: "src/pod-activity.ts",
    find: 'where.push("(e.at < ? OR (e.at = ? AND e.id < ?))");',
    replace: 'where.push("(e.at < ? OR (e.at = ? AND e.id > ?))"); // planted: the cursor compares the id the wrong way',
    kind: "node",
    test: "tests/node/feataml-activity.test.ts",
    expect: "an event sharing a timestamp was skipped or repeated",
  },
  {
    id: "history-past-90-days",
    claim: "the timeline reaches back 90 days and no further (AML-4)",
    file: "src/pod-activity.ts",
    find: "export const ACTIVITY_WINDOW_DAYS = 90;",
    replace: "export const ACTIVITY_WINDOW_DAYS = 900; // planted: history reaches back further than 90 days",
    kind: "node",
    test: "tests/node/feataml-activity.test.ts",
    expect: "events outside 90 days or inside it were wrong",
  },
  {
    id: "non-sharing-member-in-timeline",
    claim: "a member who does not share appears nowhere in the timeline (AML-5)",
    file: "src/pod-activity.ts",
    find: '"JOIN sharing_prefs sp ON sp.user_id = c.user_id AND sp.space_id = c.space_id AND sp.share_activity = 1 " +',
    replace: '"JOIN sharing_prefs sp ON sp.user_id = c.user_id AND sp.space_id = c.space_id AND sp.share_activity IN (0, 1) " + // planted: a non-sharing member appears',
    kind: "node",
    test: "tests/node/feataml-activity.test.ts",
    expect: "a member who does not share is named in the timeline",
  },
  {
    id: "activity-tab-rebuilt-on-filter",
    claim: "a board filter replaces only the lanes, never the counts card (AML-14)",
    file: "public/app/pages/pod-activity.js",
    find: "          view.show = value;\n          swapLanes();",
    replace:
      '          view.show = value;\n          swapLanes();\n          root.querySelector(".aml-now")?.replaceWith(nowCard()); // planted: a filter click rebuilds the counts card',
    kind: "browser",
    expect: "a filter click rebuilt the Activity tab",
  },
  {
    id: "metrics-uses-sent",
    claim: "the Metrics tab says Opened, never sent (AML-9)",
    file: "public/app/pages/pod-metrics.js",
    find: '  ["opened", "Opened"],',
    replace: '  ["opened", "Sent"], // planted: the screen says "sent"',
    kind: "node",
    test: "tests/node/feataml-metrics.test.ts",
    expect: "the Metrics tab says 'sent'",
  },
  {
    id: "open-bar-full-width",
    claim: "a member's open bar is their count against the member with the most (AML-8)",
    file: "public/app/pages/pod-metrics.js",
    find: "    refs.openBar.style.width = `${(Number(member.open_now ?? 0) / maxOpen) * 100}%`;",
    replace: '    refs.openBar.style.width = "100%"; // planted: every open bar spans the full width',
    kind: "browser",
    expect: "spans the full width regardless of its count",
  },
  {
    id: "tied-members-one-row",
    claim: "members on equal points share a rank and are drawn on their own rows (AML-11)",
    file: "public/app/pages/pod-leaderboard.js",
    find: "    const posOf = (week, login) => week.rows.findIndex((/** @type {any} */ row) => row.login === login) + 1;",
    replace:
      "    const posOf = (week, login) => week.rows.find((/** @type {any} */ row) => row.login === login)?.rank ?? 1; // planted: ties share a rank and so share a row",
    kind: "browser",
    expect: "two tied members are drawn on one row of the rank chart",
  },
  {
    id: "weeks-won-counts-this-week",
    claim: "weeks won counts frozen weeks only, never this week (AML-12)",
    file: "src/spaces.ts",
    find: "        won: !week.live && rank === 1 && score > 0,",
    replace: "        won: rank === 1 && score > 0, // planted: weeks won counts this week",
    kind: "node",
    test: "tests/node/feataml-leaderboard.test.ts",
    expect: "weeks won counted this week, which is not frozen yet",
  },
  {
    id: "failed-read-empty",
    claim: "a failed read says so and offers a retry, never an empty list (AML-15)",
    file: "public/app/pages/pod-activity.js",
    find:
      '    const retry = buttonOf("Retry", "primary");\n    retry.addEventListener("click", () => void start());\n    card.appendChild(retry);\n    body.appendChild(card);',
    replace:
      '    const retry = buttonOf("Retry", "primary");\n    retry.addEventListener("click", () => void start());\n    card.appendChild(retry);\n    body.appendChild(emptyPod()); // planted: a failed read is drawn as the empty state',
    kind: "browser",
    expect: "a failed activity read does not say so instead of looking empty",
  },
  {
    id: "metrics-chart-replays",
    claim: "switching the compare measure leaves the member cards' sparkline where it was (AML-14)",
    file: "public/app/pages/pod-metrics.js",
    find: '      segmented(MEASURES, view.measure, (value) => {\n        view.measure = value;\n        applyCompare();\n      }, "Measure"),',
    replace:
      '      segmented(MEASURES, view.measure, (value) => {\n        view.measure = value;\n        applyCompare();\n        const spark = document.querySelector(".aml-spark");\n        spark?.replaceWith(spark.cloneNode(true)); // planted: a compare click rebuilds the chart\n      }, "Measure"),',
    kind: "browser",
    expect: "a click rebuilt the Metrics chart",
  },
  {
    id: "leaderboard-chart-replays",
    claim: "sorting the season table leaves the rank chart where it was (AML-14)",
    file: "public/app/pages/pod-leaderboard.js",
    find: "        view.sort = key;\n        swapSeason();",
    replace: "        view.sort = key;\n        swapSeason();\n        applyFocus(); // planted: sorting redraws the chart",
    kind: "browser",
    expect: "a sort click rebuilt the Leaderboard chart",
  },
];

/** Copy the repository, plant one defect, and run the check that should catch it. */
function runPlant(plant, index) {
  const copy = mkdtempSync(join(tmpdir(), `feataml-plant-${index}-`));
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
    const run = spawnSync("node", isBrowser ? ["scripts/featAML_e2e.mjs"] : ["--test", String(plant.test)], {
      cwd: copy,
      encoding: "utf8",
      timeout: isBrowser ? 480_000 : 180_000,
      env: {
        ...process.env,
        FEATAML_PORT: String(PLANT_PORT_BASE + index),
        FEATAML_CDP_PORT: String(PLANT_CDP_BASE + index),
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

/** The control: the same checks on the unplanted tree must pass. */
function control() {
  const node = spawnSync(
    "node",
    [
      "--test",
      "tests/node/feataml-activity.test.ts",
      "tests/node/feataml-metrics.test.ts",
      "tests/node/feataml-leaderboard.test.ts",
      "tests/node/feataml-screen.test.ts",
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 240_000 },
  );
  const browser = spawnSync("node", ["scripts/featAML_e2e.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, FEATAML_PORT: "8959", FEATAML_CDP_PORT: "9459" },
  });
  return {
    ok: node.status === 0 && browser.status === 0,
    output: `${node.stdout ?? ""}\n${node.stderr ?? ""}\n${browser.stdout ?? ""}\n${browser.stderr ?? ""}`,
  };
}

const lines = [
  "Planted-failure proofs for feature lane AML (the Activity, Metrics and Leaderboard tabs).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];
console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  the lane's four node files and its browser run, unplanted`);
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
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(34)} ${plant.claim}`;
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
