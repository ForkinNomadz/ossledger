#!/usr/bin/env node
/**
 * Syntax-and-permission check for .github/workflows/ci.yml.
 *
 * Build plan M0: the workflow file is written and syntax-checked only - it does
 * NOT run in M0 because nothing is pushed. This script is the check. It parses
 * the YAML and refuses anything that would grant the workflow write access, so
 * the read-only promise is enforced by a script rather than by remembering.
 *
 * Exit: 0 valid and read-only, 1 otherwise.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW = join(ROOT, ".github", "workflows", "ci.yml");

const problems = [];

let workflow;
try {
  workflow = parse(readFileSync(WORKFLOW, "utf8"));
} catch (error) {
  console.error(`ci workflow: FAIL - not valid YAML: ${error.message}`);
  process.exit(1);
}

// `on` is parsed as boolean true by YAML 1.1 rules in some parsers; yaml@2 keeps
// it as the string key "on" only when quoted. Accept either spelling.
const triggers = workflow.on ?? workflow[true];
if (!triggers) problems.push("no trigger block (expected push / pull_request)");

if (workflow.jobs === undefined || Object.keys(workflow.jobs).length === 0) {
  problems.push("no jobs defined");
}

const permissions = workflow.permissions;
if (!permissions || typeof permissions !== "object") {
  problems.push("top-level `permissions` block is missing (must be `contents: read`)");
} else {
  if (permissions.contents !== "read") {
    problems.push(`permissions.contents must be "read", got ${JSON.stringify(permissions.contents)}`);
  }
  for (const [scope, level] of Object.entries(permissions)) {
    if (scope !== "contents" && level !== "none") {
      problems.push(`permissions grants \`${scope}: ${level}\`; only contents: read is allowed`);
    }
  }
}

if (triggers && typeof triggers === "object" && "pull_request_target" in triggers) {
  problems.push("pull_request_target is not allowed (it runs with a write token on fork code)");
}

const jobs = workflow.jobs ?? {};
for (const [name, job] of Object.entries(jobs)) {
  if (job && typeof job === "object" && job.permissions) {
    problems.push(`job \`${name}\` overrides permissions; keep the read-only block at the top level only`);
  }
  for (const step of (job?.steps ?? [])) {
    if (typeof step.uses === "string" && step.uses.startsWith("actions/checkout")) {
      const withBlock = step.with ?? {};
      if (withBlock["persist-credentials"] !== false) {
        problems.push(
          `job \`${name}\` checks out with persist-credentials not set to false (leaves a token in .git/config)`,
        );
      }
    }
  }
}

if (problems.length > 0) {
  console.error(`ci workflow: FAIL - ${problems.length} problem(s) in .github/workflows/ci.yml`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log("ci workflow: clean - valid YAML, read-only permissions, no pull_request_target");
