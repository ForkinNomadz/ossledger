import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/**
 * The committed configuration must be safe to deploy as it stands.
 *
 * In development the identity seam (src/member.ts) accepts a header naming any GitHub
 * id, because real authentication is M3. That is fine locally and fatal deployed, so
 * the shipped default has to be production and the dev switch has to be something a
 * deploy does not carry: `.dev.vars` (gitignored) or an explicit `--var` on the dev
 * command. This test reads the committed files, not a copy of them.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

/** Just enough TOML for wrangler.toml: the [vars] table, `key = "value"` lines. */
function varsTable(toml: string): Record<string, string> {
  const lines = toml.split("\n");
  const values: Record<string, string> = {};
  let section = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && !trimmed.startsWith("[[")) {
      section = trimmed;
      continue;
    }
    if (section !== "[vars]") continue;
    const match = /^([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*$/.exec(trimmed);
    if (match !== null && match[1] !== undefined && match[2] !== undefined) {
      values[match[1]] = match[2];
    }
  }
  return values;
}

test("the committed wrangler.toml ships production and keeps the spike routes off", () => {
  const toml = readFileSync(join(ROOT, "wrangler.toml"), "utf8");
  const vars = varsTable(toml);

  assert.equal(
    vars["ENVIRONMENT"],
    "production",
    "wrangler.toml must commit ENVIRONMENT = \"production\": in development any caller can name any GitHub id with a header",
  );
  assert.equal(
    vars["ENABLE_SPIKE_ROUTES"],
    "0",
    "wrangler.toml must commit ENABLE_SPIKE_ROUTES = \"0\": the spike route is a CPU probe, not a product surface",
  );
});

test("the dev command, the CPU probe and the e2e run switch development on explicitly", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.match(
    pkg.scripts["dev"] ?? "",
    /--var\s+ENVIRONMENT:development/,
    "npm run dev must pass --var ENVIRONMENT:development, or local work would run in production mode",
  );

  const spike = readFileSync(join(ROOT, "scripts", "cpu_spike.sh"), "utf8");
  assert.match(
    spike,
    /--var\s+ENVIRONMENT:development/,
    "cpu_spike.sh must switch development on itself; it cannot rely on the committed default",
  );

  const e2e = readFileSync(join(ROOT, "scripts", "m2_e2e.mjs"), "utf8");
  assert.match(e2e, /ENVIRONMENT:development/, "the end-to-end run must switch development on itself");
});

test("the dev vars example exists, is development, and carries no credential value", () => {
  const example = readFileSync(join(ROOT, ".dev.vars.example"), "utf8");
  assert.match(example, /^ENVIRONMENT=development$/m, "the example must show how development is switched on");
  assert.match(
    example,
    /^OSSLEDGER_TEST_GITHUB_TOKEN=$/m,
    "the example must leave the token empty: an example file is not the place to look like it holds one",
  );

  // The real file must stay out of git; otherwise the example's safety is theatre.
  const ignore = readFileSync(join(ROOT, ".gitignore"), "utf8").split("\n").map((line) => line.trim());
  assert.ok(ignore.includes(".dev.vars"), ".dev.vars must be gitignored");
  assert.ok(!ignore.includes(".dev.vars.example"), ".dev.vars.example must be committed");
});

test("no route is reachable as the dev user when ENVIRONMENT is production", async () => {
  // The seam itself, not the config: with production as the environment the identity
  // resolver refuses before any handler runs (src/member.ts).
  const { resolveDevMember } = await import("../../src/member.ts");
  const { sqliteDb } = await import("./sqlite-d1.ts");

  const handle = sqliteDb();
  const result = await resolveDevMember(
    new Request("https://ossledger.test/api/v1/metrics", {
      headers: { "x-ossledger-dev-github-id": "1", "x-ossledger-dev-login": "anyone" },
    }),
    {
      DB: handle.db,
      ENVIRONMENT: "production",
      ENABLE_SPIKE_ROUTES: "0",
      GITHUB_API_BASE: "https://api.github.invalid",
      DEV_USER_GITHUB_ID: "1",
      DEV_USER_LOGIN: "anyone",
      OSSLEDGER_TEST_GITHUB_TOKEN: "",
    },
    "2026-12-11T00:00:00.000Z",
  );

  assert.ok("response" in result);
  assert.equal(result.response.status, 401);
  handle.close();
});
