import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * AUD-16 and AUD-20 (fix round, lane C): the documents.
 *
 *  - The free-tier table keeps GitHub calls and D1 queries in separate places, so one figure
 *    cannot be read as the other (the old row said "5,760 GitHub calls/day" for what is 144 x 40
 *    D1 queries), and the two upgrade triggers D9 points to are written out in the Sync budget.
 *  - No document quotes a fixed conflict count. The number changes by the hour; anything that
 *    needs it says how to read it live.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

function section(text: string, heading: string): string {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `the tech-spec has no "${heading}" section`);
  const rest = text.slice(start + heading.length);
  const next = rest.search(/\n## /);
  return next < 0 ? rest : rest.slice(0, next);
}

test("AUD-16: the Sync budget keeps calls and queries apart and says where 5,760 comes from", () => {
  const spec = readFileSync(join(ROOT, "docs", "tech-spec.md"), "utf8");
  const budget = section(spec, "### Sync budget");

  assert.doesNotMatch(budget, /5,760\s+GitHub calls/i, "5,760 is still called a GitHub-call figure");
  assert.match(budget, /144 ticks × 40 = \*\*5,760\*\*[^|]*quer/i, "5,760 is not shown as 144 ticks x 40 D1 queries");
  assert.match(budget, /144 ticks × 10 = \*\*1,440\*\*/, "the GitHub-call capacity (144 x 10 = 1,440) is not stated");
  assert.match(budget, /\*\*Per invocation/i, "no per-invocation table");
  assert.match(budget, /\*\*Per day\*\*/i, "no per-day table");
});

test("AUD-16: both upgrade triggers D9 names are written in the Sync budget", () => {
  const spec = readFileSync(join(ROOT, "docs", "tech-spec.md"), "utf8");
  const budget = section(spec, "### Sync budget");
  assert.match(budget, /two upgrade triggers/i);
  assert.match(budget, /1\.\s+\*\*[^*]+\*\*[^\n]*24 hours[^\n]*three consecutive days/i, "trigger 1 (the sync cannot keep up) is missing");
  assert.match(budget, /2\.\s+\*\*[^*]+\*\*[^\n]*70,000[^\n]*400 MB/i, "trigger 2 (a free ceiling is near) is missing");

  const decisions = readFileSync(join(ROOT, "docs", "decisions.md"), "utf8");
  assert.match(decisions, /either trigger in tech-spec "Sync budget"/, "D9 no longer points at the Sync budget triggers");
});

function markdownFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "evidence") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) markdownFiles(path, out);
    else if (entry.endsWith(".md")) out.push(path);
  }
  return out;
}

test("AUD-20: no document states a fixed count of conflicting pull requests", () => {
  const offenders: string[] = [];
  const patterns = [
    /\b\d+\s+(?:of\s+\d+\s+)?(?:open\s+)?(?:PRs|pull requests)\s+(?:are\s+|were\s+)?(?:currently\s+)?(?:in\s+)?conflict/i,
    /\b\d+\s+(?:open\s+)?(?:PRs|pull requests)\s+conflict/i,
    /\bconflict(?:ing|s)?\s+(?:count|figure)\s+(?:is|was|of)\s+\d+/i,
  ];
  for (const file of markdownFiles(ROOT)) {
    // The auditor's own report is a dated record of what GitHub said that day; it is not shipped.
    const rel = relative(ROOT, file);
    if (rel.startsWith("contributor-standard")) continue;
    const text = readFileSync(file, "utf8");
    for (const pattern of patterns) {
      const match = pattern.exec(text);
      if (match !== null) offenders.push(`${rel}: "${match[0]}"`);
    }
  }
  assert.deepEqual(offenders, [], "a document quotes a conflict count that goes stale by the hour");

  const spec = readFileSync(join(ROOT, "docs", "tech-spec.md"), "utf8");
  assert.match(spec, /Conflict counts are read live, never quoted/, "the spec does not say how to read the count live");
  assert.match(spec, /mergeable_state = 'dirty'/, "the live query is missing");
});

test("the spec says what the plugin and the fix round changed", () => {
  const spec = readFileSync(join(ROOT, "docs", "tech-spec.md"), "utf8");
  const plugin = section(spec, "## Desktop plugin (M7)");
  assert.match(plugin, /plugins\.entries\.ossledger\.settings/, "the settings location the host really writes is not named");
  assert.match(plugin, /OSSLEDGER_API_TOKEN/, "the credential name is not named");
  assert.match(plugin, /never reaches the renderer/i, "the spec does not say the token stays out of the renderer");
  assert.match(plugin, /fails on its own/i, "the per-section failure rule is not in the spec");
  assert.match(plugin, /reconnect/i, "the revoked-token message is not in the spec");

  const amendments = section(spec, "## Fix-round amendments");
  for (const [needle, what] of [
    [/not_sharing/, "the leaderboard payload has no `not_sharing`"],
    [/offered \| accepted \| lapsed \| completed/, "the rotation_turns states"],
    [/\?member=<login>/, "the activity member filter"],
    [/Credits audit/, "the Credits audit tab"],
    [/per member, per ISO week/, "the credit fold's scope"],
    [/recorded with the reason `merger_unknown`/, "a merge with no recorded actor is recorded with merger_unknown"],
    [/`no_points` and `merger_unknown`/, "merger_unknown in the list of credit reasons"],
    [/never \| ok \| skipped \| failed/, "the issue-sync outcomes"],
    [/upserts/, "the refresh upserts"],
    [/sync_runs\.user_id/, "the sync_runs.user_id note"],
    [/issues_authored/, "the open authored-issue date item"],
  ] as const) {
    assert.match(amendments, needle, `the fix-round amendments do not say: ${what}`);
  }
});
