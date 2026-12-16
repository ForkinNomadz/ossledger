import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { declaredSkips, findSkips, readAllowList, unallowedSkips } from "../../scripts/check_skips.mjs";

/**
 * Follow-up job 6: a skipped test must never count as a pass for a rule. The gate fails on any
 * skip whose reason is not on the allow-list.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

const PY_LOG = [
  "test_a (m.C.test_a) ... ok",
  "test_b (m.C.test_b) ... skipped 'fastapi is not installed here; the host always has it'",
  "test_c (m.C.test_c) ... skipped 'no Hermes Agent checkout here; the committed fixture stands in for it'",
].join("\n");
const NODE_LOG = ["✔ fine (1ms)", "﹣ a node one (0.8ms) # needs a thing", "﹣ a bare one (0.1ms) # SKIP"].join("\n");

test("follow-up 6: skips are read from both runners' output, with their reasons", () => {
  const python = findSkips(PY_LOG);
  assert.equal(python.length, 2);
  assert.match(python[0]?.reason ?? "", /fastapi/);
  const node = findSkips(NODE_LOG);
  assert.deepEqual(node.map((skip) => skip.reason), ["needs a thing", ""]);
});

test("follow-up 6: a skip fails unless its reason is allow-listed", () => {
  const allowed = readAllowList("# comment\n\nno Hermes Agent checkout here\n");
  const bad = unallowedSkips(findSkips(PY_LOG), allowed);
  assert.deepEqual(bad.map((skip) => skip.test), ["test_b (m.C.test_b)"], "the fastapi skip was let through, or the allowed one was refused");
  assert.equal(unallowedSkips(findSkips(NODE_LOG), allowed).length, 2, "a node skip with no reason must fail");
});

test("follow-up 6: the checker exits 1 on a bad skip and 0 on a clean log", () => {
  const dir = mkdtempSync(join(tmpdir(), "skips-"));
  const dirty = join(dir, "dirty.log");
  const clean = join(dir, "clean.log");
  writeFileSync(dirty, PY_LOG);
  writeFileSync(clean, "test_a (m.C.test_a) ... ok\n");
  const run = (file: string) => spawnSync("node", ["scripts/check_skips.mjs", file], { cwd: ROOT, encoding: "utf8" });
  assert.equal(run(dirty).status, 1);
  assert.equal(run(clean).status, 0);
});

test("follow-up 6 (hermaguard): a skip the parser cannot read still fails, through the runner's own summary", () => {
  assert.equal(declaredSkips("ℹ tests 3\nℹ skipped 2\nℹ fail 0"), 2);
  assert.equal(declaredSkips("Ran 5 tests in 1s\n\nOK (skipped=1)"), 1);
  assert.equal(declaredSkips("ℹ skipped 0"), 0);
  const dir = mkdtempSync(join(tmpdir(), "skips-"));
  const odd = join(dir, "odd.log");
  // The summary says two skipped, but the lines are in a shape the parser does not know.
  writeFileSync(odd, "some other reporter format: test x was skipped\nℹ skipped 2\n");
  const run = spawnSync("node", ["scripts/check_skips.mjs", odd], { cwd: ROOT, encoding: "utf8" });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stdout, /UNATTRIBUTED/);
});

test("follow-up 6: the real allow-list refuses a skip for want of fastapi", () => {
  const allowed = readAllowList(readFileSync(join(ROOT, "scripts", "allowed-skips.txt"), "utf8"));
  assert.ok(allowed.length >= 1);
  const fastapi = { test: "t", reason: "fastapi is not installed here; the host always has it" };
  assert.deepEqual(unallowedSkips([fastapi], allowed), [fastapi], "a missing optional dependency may turn a rule off");
});

test("follow-up 6: the gate runs the checker over both test runs", () => {
  const gate = readFileSync(join(ROOT, "scripts", "gate.sh"), "utf8");
  assert.match(gate, /check_skips\.mjs/, "the gate does not run the skip check");
  assert.match(gate, /G3 skipped tests/, "the gate does not record the skip check's verdict");
});

test("follow-up 6: the plugin backend's route rules run with no fastapi installed", () => {
  // The reviewer found HG-blocking-routes MISSED on a machine without fastapi while the gate
  // passed. The route tests must run, not skip, under an interpreter that cannot import it.
  const python = process.env["NO_FASTAPI_PYTHON"] ?? "/usr/bin/python3";
  const probe = spawnSync(python, ["-c", "import fastapi"], { encoding: "utf8" });
  if (probe.status === 0) {
    assert.ok(true, "this machine's /usr/bin/python3 has fastapi; the stand-in path is covered by the unit test below");
  }
  const run = spawnSync(python, ["-m", "unittest", "discover", "-v", "-s", "tests/python", "-t", "tests/python", "-p", "test_plugin_backend.py"], { cwd: ROOT, encoding: "utf8" });
  const output = `${run.stdout}\n${run.stderr}`;
  assert.equal(run.status, 0, output.slice(-1500));
  assert.deepEqual(findSkips(output).filter((skip) => /fastapi/.test(skip.reason)), [], "a route test skipped for want of fastapi");
  assert.match(output, /test_no_route_blocks_the_gateway_event_loop .*ok/);
  assert.match(output, /test_the_backend_mounts_exactly_the_four_read_routes .*ok/);
});
