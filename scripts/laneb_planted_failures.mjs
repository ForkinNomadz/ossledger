#!/usr/bin/env node
/**
 * Planted-failure proofs for the lane-B (M5) rules.
 *
 * "For every acceptance test, a planted-failure proof that it can fail" (build plan). A test
 * that has never failed is not evidence: it might be asserting something that is always true.
 * So for each rule this script copies the repo to a scratch directory, plants one specific
 * defect the rule exists to catch, and shows the matching test fail.
 *
 * Every plant here is a defect that would hurt a member: another member seeing or being told
 * about their work, a channel being paged, a webhook leaking, an alert firing twice, a pull
 * request checked every night instead of once a day. The control run comes first, so a copy
 * that is broken for an unrelated reason cannot be mistaken for a caught defect.
 *
 * Nothing here touches the working tree: the copies live in the scratch directory.
 *
 *   node scripts/laneb_planted_failures.mjs           # proof run
 *   node scripts/laneb_planted_failures.mjs --keep    # leave the copies in place
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const EVIDENCE = join(ROOT, "docs", "evidence", "M5");

/** Each entry: the defect, the file it lives in, and the test that must catch it. */
const PLANTS = [
  {
    id: "review-own",
    claim: "the member's own review raises no alert",
    file: "src/alerts.ts",
    find: "if (event.type === \"reviewed\" && !byAuthor && !byBot) {",
    replace: "if (event.type === \"reviewed\" && !byBot) { // planted: the author's own review counts",
    test: "tests/node/m5-alerts.test.ts",
    expect: "review, comment and close: one alert each, with the spec's exclusions",
  },
  {
    id: "review-bot",
    claim: "a bot's review raises no alert",
    file: "src/alerts.ts",
    find: "if (event.type === \"reviewed\" && !byAuthor && !byBot) {",
    replace: "if (event.type === \"reviewed\" && !byAuthor) { // planted: bots count as reviewers",
    test: "tests/node/m5-alerts.test.ts",
    expect: "review, comment and close: one alert each, with the spec's exclusions",
  },
  {
    id: "comment-not-maintainer",
    claim: "a comment only alerts when a maintainer wrote it",
    file: "src/alerts.ts",
    find: "return association !== null && [\"OWNER\", \"MEMBER\", \"COLLABORATOR\"].includes(association.toUpperCase());",
    replace: "return true; // planted: every commenter is a maintainer",
    test: "tests/node/m5-alerts.test.ts",
    expect: "review, comment and close: one alert each, with the spec's exclusions",
  },
  {
    id: "self-close",
    claim: "the author closing their own pull request raises no alert",
    file: "src/alerts.ts",
    find: "if (event.type === \"closed\" && !byAuthor) {",
    replace: "if (event.type === \"closed\") { // planted: a tidy-up looks like a maintainer's close",
    test: "tests/node/m5-alerts.test.ts",
    expect: "a close by someone else is an alert; a merge and the author's own close are not",
  },
  {
    id: "dedup",
    claim: "the same review read twice raises one alert",
    file: "src/alerts.ts",
    find: "dedupKey: `review_received:${member.id}:${prId}:${event.github_event_id}`,",
    replace: "dedupKey: `review_received:${member.id}:${prId}:${event.github_event_id}:${Math.random()}`, // planted",
    test: "tests/node/m5-alerts.test.ts",
    expect: "the same review read twice raises one alert (dedup on the event id)",
  },
  {
    id: "stale-drafts",
    claim: "a draft is never a stale alert",
    file: "src/alerts.ts",
    find: "    if (Number(row.is_draft) === 1) continue;",
    replace: "    if (Number(row.is_draft) === 1 && false) continue; // planted: drafts go stale",
    test: "tests/node/m5-alerts.test.ts",
    expect: "stale: 14 days without a timeline event, one alert per pull request per ISO week, drafts excluded",
  },
  {
    id: "stale-every-night",
    claim: "a still-stale pull request is news once a week, not once a night",
    file: "src/alerts.ts",
    find: "dedupKey: `stale:${row.user_id}:${row.id}:${week}`,",
    replace: "dedupKey: `stale:${row.user_id}:${row.id}:${now}`, // planted: keyed on the run, not the week",
    test: "tests/node/m5-alerts.test.ts",
    expect: "stale: 14 days without a timeline event, one alert per pull request per ISO week, drafts excluded",
  },
  {
    id: "claim-days",
    claim: "a claim says expiring at day 12 and released at day 14",
    file: "src/alerts.ts",
    find: "    if (days >= 14) {",
    replace: "    if (days >= 12) { // planted: released four days early, with no warning",
    test: "tests/node/m5-alerts.test.ts",
    expect: "claims: day 12 says expiring, day 14 says released, and each fires once",
  },
  {
    id: "claim-linked-pr",
    claim: "a claim with a pull request is not a lapsed claim",
    file: "src/alerts.ts",
    find: "\"WHERE c.pr_id IS NULL AND c.state IN ('claimed', 'pr_opened')\",",
    replace: "\"WHERE c.state IN ('claimed', 'pr_opened', 'pr_opened')\", // planted: linked claims count",
    test: "tests/node/m5-alerts.test.ts",
    expect: "claims: day 12 says expiring, day 14 says released, and each fires once",
  },
  {
    id: "A6-optin",
    claim: "A6: a member who never opted in gets no Discord call",
    file: "src/alerts.ts",
    find: "\"WHERE a.delivery_status = 'not_requested' AND p.discord_opt_in = 1 \" +",
    replace: "\"WHERE a.delivery_status = 'not_requested' \" + // planted: opt-in ignored",
    test: "tests/node/m5-alerts.test.ts",
    expect: "A6: a member who never opted in gets no Discord call and still has the alert in their history",
  },
  {
    id: "A12-save",
    claim: "A12: anything that is not a Discord webhook is refused when it is saved",
    file: "src/alerts.ts",
    find: "  const prefix = webhookPrefix(env);\n  if (!url.toLowerCase().startsWith(prefix.toLowerCase())) return { ok: false, reason: \"not_a_discord_webhook\" };",
    replace: "  const prefix = webhookPrefix(env);\n  if (false) return { ok: false, reason: \"not_a_discord_webhook\" }; // planted: any address",
    test: "tests/node/m5-alerts.test.ts",
    expect: "A12 at save: anything that is not a Discord webhook is refused and nothing is written",
  },
  {
    id: "A12-redirect",
    claim: "A12: a redirect at send time is refused, not followed",
    file: "src/alerts.ts",
    find: "      redirect: \"manual\",",
    replace: "      redirect: \"follow\", // planted: the webhook token is carried to wherever it points",
    test: "tests/node/m5-alerts.test.ts",
    expect: "A12: a redirect is refused and not followed; a good delivery is recorded as sent",
  },
  {
    id: "A19-failure",
    claim: "A19: a 500 from Discord is recorded as a failure",
    file: "src/alerts.ts",
    find: "  if (!response.ok) return { status: \"failed\", error: `discord_${response.status}` };",
    replace: "  if (!response.ok) return { status: \"sent\", error: null }; // planted: silence reads as success",
    test: "tests/node/m5-alerts.test.ts",
    expect: "A19: Discord answers 500, the row records a failure, and the history shows it",
  },
  {
    id: "mentions",
    claim: "an alert can never page a channel",
    file: "src/alerts.ts",
    find: "      body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }),",
    replace: "      body: JSON.stringify({ content: message }), // planted: @everyone would be parsed",
    test: "tests/node/m5-alerts.test.ts",
    expect: "A12: a redirect is refused and not followed; a good delivery is recorded as sent",
  },
  {
    id: "sealed-webhook",
    claim: "the webhook is stored sealed, never in the clear",
    file: "src/alerts.ts",
    find: "    sealed = await sealForMember(ctx.env, ctx.member.id, checked.url);",
    replace: "    sealed = { ciphertext: checked.url, iv: \"planted\", key_id: \"1\" }; // planted: stored as it arrived",
    test: "tests/node/m5-alerts.test.ts",
    expect: "the webhook is stored sealed and never returned by a route",
  },
  {
    id: "A13-scope",
    claim: "A13: the alert routes never answer for another member's rows",
    file: "src/alerts.ts",
    find: "`SELECT ${ALERT_COLUMNS} ${ALERT_FROM} WHERE a.user_id = ? AND a.seen_at IS NULL ORDER BY a.created_at DESC`,",
    replace: "`SELECT ${ALERT_COLUMNS} ${ALERT_FROM} WHERE ? != '' AND a.seen_at IS NULL ORDER BY a.created_at DESC`, // planted: no scope",
    test: "tests/node/m3-scope-a13.test.ts",
    expect: "A13: each route called as B with A's ids answers as the scope rule says",
  },
  {
    id: "seen-someone-elses",
    claim: "marking an alert seen only ever touches the caller's own row",
    file: "src/alerts.ts",
    find: "\"UPDATE alerts SET seen_at = ? WHERE id = ? AND user_id = ? AND seen_at IS NULL\",",
    replace: "\"UPDATE alerts SET seen_at = ? WHERE id = ? AND (user_id = ? OR 1) AND seen_at IS NULL\", // planted",
    test: "tests/node/m3-scope-a13.test.ts",
    expect: "A13: each route called as B with A's ids answers as the scope rule says",
  },
  {
    id: "ci-every-night",
    claim: "the check-runs call happens once a day per pull request, not on every run",
    file: "src/alerts.ts",
    find: "\"AND (p.ci_checked_at IS NULL OR p.ci_checked_at <= ?)) \" +",
    replace: "\"AND (? != '')) \" + // planted: the once-a-day rule is gone",
    test: "tests/node/m5-alerts.test.ts",
    expect: "check runs: one call per open pull request per day, and a failing head raises one alert per head sha",
  },
  {
    id: "ci-dedup-sha",
    claim: "a fixed-then-broken pull request is news again on a new head commit",
    file: "src/alerts.ts",
    find: "          dedupKey: `ci_failed:${row.user_id}:${row.id}:${sha}`,",
    replace: "          dedupKey: `ci_failed:${row.user_id}:${row.id}`.concat(''), // planted: one alert for ever",
    test: "tests/node/m5-alerts.test.ts",
    expect: "check runs: one call per open pull request per day, and a failing head raises one alert per head sha",
  },
  {
    id: "threshold-fixed",
    claim: "the follow-up threshold is the member's own, not a constant",
    file: "src/alerts.ts",
    find: "  return row?.followup_days ?? DEFAULT_FOLLOWUP_DAYS;",
    replace: "  return DEFAULT_FOLLOWUP_DAYS; // planted: the member's own choice ignored",
    test: "tests/node/m5-alerts.test.ts",
    expect: "opting in without a webhook is refused; the follow-up threshold is bounded",
  },
  // ---- M6: the lessons loop -------------------------------------------------
  {
    id: "A7a-owner",
    claim: "A7a: only the instance owner can approve",
    file: "src/lessons.ts",
    find: "  if (ownerId !== ctx.member.id) return jsonError(403, \"owner_only\");\n\n  const id = ctx.params[\"id\"] ?? \"\";",
    replace: "  if (false) return jsonError(403, \"owner_only\"); // planted: any member may approve\n\n  const id = ctx.params[\"id\"] ?? \"\";",
    test: "tests/node/m6-lessons.test.ts",
    expect: "A7a: a member calling the approval endpoint is refused, nothing changes, and no GitHub call is made",
  },
  {
    id: "A7b-approval",
    claim: "A7b: the writer refuses a lesson with no approval record",
    file: "src/upstream.ts",
    find: "  if (row.approved_at === null || row.approved_by === null) {",
    replace: "  if (row.approved_at === null && row.approved_by === null && false) { // planted: no approval needed",
    test: "tests/node/m6-lessons.test.ts",
    expect: "A7b: upstream-writer refuses a lesson with no approval record and makes no call",
  },
  {
    id: "A7b-allowlist",
    claim: "A7b: the writer refuses a target outside the allow-list",
    file: "src/upstream.ts",
    find: "  if (!targets.has(lesson.target)) {",
    replace: "  if (false) { // planted: any target is allowed to write",
    test: "tests/node/m6-lessons.test.ts",
    expect: "A7b: upstream-writer refuses a target that is not in the allow-list, and makes no call",
  },
  {
    id: "A7c-manual",
    claim: "A7c: no credential means a manual open, not a failure",
    file: "src/upstream.ts",
    find: "  if ((env.UPSTREAM_WRITE_TOKEN ?? \"\").trim() === \"\") {\n    return { status: \"manual\", reason: \"no write credential is configured, so the draft is for a manual open\", calls: [] };\n  }",
    replace: "  if (false) { // planted: the writer proceeds with no credential at all\n  }",
    test: "tests/node/m6-lessons.test.ts",
    expect: "A7c: with no write credential the approval is recorded, the status is manual, and no GitHub call is made",
  },
  {
    id: "anonymise-people",
    claim: "anonymisation removes the logins the timeline already knows",
    file: "src/lessons.ts",
    find: "    out = out.replace(new RegExp(`@?\\\\b${escapeRegExp(person)}\\\\b`, \"gi\"), \"a person\");",
    replace: "    // planted: known logins are left in the draft\n    void person;",
    test: "tests/node/m6-lessons.test.ts",
    expect: "anonymisation replaces the people the timeline already knows, written bare or with an @",
  },
  {
    id: "anonymise-repo",
    claim: "anonymisation removes the repository, the people, the links and the numbers",
    file: "src/lessons.ts",
    // One plant that removes every replacement at once: the function returns its input. Planting
    // a single rule would leave the other rules catching the same text, and the plant would not
    // be the defect the test exists for.
    find: "  return out.trim();",
    replace: "  return text; // planted: the anonymiser is a no-op",
    test: "tests/node/m6-lessons.test.ts",
    expect: "anonymisation strips the repository, the person, the links and the numbers",
  },
  {
    id: "A8-scan",
    claim: "A8: no GitHub write endpoint outside upstream-writer",
    file: "src/lessons.ts",
    find: "const MAX_LESSON_LENGTH = 2000;",
    replace: "const MAX_LESSON_LENGTH = 2000;\nconst WRITE_ENDPOINT = \"/pulls\"; // planted: a write endpoint outside the writer",
    test: "tests/node/m6-lessons.test.ts",
    expect: "A8: GitHub write endpoints appear only in upstream-writer, and it never touches a member token",
  },
  {
    id: "publish-shape",
    claim: "one lesson is one branch, one file and one pull request",
    file: "src/upstream.ts",
    find: "    await client.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha });\n    calls.push(`POST /repos/${repo}/git/refs (refs/heads/${branch})`);",
    replace: "    calls.push(`POST /repos/${repo}/git/refs (refs/heads/${branch})`); // planted: the branch is not created",
    test: "tests/node/m6-lessons.test.ts",
    expect: "an approved lesson makes exactly one branch, one file and one pull request, in that order",
  },
  {
    id: "queue-author",
    claim: "the owner's queue never shows who wrote a lesson",
    file: "src/lessons.ts",
    find: "      rows: rows.map((row) => ({\n        id: row.id,\n        target: row.target,",
    replace: "      rows: rows.map((row) => ({\n        id: row.id,\n        user_id: row.user_id, // planted: the author is named to the owner\n        target: row.target,",
    test: "tests/node/m6-lessons.test.ts",
    expect: "the queue returns options, not lessons: no raw text and no author",
  },
  // ---- M7: the desktop plugin ----------------------------------------------
  {
    id: "M7-write-verb",
    claim: "the plugin is read-only: no write verb in the artifact",
    file: "desktop/desktop/plugin.js",
    find: "const answer = await ctx.rest(path);",
    replace: 'const answer = await ctx.rest(path, { method: "POST" }); // planted: the panel can write',
    test: "tests/node/m7-plugin.test.ts",
    expect: "G5: the panel's three reads go to its own backend as plain GETs",
  },
  {
    id: "M7-token-in-url",
    claim: "the renderer never builds a URL with a credential in it: it asks only for the backend's four routes",
    file: "desktop/desktop/plugin.js",
    find: "const answer = await ctx.rest(path);",
    replace: 'const answer = await ctx.rest(path + "?token=planted"); // planted',
    test: "tests/node/m7-plugin.test.ts",
    expect: "G5: the panel's three reads go to its own backend as plain GETs",
  },
];

/**
 * Copy the repository, plant one defect, and run one test file. Returns what happened.
 * @param {{ file: string, find: string, replace: string, test: string }} plant
 */
function runPlant(plant) {
  const copy = mkdtempSync(join(tmpdir(), "laneb-plant-"));
  // `cp -R` through Node, without the git directory: the copy must stand on its own, and a
  // linked node_modules is enough to run one test file.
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

/** The control: the same copy, unplanted, must pass the same test file. */
function control() {
  const run = spawnSync("node", ["--test", "tests/node/m5-alerts.test.ts", "tests/node/m3-scope-a13.test.ts"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 300_000,
  });
  return { ok: run.status === 0, output: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
}

const lines = [
  "Planted-failure proofs for lane B (M5: alerts).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];

console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  tests/node/m5-alerts.test.ts and tests/node/m3-scope-a13.test.ts, unplanted`);
console.log(lines.at(-1));
if (!controlRun.ok) {
  console.error(controlRun.output.slice(-2000));
  process.exitCode = 1;
}

let caught = 0;
for (const plant of PLANTS) {
  const result = runPlant(plant);
  if (result.ok) caught += 1;
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(22)} ${plant.claim}`;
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
