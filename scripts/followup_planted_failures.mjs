#!/usr/bin/env node
/**
 * Planted-failure proofs for the fix-round follow-up (whole-nightly budget, authored issues, re-adding a
 * repo that is public again, the skipped-test rule).
 *
 * For each rule this script copies the repo to a scratch directory, plants the one defect the
 * rule exists to catch, and shows the matching test fail. The control run comes first, so a
 * copy that is broken for an unrelated reason cannot be mistaken for a caught defect. Nothing
 * here touches the working tree.
 *
 *   node scripts/followup_planted_failures.mjs          # proof run
 *   node scripts/followup_planted_failures.mjs --keep   # leave the copies in place
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const EVIDENCE = join(ROOT, "docs", "evidence", "FIX-FOLLOWUP");
// `--only=<id>[,<id>]` reruns just those plants (and prints, without rewriting the evidence file).
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) ?? "").slice("--only=".length).split(",").filter(Boolean);

/** Each entry: the defect, the file it lives in, and the test that must catch it. */
const ALL_PLANTS = [
  {
    id: "FU1-per-pod-reads-back",
    claim: "the nightly pass reads each pod's owner and name once with the pod list, not again per pod",
    file: "src/rotation.ts",
    find: "    const context = await rotationContext(db, pod.id);\n    const lengths = await turnLengths(db, pod.id);",
    replace:
      "    const context = await rotationContext(db, pod.id);\n" +
      "    await db.prepare(\"SELECT owner_id FROM spaces WHERE id = ?\").bind(pod.id).first();\n" +
      "    await db.prepare(\"SELECT name FROM spaces WHERE id = ?\").bind(pod.id).first();\n" +
      "    const lengths = await turnLengths(db, pod.id);",
    test: "tests/node/followup-nightly-budget.test.ts",
    expect: "the whole nightly run stays inside 50 D1 queries",
  },
  {
    id: "FU1-credits-unbatched",
    claim: "the pod's credit entries go in as one batch, not one query each",
    file: "src/credits.ts",
    find: "  if (statements.length > 0) await db.batch(statements);",
    replace: "  for (const statement of statements) await statement.run();",
    test: "tests/node/followup-nightly-budget.test.ts",
    expect: "the whole nightly run stays inside 50 D1 queries",
  },
  {
    id: "FU2-no-window",
    claim: "an authored issue is placed in a window by its created date",
    file: "src/metrics.ts",
    find: "(a.created_at IS NULL OR a.created_at >= ?)",
    replace: "(? IS NOT NULL)",
    test: "tests/node/followup-authored-issues.test.ts",
    expect: "authored issues count toward contribution, inside the window by their created date",
  },
  {
    id: "FU2-search-every-tick",
    claim: "the issue search runs once per completed pass, not once per tick",
    file: "src/sync.ts",
    find: "if (last !== null && last.pass === pass) return;",
    replace: "// planted: no once-per-pass marker",
    test: "tests/node/followup-authored-issues.test.ts",
    expect: "when a pass takes many ticks the search still runs once for the pass",
  },
  {
    id: "FU2-private-counted",
    claim: "an authored issue in a private repository does not count",
    file: "src/metrics.ts",
    find: "\"WHERE a.user_id = ? AND r.is_private = 0\"",
    replace: "\"WHERE a.user_id = ?\"",
    test: "tests/node/followup-authored-issues.test.ts",
    expect: "an issue in a repository that is private does not count",
  },
  {
    id: "FU2-foreign-author",
    claim: "another person's issue is not stored as the member's",
    file: "src/sync.ts",
    find: "if (!isAuthored(item, deps.member)) continue;",
    replace: "// planted: any author",
    test: "tests/node/followup-authored-issues.test.ts",
    expect: "another person's issue, and a pull request in the issue results, are not stored",
  },
  {
    id: "FU2-pr-stored",
    claim: "a pull request in the issue results is not stored as an issue",
    file: "src/sync.ts",
    find: "if (item.pull_request !== undefined && item.pull_request !== null) continue;",
    replace: "// planted: pull requests kept",
    test: "tests/node/followup-authored-issues.test.ts",
    expect: "another person's issue, and a pull request in the issue results, are not stored",
  },
  {
    id: "FU2-date-dropped",
    claim: "the created date reaches the ledger",
    file: "src/sync.ts",
    find: "createdAt === \"\" ? null : createdAt,",
    replace: "null,",
    test: "tests/node/followup-authored-issues.test.ts",
    expect: "the sync stores the member's authored public issues with their created date",
  },
  {
    id: "FU2-marker-early",
    claim: "a spent budget leaves the pass marker where it was, so the search is retried",
    file: "src/sync.ts",
    find: "  const response = await deps.github.get(\n    `/search/issues?q=${query}&sort=created",
    replace: "  await writeCursor(deps.db, deps.member, \"issues\", JSON.stringify({ pass, total: null, capped: false }), now); // planted: marker before the work\n  const response = await deps.github.get(\n    `/search/issues?q=${query}&sort=created",
    test: "tests/node/followup-authored-issues.test.ts",
    expect: "a failed issue search is retried on the very next tick",
  },
  {
    id: "FU3-always-refused",
    claim: "a dropped repository that is public again can be added back",
    file: "src/tasks.ts",
    find: "if (verification.outcome !== \"public\") return jsonError(409, \"private_repo\");",
    replace: "return jsonError(409, \"private_repo\");",
    test: "tests/node/followup-readd-repo.test.ts",
    expect: "a dropped repository that is public again is accepted, linked, and no longer flagged",
  },
  {
    id: "FU3-no-recheck",
    claim: "the re-add trusts nothing: a still-private dropped repository is refused",
    file: "src/tasks.ts",
    find: "if (verification.outcome !== \"public\") return jsonError(409, \"private_repo\");",
    replace: "// planted: the flag is cleared without looking",
    test: "tests/node/followup-readd-repo.test.ts",
    expect: "a dropped repository that is still private is refused",
  },
  {
    id: "FU3-unverified-clears",
    claim: "with nothing able to check, the flag is not cleared",
    file: "src/tasks.ts",
    find: "if (verification.outcome !== \"public\") return jsonError(409, \"private_repo\");",
    replace: "if (verification.outcome === \"private\") return jsonError(409, \"private_repo\");",
    test: "tests/node/followup-readd-repo.test.ts",
    expect: "with no connection to check with, a dropped repository stays out",
  },
  {
    id: "FU3-flag-kept",
    claim: "an accepted repository stops being flagged private",
    file: "src/tasks.ts",
    find: "UPDATE repos SET is_private = 0, updated_at = ? WHERE id = ?",
    replace: "UPDATE repos SET updated_at = ? WHERE id = ?",
    test: "tests/node/followup-readd-repo.test.ts",
    expect: "a dropped repository that is public again is accepted, linked, and no longer flagged",
  },
  {
    id: "FU4-spec-includes-all",
    claim: "the tech-spec says a member who does not share is not in the balances answer",
    file: "docs/tech-spec.md",
    find: "**Members who do not share are not in the answer** (owner decision, 2026-12-13; D22 read strictly). A member who has not opted in to sharing with the pod, and a member who has left it, has no row on this route",
    replace: "**Everyone is in the answer.** A member who shares with the pod, and one who has left it, has a row on this route",
    test: "tests/node/followup-docs.test.ts",
    expect: "the tech-spec says a member who does not share is not in the balances route",
  },
  {
    id: "FU4-spec-zero",
    claim: "the tech-spec says an absent member is not a zero balance",
    file: "docs/tech-spec.md",
    find: "never as a zero balance",
    replace: "as a zero balance",
    test: "tests/node/followup-docs.test.ts",
    expect: "the tech-spec says a member who does not share is not in the balances route",
  },
  {
    id: "FU4-notes-silent",
    claim: "the add-on's notes say a member who does not share is missing, not zero",
    file: "docs/build-plan.md",
    find: "- A member who does not share with the pod (not opted in, or left) is not in the route's answer: the add-on cannot order them until they opt in, and must treat their absence as not eligible, never as a zero balance.",
    replace: "- Everyone is in the answer.",
    test: "tests/node/followup-docs.test.ts",
    expect: "the add-on's notes (M9 in the build plan) say the same",
  },
  {
    id: "FU5-table-missing",
    claim: "every table in schema.sql is in the spec's data model",
    file: "docs/tech-spec.md",
    find: "- `credit_entries(id PK",
    replace: "- `credit_ledger(id PK",
    test: "tests/node/followup-docs.test.ts",
    expect: "every table in schema.sql is in the spec's data model",
  },
  {
    id: "FU5-column-missing",
    claim: "every column is named in its table's data-model line",
    file: "docs/tech-spec.md",
    find: "ci_checked_at, body_excerpt, merged_commit, ",
    replace: "",
    test: "tests/node/followup-docs.test.ts",
    expect: "every column in schema.sql is named in its table's data-model line",
  },
  {
    id: "FU5-route-missing",
    claim: "every route in src/routes.ts is in the spec's interface section",
    file: "docs/tech-spec.md",
    find: "/spaces/:id/rotation/not-now |",
    replace: "/spaces/:id/rotation/pass |",
    test: "tests/node/followup-docs.test.ts",
    expect: "every route in src/routes.ts is in the spec's interface section",
  },
  {
    id: "FU5-authored-search-unstated",
    claim: "the spec states the authored-issue search",
    file: "docs/tech-spec.md",
    find: "`author:<login> type:issue is:public`, newest first",
    replace: "a search, newest first",
    test: "tests/node/followup-docs.test.ts",
    expect: "the authored-issue discovery is in the spec",
  },
  {
    id: "FU5-readd-unstated",
    claim: "the spec states that the public check runs again on a re-add",
    file: "docs/tech-spec.md",
    find: "the add runs the public check again at that moment",
    replace: "the add is accepted at that moment",
    test: "tests/node/followup-docs.test.ts",
    expect: "a repository dropped for turning private can be added back",
  },
  {
    id: "FU5-nightly-rule-unstated",
    claim: "the spec names the test that holds the whole nightly run to 50 queries",
    file: "docs/tech-spec.md",
    find: "`tests/node/followup-nightly-budget.test.ts` counts",
    replace: "a test counts",
    test: "tests/node/followup-docs.test.ts",
    expect: "the whole nightly run's budget is a stated rule with its test",
  },
  {
    id: "FU6-no-stand-in",
    claim: "the backend's route rules can be checked with no fastapi installed",
    file: "desktop/dashboard/plugin_api.py",
    find: "    APIRouter = _StandInRouter  # type: ignore[assignment,misc]",
    replace: "    APIRouter = lambda: None  # type: ignore[assignment,misc]  # planted: nothing to inspect",
    test: "tests/node/followup-skips.test.ts",
    expect: "the plugin backend's route rules run with no fastapi installed",
  },
  {
    id: "FU6-fastapi-skip-allowed",
    claim: "a skip for want of fastapi is never allow-listed",
    file: "scripts/allowed-skips.txt",
    find: "no Hermes Agent checkout here\n",
    replace: "no Hermes Agent checkout here\nfastapi is not installed\n",
    test: "tests/node/followup-skips.test.ts",
    expect: "the real allow-list refuses a skip for want of fastapi",
  },
  {
    id: "FU6-gate-skips-unchecked",
    claim: "the gate runs the skip check",
    file: "scripts/gate.sh",
    find: 'if node scripts/check_skips.mjs "$SKIP_LOGS/node.log" "$SKIP_LOGS/python.log"; then',
    replace: "if true; then",
    test: "tests/node/followup-skips.test.ts",
    expect: "the gate runs the checker over both test runs",
  },
  {
    id: "FU6-checker-lenient",
    claim: "the checker fails a skip that is not allow-listed",
    file: "scripts/check_skips.mjs",
    find: "  return skips.filter((skip) => !allowed.some((reason) => skip.reason.includes(reason)));",
    replace: "  return skips.filter(() => false);",
    test: "tests/node/followup-skips.test.ts",
    expect: "a skip fails unless its reason is allow-listed",
  },
  {
    id: "HGF-vanished-repo",
    claim: "an authored issue in a repository GitHub no longer finds is skipped, not a failure of every tick",
    file: "src/sync.ts",
    find: "caught instanceof GithubRequestError && caught.status === 404) continue;",
    replace: "caught instanceof GithubRequestError && caught.status === 0) continue;",
    test: "tests/node/followup-authored-issues.test.ts",
    expect: "an issue in a repository GitHub no longer finds is skipped",
  },
  {
    id: "HGF-summary-ignored",
    claim: "a skip the parser cannot read still fails the gate through the runner's own summary",
    file: "scripts/check_skips.mjs",
    find: "    unattributed += Math.max(0, declaredSkips(text) - found.length);",
    replace: "    unattributed += 0;",
    test: "tests/node/followup-skips.test.ts",
    expect: "a skip the parser cannot read still fails",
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

const lines = ["Planted-failure proofs for the fix follow-up.", "Each plant is one defect a rule exists to catch; the unplanted control runs first.", ""];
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
