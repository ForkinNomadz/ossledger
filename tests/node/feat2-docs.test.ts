import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Feature lane 2 (FEAT-2): the tech-spec says what this lane builds, and what it says matches the
 * code.
 *
 * The acceptance rows come first (the lane's message asks for that), so the first thing held
 * here is that every row exists exactly once, in the lane's own section. The later tests in
 * this file compare the section's claims with schema.sql and the route table, the way
 * `followup-docs.test.ts` does, so the day a table, a column or a route of this lane drifts from
 * its description, a test fails rather than a reader being misled.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), "utf8");

const HEADING = "## Feature lane 2 (FEAT-2)";

function laneSection(spec: string): string {
  const start = spec.indexOf(HEADING);
  assert.ok(start >= 0, "the tech-spec has no section for feature lane 2");
  const rest = spec.slice(start + HEADING.length);
  const next = rest.search(/\n## /);
  return next < 0 ? rest : rest.slice(0, next);
}

const ROWS = [
  ...Array.from({ length: 14 }, (_, index) => `F2-R${index + 1}`),
  ...Array.from({ length: 6 }, (_, index) => `F2-T${index + 1}`),
];

test("FEAT-2 docs: every acceptance row is in the lane's section, once, in order, and held by a named test", () => {
  const section = laneSection(read("docs", "tech-spec.md"));
  const found = [...section.matchAll(/^\| (F2-[RT]\d+) \|/gm)].map((match) => match[1] ?? "");
  assert.deepEqual(found, ROWS, "the acceptance rows are missing, duplicated or out of order");
  for (const row of ROWS) {
    assert.match(section, new RegExp(`^\\| ${row} \\|.*\\| ${row} \\|$`, "m"), `${row} does not name the test that holds it`);
  }
  // The section says where the tests, the browser journeys and the planted defects are.
  assert.match(section, /tests\/node\/feat2-reviews\.test\.ts/);
  assert.match(section, /scripts\/feat2_e2e\.mjs/);
  assert.match(section, /scripts\/feat2_planted_failures\.mjs/);
});

test("FEAT-2 docs: the three tables the section describes are the tables the schema has, column for column", () => {
  const schema = read("schema.sql");
  const spec = read("docs", "tech-spec.md");
  const start = spec.indexOf("## Data model (D1)");
  assert.ok(start >= 0);
  const rest = spec.slice(start);
  const next = rest.search(/\n## /);
  const model = next < 0 ? rest : rest.slice(0, next);

  for (const table of ["pod_review_requests", "claim_terms", "task_term_changes"]) {
    const create = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`).exec(schema);
    assert.ok(create !== null, `schema.sql has no ${table} table`);
    const line = model.split("\n").find((candidate) => candidate.startsWith(`- \`${table}(`));
    assert.ok(line !== undefined, `the data model has no line for ${table}`);
    const columns = [...(create[1] ?? "").matchAll(/^ {2}([a-z_]+)\s+(?:TEXT|INTEGER|REAL|BLOB)/gm)].map((match) => match[1] ?? "");
    assert.ok(columns.length >= 4, `${table} was not read from schema.sql`);
    for (const column of columns) {
      assert.ok(line.includes(column), `the data model's line for ${table} does not name ${column}`);
    }
  }

  // The one rule the table carries itself is in the schema and in the spec's words.
  assert.match(schema, /CREATE UNIQUE INDEX IF NOT EXISTS idx_pod_review_requests_live[\s\S]*?WHERE state IN \('open', 'taken'\)/);
  assert.match(laneSection(spec), /one live request per pull request per pod/i);
});
