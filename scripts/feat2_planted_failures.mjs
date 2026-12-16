#!/usr/bin/env node
/**
 * Planted-failure proofs for feature lane 2 (FEAT-2: pod review requests and editable task terms).
 *
 * "For every acceptance test, a planted-failure proof that it can fail" (build plan). A test that
 * has never failed is not evidence: it might be asserting something that is always true. So for
 * each rule this script copies the repo to a scratch directory, plants one specific defect the
 * rule exists to catch, and shows the matching test fail.
 *
 * Every plant here is a defect that would hurt a member: taking your own request, taking a lapsed
 * one, finishing somebody else's review, repricing claimed work, counting a review twice, paying
 * a member for their own request, telling the wrong person, freezing the wrong terms, or showing
 * a non-sharing member's request to the pod. The control run comes first, so a copy that is
 * broken for an unrelated reason cannot be mistaken for a caught defect.
 *
 * Nothing here touches the working tree: the copies live in the scratch directory.
 *
 *   node scripts/feat2_planted_failures.mjs           # proof run
 *   node scripts/feat2_planted_failures.mjs --keep    # leave the copies in place
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-2");

/** Each entry: the defect, the file it lives in, and the test that must catch it. */
const PLANTS = [
  {
    id: "take-own-request",
    claim: "a member cannot take their own review request",
    file: "src/reviews.ts",
    find: "\"WHERE id = ? AND space_id = ? AND state = 'open' AND requester_id <> ? \" +",
    replace: "\"WHERE id = ? AND space_id = ? AND state = 'open' AND ? IS NOT NULL \" + // planted: the requester may take it",
    test: "tests/node/feat2-reviews.test.ts",
    expect: "the requester cannot take their own",
  },
  {
    id: "take-lapsed",
    claim: "a request past its seven days cannot be taken",
    file: "src/reviews.ts",
    find: "\"WHERE id = ? AND space_id = ? AND state = 'open' AND requester_id <> ? \" +\n          \"AND julianday(lapse_at) > julianday(?)\",",
    replace: "\"WHERE id = ? AND space_id = ? AND state = 'open' AND requester_id <> ? \" +\n          \"AND julianday(lapse_at) > julianday(?) - 9999\", // planted: lapsed requests are takeable",
    test: "tests/node/feat2-reviews.test.ts",
    expect: "a request past its seven days cannot be taken",
  },
  {
    id: "done-not-taker",
    claim: "nobody but the taker can finish a review",
    file: "src/reviews.ts",
    find: "\"UPDATE pod_review_requests SET state = 'done', done_at = ?, outcome = ?, review_url = ?, closed_at = ? \" +\n          \"WHERE id = ? AND space_id = ? AND reviewer_id = ? AND state = 'taken'\",",
    replace: "\"UPDATE pod_review_requests SET state = 'done', done_at = ?, outcome = ?, review_url = ?, closed_at = ? \" +\n          \"WHERE id = ? AND space_id = ? AND ? IS NOT NULL AND state = 'taken'\", // planted: any member may finish it",
    test: "tests/node/feat2-reviews.test.ts",
    expect: "nobody else can mark it done",
  },
  {
    id: "terms-not-frozen",
    claim: "a live claim freezes the task's terms",
    file: "src/task-terms.ts",
    find: "  \"NOT EXISTS (SELECT 1 FROM claims WHERE repo_id = ? AND issue_number = ? AND state NOT IN ('merged', 'dropped'))\";",
    replace: "  \"? IS NOT NULL AND ? IS NOT NULL\"; // planted: claimed work can be repriced",
    test: "tests/node/feat2-terms.test.ts",
    expect: "a live claim freezes the terms",
  },
  {
    id: "review-paid-twice",
    claim: "a second review of the same pull request earns nothing",
    file: "src/credits.ts",
    find: "    const first = !seen.has(key);",
    replace: "    const first = true; // planted: every review earns again",
    test: "tests/node/feat2-review-credits.test.ts",
    expect: "a second review by the same reviewer",
  },
  {
    id: "own-request-paid",
    claim: "a member earns nothing for their own review request",
    file: "src/credits.ts",
    find: "          \"AND r.reviewer_id <> r.requester_id \" +",
    replace: "          \"AND 1 = 1 \" + // planted: a self-reviewed request earns",
    test: "tests/node/feat2-review-credits.test.ts",
    expect: "a row that names its own requester",
  },
  {
    id: "alert-to-wrong-member",
    claim: "only the requester is told when their request is taken",
    file: "src/reviews.ts",
    find: "        userId: row.requester_id,\n        type: \"review_taken\",",
    replace: "        userId: ctx.member.id, // planted: the taker is told, the requester is not\n        type: \"review_taken\",",
    test: "tests/node/feat2-reviews.test.ts",
    expect: "the requester is told when their request is taken",
  },
  {
    id: "claim-terms-wrong",
    claim: "a claim records the terms in force when it was made",
    file: "src/tasks.ts",
    find: "        .bind(claimId, frozenPoints, issue.done_when, input.now),",
    replace: "        .bind(claimId, 0, issue.done_when, input.now), // planted: the claim froze the wrong points",
    test: "tests/node/feat2-terms.test.ts",
    expect: "a live claim shows the frozen ones",
  },
  {
    id: "not-sharing-offered",
    claim: "a request from a member who does not share is not offered",
    file: "src/reviews.ts",
    find: "      Number(row.requester_sharing) === 1,",
    replace: "      true, // planted: a member who does not share is shown to the pod",
    test: "tests/node/feat2-reviews.test.ts",
    expect: "a member who does not share is not offered reviews",
  },
  {
    id: "review-turn",
    claim: "a completed pod review completes the reviewer's rotation turn (D23)",
    file: "src/rotation.ts",
    find: "\"UPDATE rotation_turns SET state = 'completed' WHERE space_id = ? AND user_id = ? AND repo_id = ? AND state IN ('offered', 'accepted')\",",
    replace: "\"UPDATE rotation_turns SET state = state WHERE space_id = ? AND 0 = 1 AND user_id = ? AND repo_id = ?\", // planted: the review never closes a turn",
    test: "tests/node/feat2-reviews.test.ts",
    expect: "a completed review completes the reviewer's rotation turn",
  },
];

/**
 * Copy the repository, plant one defect, and run one test file. Returns what happened.
 * @param {{ file: string, find: string, replace: string, test: string }} plant
 */
function runPlant(plant) {
  const copy = mkdtempSync(join(tmpdir(), "feat2-plant-"));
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

    const run = spawnSync("node", ["--test", plant.test], { cwd: copy, encoding: "utf8", timeout: 120_000 });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    // A planted defect is "caught" when the run fails AND the test it was aimed at is the one
    // that failed: a copy that broke for another reason must not count.
    const failed = run.status !== 0;
    const named = output.includes(plant.expect);
    return { ok: failed && named, reason: failed ? (named ? "caught" : "failed, but not the named test") : "the test still passed", output };
  } finally {
    if (!KEEP) rmSync(copy, { recursive: true, force: true });
  }
}

/** The control: the same tree, unplanted, must pass the same test files. */
function control() {
  const run = spawnSync(
    "node",
    ["--test", "tests/node/feat2-reviews.test.ts", "tests/node/feat2-terms.test.ts", "tests/node/feat2-review-credits.test.ts"],
    { cwd: ROOT, encoding: "utf8", timeout: 300_000 },
  );
  return { ok: run.status === 0, output: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
}

const lines = [
  "Planted-failure proofs for feature lane 2 (FEAT-2: pod review requests and task terms).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];

console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  the lane's three test files, unplanted`);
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
    console.log(result.output.split("\n").filter((row) => row.includes("not ok") || row.includes("✖")).slice(0, 4).join("\n"));
  }
}

lines.push("");
lines.push(`RESULT: ${caught} of ${PLANTS.length} planted defects caught.`);
console.log(`\n${caught} of ${PLANTS.length} planted defects caught.`);

mkdirSync(EVIDENCE, { recursive: true });
writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);

if (caught !== PLANTS.length) process.exitCode = 1;
