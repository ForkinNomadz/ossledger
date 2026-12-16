#!/usr/bin/env node
/**
 * Planted-failure proofs for FEAT-1: followed repositories with label filters (D22, A31-A38).
 *
 * For each rule this script copies the repo to a scratch directory, plants the one defect the
 * rule exists to catch, and shows the matching test fail. The control run comes first, so a
 * copy that is broken for an unrelated reason cannot be mistaken for a caught defect. Nothing
 * here touches the working tree.
 *
 * Each plant quotes the acceptance row (A31-A38) it guards.
 *
 *   node scripts/feat1_planted_failures.mjs          # proof run
 *   node scripts/feat1_planted_failures.mjs --keep   # leave the copies in place
 *   node scripts/feat1_planted_failures.mjs --only=<id>[,<id>]
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-1");
// `--only=<id>[,<id>]` reruns just those plants (and prints, without rewriting the evidence file).
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) ?? "").slice("--only=".length).split(",").filter(Boolean);

/** Each entry: the defect, the file it lives in, the acceptance row, and the test that must catch it. */
const ALL_PLANTS = [
  // A31: member isolation - A's follows are A's, and only A's.
  { id: "FEAT1-read-other", claim: "A31: the followed list does not expose another member's repositories", file: "src/followed.ts", find: "`WHERE f.user_id = ?${includeDropped ? \"\" : \" AND f.status = 'active'\"} `", replace: "`WHERE ? IS NOT NULL${includeDropped ? \"\" : \" AND f.status = 'active'\"} `", test: "tests/node/m3-scope-a13.test.ts", expect: "B's followed list held A's repository" },
  { id: "FEAT1-mutate-other", claim: "A31: a member cannot edit or remove another member's follow", file: "src/followed.ts", find: "SELECT id FROM followed_repos WHERE id = ? AND user_id = ?", replace: "SELECT id FROM followed_repos WHERE id = ? AND ? IS NOT NULL", test: "tests/node/m3-scope-a13.test.ts", expect: "DELETE /api/v1/followed" },
  { id: "FEAT1-cache-scope", claim: "A31: an unfollow only clears its own cache", file: "src/followed.ts", find: "DELETE FROM followed_issues WHERE follow_id = ?", replace: "DELETE FROM followed_issues WHERE ? IS NOT NULL", test: "tests/node/feat1-followed.test.ts", expect: "A's unfollow cleared B's cached issues" },
  { id: "FEAT1-stale-refresh", claim: "A37: a stale refresh cannot overwrite newer cached issues", file: "src/followed.ts", find: "AND refresh_generation = ? AND status = 'active'", replace: "AND ? IS NOT NULL AND status = 'active'", test: "tests/node/feat1-followed.test.ts", expect: "a refresh started from a stale cursor cannot disturb the published snapshot" },

  // D22: nothing about a member's followed repos appears on any pod page or pod route.
  { id: "FEAT1-pod-isolation", claim: "D22/A31: no pod route exposes a followed repository", file: "src/spaces.ts", find: "      nobody_sharing: open.length === 0 ? sharingCount === 0 : false,", replace: "      nobody_sharing: open.length === 0 ? sharingCount === 0 : false,\n      leak: String(((await ctx.env.DB.prepare(\"SELECT title AS t FROM followed_issues LIMIT 1\").first()) as any)?.t ?? \"\"),", test: "tests/node/feat1-followed.test.ts", expect: "listed the followed repository's issue" },

  // A33: only unassigned open issues are listed, and a pull request is never an issue.
  { id: "FEAT1-unassigned-only", claim: "A33: only the issues nobody is assigned to are listed", file: "src/followed.ts", find: "const stored = pageIssues.filter((issue) => !issue.assigned);", replace: "const stored = pageIssues;", test: "tests/node/feat1-followed.test.ts", expect: "an assigned issue or a pull request was listed" },

  // A34: a chosen label that no longer exists is FLAGGED, never shown as zero matches.
  { id: "FEAT1-missing-label", claim: "A34: a label that has gone is flagged, never shown as zero matches", file: "src/followed.ts", find: "const labelMissing = filterOn && missingLabels.length === follow.labels.length;", replace: "const labelMissing = filterOn && false;", test: "tests/node/feat1-followed.test.ts", expect: "the missing label was not flagged" },

  // A34: "N match, of M open" always shows BOTH numbers.
  { id: "FEAT1-both-numbers", claim: "A34: the filter shows both numbers, never just the match count", file: "src/followed.ts", find: "else countsDisplay = `${n(counts.matched)} match, of ${n(counts.open)} open`;", replace: "else countsDisplay = `${n(counts.matched)} match`;", test: "tests/node/feat1-followed.test.ts", expect: "1 match, of 3 open" },

  // A36: a failed fetch is recorded, the last set stays, and it is NEVER an empty list.
  { id: "FEAT1-failed-not-empty", claim: "A36: a failed fetch keeps the last set and is never an empty list", file: "src/followed.ts", find: "result.outcome = \"failed\";", replace: "result.outcome = \"failed\";\n      await env.DB.prepare(\"DELETE FROM followed_issues WHERE follow_id = ?\").bind(follow.id).run();", test: "tests/node/feat1-followed.test.ts", expect: "a failed refresh emptied the list" },

  // A35: a repo that turns private or disappears is dropped with a visible reason, and its issues go.
  { id: "FEAT1-drop-reason", claim: "A35: a dropped repository's cached issues go with it", file: "src/followed.ts", find: "`DELETE FROM followed_issues WHERE follow_id = ? AND ${ownsGeneration}`", replace: "`DELETE FROM followed_issues WHERE follow_id = ? AND 0 AND ${ownsGeneration}`", test: "tests/node/feat1-followed.test.ts", expect: "the dropped repository's cached issues were kept" },
];
const PLANTS = ONLY.length === 0 ? ALL_PLANTS : ALL_PLANTS.filter((plant) => ONLY.includes(plant.id));

/** A node test file, or a python test file (`*.py`), run in `cwd`. */
function runTest(test, cwd, timeout = 180_000) {
  if (test.endsWith(".py")) {
    return spawnSync("python3", ["-m", "unittest", test], { cwd, encoding: "utf8", timeout });
  }
  return spawnSync("node", ["--test", test], { cwd, encoding: "utf8", timeout });
}

function runPlant(plant) {
  const copy = mkdtempSync(join(tmpdir(), "feat1-plant-"));
  cpSync(ROOT, copy, {
    recursive: true,
    filter: (source) => !source.includes("/.git/") && !source.includes("node_modules") && !source.includes("docs/evidence"),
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

const lines = ["Planted-failure proofs for FEAT-1 (followed repositories, D22, A31-A38).", "Each plant is one defect a rule exists to catch; the unplanted control runs first.", ""];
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
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(24)} ${plant.claim}`;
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
  writeFileSync(join(EVIDENCE, "feat1-plants.txt"), `${lines.join("\n")}\n`);
}
if (caught !== PLANTS.length) process.exitCode = 1;
