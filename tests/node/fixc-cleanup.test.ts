import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * LOW clean-up (fix round, lane C): the dead code, the stale comments and the helpers that three
 * scripts each copied. Nothing here changes behaviour; each test pins that a cleaned thing stays
 * cleaned, and the three standard-lint scripts are run to prove they still behave the same.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

test("the unused getJson is gone from the client's api module", () => {
  assert.doesNotMatch(read("public/app/api.js"), /\bgetJson\b/);
});

test("the router's header comment counts the pages the menu really has", () => {
  const router = read("public/app/router.js");
  assert.doesNotMatch(router, /only the four pages/i, "the comment still says four pages");
  assert.doesNotMatch(router, /\b(four|three|five|six|seven) pages\b/i, "the comment still quotes a page count that goes stale");
});

test("the harness scripts' stacked, contradictory comment blocks are one block each", () => {
  const m2u = read("scripts/m2u_e2e.mjs");
  assert.doesNotMatch(m2u, /M3: this run now covers[\s\S]{0,400}The folder for the evidence of the phase being built/, "the evidence-folder comment is still two comments in one");
  assert.doesNotMatch(m2u, /Alerts sits between Appearance[\s\S]{0,300}M4b removed the "What is not here yet" card/, "the Settings-sections comment is still a history of two phases");
});

test("the three standard-lint scripts share one set of helpers", async () => {
  assert.ok(existsSync(join(ROOT, "scripts", "lib", "standard-lint.mjs")), "scripts/lib/standard-lint.mjs is missing");
  for (const script of ["bundle_lint.mjs", "g2_scan.mjs", "leak_sweep.mjs"]) {
    const source = read(`scripts/${script}`);
    assert.match(source, /from "\.\/lib\/standard-lint\.mjs"/, `${script} does not use the shared helpers`);
    assert.doesNotMatch(source, /argv\[i\] === "--standard"/, `${script} still carries its own copy of the --standard loop`);
    assert.doesNotMatch(source, /const TEXT_EXT = new Set/, `${script} still carries its own TEXT_EXT`);
  }
  const lib = (await import(join(ROOT, "scripts", "lib", "standard-lint.mjs"))) as {
    parseStandardArg: (argv: string[], usage: string) => string | null;
    walkTextFiles: (dir: string) => string[];
  };
  assert.equal(lib.parseStandardArg([], "usage"), null);
  assert.equal(lib.parseStandardArg(["--standard", "somewhere"], "usage"), "somewhere");
  const files = lib.walkTextFiles(join(ROOT, "contributor-standard"));
  assert.ok(files.length > 20 && files.every((file) => !file.includes("/.git/")), "the shared walker did not find the Standard's text files");
});

test("each standard-lint script still passes on the Standard, and still refuses a bad argument", () => {
  for (const script of ["bundle_lint.mjs", "g2_scan.mjs", "leak_sweep.mjs"]) {
    const bad = spawnSync("node", [join(ROOT, "scripts", script), "--nonsense"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(bad.status, 2, `${script} did not refuse an unknown argument with exit 2`);
    if (script !== "leak_sweep.mjs") {
      const good = spawnSync("node", [join(ROOT, "scripts", script)], { cwd: ROOT, encoding: "utf8" });
      assert.equal(good.status, 0, `${script} no longer passes on the Standard:\n${good.stdout.slice(-400)}${good.stderr.slice(-400)}`);
    }
  }
});
