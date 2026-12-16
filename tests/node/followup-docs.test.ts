import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Follow-up jobs 4 and 5: the documents say what the code does.
 *
 *  - Job 4 (owner decision): members who do not share stay out of the balances route, and both
 *    the tech-spec and the add-on's notes (the M9 section of the build plan) say so.
 *  - Job 5: every spec change the three fix-round reports list is in docs/tech-spec.md, and the
 *    decisions of this round are in it too (docs/decisions.md is not edited by this round).
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), "utf8");

function section(text: string, heading: string): string {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `no "${heading}" section`);
  const rest = text.slice(start + heading.length);
  const next = rest.search(/\n##? /);
  return next < 0 ? rest : rest.slice(0, next);
}

test("follow-up 4: the tech-spec says a member who does not share is not in the balances route", () => {
  const balances = section(read("docs", "tech-spec.md"), "## Balances route (M9, D25)");
  assert.match(balances, /GET \/api\/v1\/spaces\/:id\/balances/);
  assert.match(balances, /not (?:opted in|sharing)|does not share|who has not (?:opted in|chosen to share)/i, "the section does not say who is left out");
  assert.match(balances, /no\s+balance|not in the answer|absent|left out/i, "the section does not say a non-sharing member has no balance in the answer");
  assert.match(balances, /(?:not|never) (?:as )?a zero/i, "the section does not say an absent member is not a zero balance");
  assert.match(balances, /until they opt in|once they opt in|opts in/i);
});

test("follow-up 4: the add-on's notes (M9 in the build plan) say the same", () => {
  const m9 = section(read("docs", "build-plan.md"), "### M9");
  assert.match(m9, /do(?:es)? not share|not sharing|not opted in/i, "the add-on's notes do not mention members who do not share");
  assert.match(m9, /(?:not|never) (?:as )?a zero/i, "the add-on's notes do not say a missing member is not a zero balance");
});

// ---------------------------------------------------------------------------------------------
// Job 5 and 7: the spec matches the code it describes.
// ---------------------------------------------------------------------------------------------

test("follow-up 5: every table in schema.sql is in the spec's data model", () => {
  const schema = read("schema.sql");
  const model = section(read("docs", "tech-spec.md"), "## Data model (D1)");
  const tables = [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((match) => match[1] ?? "");
  assert.ok(tables.length > 20, "the table list was not read from schema.sql");
  const missing = tables.filter((table) => !model.includes(`\`${table}(`));
  assert.deepEqual(missing, [], `tables in schema.sql the data model does not describe: ${missing.join(", ")}`);
});

test("follow-up 5: every route in src/routes.ts is in the spec's interface section", () => {
  const routes = read("src", "routes.ts");
  const interfaces = section(read("docs", "tech-spec.md"), "## Interfaces");
  const found = [...routes.matchAll(/method:\s*"(\w+)",\s*\n\s*path:\s*"([^"]+)"/g)].map((match) => ({
    method: match[1] ?? "",
    path: (match[2] ?? "").replace("/api/v1", ""),
  }));
  assert.ok(found.length > 40, "the route table was not read from src/routes.ts");
  const missing = found.filter((route) => !interfaces.includes(route.path)).map((route) => `${route.method} ${route.path}`);
  assert.deepEqual(missing, [], `routes the spec's interface section does not list: ${missing.join(", ")}`);
});

test("follow-up 5: the authored-issue discovery is in the spec: the search, the cadence, the date and the cost", () => {
  const spec = read("docs", "tech-spec.md");
  const sync = section(spec, "## Sync");
  assert.match(sync, /author:<login> type:issue is:public/, "the authored-issue search is not described");
  assert.match(sync, /one search per member per (?:sync )?pass/i, "the once-per-pass cadence is not stated");
  assert.match(sync, /one GitHub call[^.]*per pass|adds one GitHub call/i, "the call it adds is not stated");
  const model = section(spec, "## Data model (D1)");
  assert.match(model, /issues_authored\([^)]*created_at/, "issues_authored has no created_at in the data model");
  assert.match(section(spec, "### Metric definitions"), /authored issue[^.]*created/i, "contribution does not say an authored issue is windowed by its created date");
});

test("follow-up 5: a repository dropped for turning private can be added back, and the check runs again", () => {
  const spec = read("docs", "tech-spec.md");
  assert.match(spec, /added back by the pod's owner/i, "the re-add rule is not in the spec");
  assert.match(spec, /runs the public check again/i, "the spec does not say the public check runs again");
});

test("follow-up 5: the whole nightly run's budget is a stated rule with its test, and no stale open items remain", () => {
  const spec = read("docs", "tech-spec.md");
  const budget = section(spec, "### Sync budget");
  assert.match(budget, /whole nightly run[^.]*50/i, "the whole nightly run's 50-query rule is not stated");
  assert.match(budget, /followup-nightly-budget\.test\.ts/, "the test that holds the rule is not named");
  const amendments = section(spec, "## Fix-round amendments");
  assert.doesNotMatch(amendments, /no writer yet/, "the amendments still say authored issues have no writer");
  assert.doesNotMatch(amendments, /not settled by the fix round/, "the amendments still list open items the follow-up settled");
});

test("follow-up 5: every column in schema.sql is named in its table's data-model line", () => {
  const schema = read("schema.sql");
  const model = section(read("docs", "tech-spec.md"), "## Data model (D1)");
  const problems: string[] = [];
  for (const match of schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g)) {
    const table = match[1] ?? "";
    const line = model.split("\n").find((candidate) => candidate.startsWith(`- \`${table}(`));
    if (line === undefined) continue;
    for (const raw of (match[2] ?? "").split("\n")) {
      const column = /^ {2}([a-z_]+)\s+(?:TEXT|INTEGER|REAL|BLOB)/.exec(raw.replace(/--.*/, ""));
      if (column !== null && !line.includes(column[1] ?? "")) problems.push(`${table}.${column[1]}`);
    }
  }
  assert.deepEqual(problems, [], `columns the data model does not name: ${problems.join(", ")}`);
});
