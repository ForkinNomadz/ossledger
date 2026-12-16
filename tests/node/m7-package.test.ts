import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, isAbsolute, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * Fix round, lane C (A2): the plugin package passes Hermes Desktop's own admission rules.
 *
 * The validator is `hermes_cli/plugin_validate.py` in the Hermes Agent checkout
 * (`hermes plugins validate <dir>`). Its static rules are reproduced here so the suite checks
 * them on any machine; when the `hermes` command is on the PATH the real validator runs too,
 * against a throwaway home, and must agree.
 *
 * The package root is `desktop/`: `plugin.yaml` beside `desktop/plugin.js` (the renderer half)
 * and `dashboard/` (the backend half), which is the layout the validator and the host's
 * installer both look for.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const PACKAGE = join(ROOT, "desktop");

// hermes_cli/plugins_manifest.py::_CONFIG_SCHEMA_TYPES
const CONFIG_TYPES = new Set([
  "str", "string", "int", "integer", "float", "number", "bool", "boolean", "list", "array", "dict", "object", "secret",
]);
// hermes_cli/plugin_validate.py::_LOADABLE_ENTRYPOINTS
const LOADABLE = ["__init__.py", "desktop/plugin.js", "plugin.json"];

function manifest(): Record<string, unknown> {
  return parse(readFileSync(join(PACKAGE, "plugin.yaml"), "utf8")) as Record<string, unknown>;
}

test("plugin.yaml has the fields the validator requires", () => {
  const m = manifest();
  for (const field of ["name", "version", "description"]) assert.ok(m[field], `plugin.yaml is missing ${field}`);
});

test("config_schema is a mapping of key to spec, with types and required flags the host accepts", () => {
  const raw = manifest()["config_schema"];
  assert.ok(raw !== null && typeof raw === "object" && !Array.isArray(raw), "config_schema must be a mapping of key -> spec");
  for (const [key, spec] of Object.entries(raw as Record<string, unknown>)) {
    assert.ok(spec !== null && typeof spec === "object" && !Array.isArray(spec), `config_schema.${key} must be a mapping`);
    const { type, required } = spec as { type?: unknown; required?: unknown };
    if (type !== undefined) assert.ok(CONFIG_TYPES.has(String(type).toLowerCase()), `config_schema.${key}: unknown type ${String(type)}`);
    if (required !== undefined) assert.equal(typeof required, "boolean", `config_schema.${key}: required must be a boolean`);
  }
});

test("something the host can load sits beside plugin.yaml", () => {
  const present = LOADABLE.filter((rel) => existsSync(join(PACKAGE, rel)));
  assert.ok(present.length > 0, `nothing to load: none of ${LOADABLE.join(", ")} beside plugin.yaml`);
  assert.ok(existsSync(join(PACKAGE, "desktop", "plugin.js")), "the renderer half must be desktop/plugin.js inside the package");
});

test("the backend half is declared the way the host mounts it", () => {
  const path = join(PACKAGE, "dashboard", "manifest.json");
  assert.ok(existsSync(path), "dashboard/manifest.json is missing from the package");
  const dashboard = JSON.parse(readFileSync(path, "utf8")) as { name?: string; api?: string };
  assert.equal(dashboard.name, manifest()["name"], "the dashboard manifest name must equal plugin.yaml's name");
  if (dashboard.api !== undefined) {
    const api = String(dashboard.api);
    assert.ok(api !== "" && !isAbsolute(api) && !normalize(api).startsWith(".."), "the api path must be relative and stay inside dashboard/");
    assert.ok(existsSync(join(PACKAGE, "dashboard", api)), `dashboard/${api} does not exist`);
  }
});

test("hermes plugins validate agrees (runs only where the hermes command is installed)", (t) => {
  const probe = spawnSync("hermes", ["--version"], { encoding: "utf8", timeout: 60_000 });
  if (probe.error !== undefined || probe.status !== 0) {
    t.skip("the hermes command is not installed here; the rules above stand in for it");
    return;
  }
  const home = mkdtempSync(join(tmpdir(), "ossledger-validate-"));
  try {
    const run = spawnSync("hermes", ["plugins", "validate", PACKAGE, "--json"], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, HERMES_HOME: home },
    });
    const report = JSON.parse(run.stdout) as { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] };
    const failed = report.checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`);
    assert.deepEqual(failed, [], "the host's own validator refused the package");
    assert.equal(report.ok, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
