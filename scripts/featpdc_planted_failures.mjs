#!/usr/bin/env node
/**
 * Planted-failure proofs for feature lane PDC (D26, the pod's Discord channel).
 *
 * "A test that has never failed is not evidence." For each rule this round adds that could be
 * broken quietly, this script copies the repository, plants one specific defect, and shows the
 * named node test fail on the check it exists to hold.
 *
 *   node scripts/featpdc_planted_failures.mjs
 *   node scripts/featpdc_planted_failures.mjs --only 429-treated-as-failed
 *   node scripts/featpdc_planted_failures.mjs --keep
 *
 * Nothing here touches the working tree: the copies live in the scratch directory.
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const KEEP = process.argv.includes("--keep");
const ONLY = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-PDC");

const TESTS = [
  "tests/node/featpdc-setup.test.ts",
  "tests/node/featpdc-sealing.test.ts",
  "tests/node/featpdc-content.test.ts",
  "tests/node/featpdc-enqueue.test.ts",
  "tests/node/featpdc-delivery.test.ts",
  "tests/node/featpdc-budget.test.ts",
  "tests/node/featpdc-lifecycle.test.ts",
];

/** Each plant: the defect, the file, and the check that must catch it. */
const PLANTS = [
  {
    id: "webhook-returned-by-a-route",
    claim: "the channel routes never return the webhook (PDC-2)",
    file: "src/pod-channel.ts",
    find: "  const channel = await readStatus(ctx.env, ctx.env.DB, spaceId, found.role);\n  return json(200, { channel }, { \"cache-control\": \"no-store\" });",
    replace:
      "  const channel = await readStatus(ctx.env, ctx.env.DB, spaceId, found.role);\n  return json(200, { channel, webhook_url: typeof body.webhook_url === \"string\" ? body.webhook_url : \"\" }, { \"cache-control\": \"no-store\" });",
    test: "tests/node/featpdc-setup.test.ts",
    expect: "the route returned the webhook",
  },
  {
    id: "webhook-opened-with-another-pods-id",
    claim: "a webhook sealed for one pod does not open for another (PDC-2)",
    file: "src/crypto.ts",
    find: "function podAad(spaceId: string): string {\n  return `pod:${spaceId}`;\n}",
    replace: "function podAad(spaceId: string): string {\n  void spaceId;\n  return \"pod\";\n}",
    test: "tests/node/featpdc-sealing.test.ts",
    expect: "opened for another",
  },
  {
    id: "allowed-mentions-removed",
    claim: "every post disables mention parsing (PDC-4)",
    file: "src/pod-channel.ts",
    find: "      body: JSON.stringify({ content: body, allowed_mentions: { parse: [] } }),",
    replace: "      body: JSON.stringify({ content: body }),",
    test: "tests/node/featpdc-delivery.test.ts",
    expect: "allowed_mentions is not",
  },
  {
    id: "everyone-not-neutralised",
    claim: "a member-written @everyone is neutralised (PDC-4)",
    file: "src/pod-channel.ts",
    find: '  out = out.replace(/@/g, "@\\u200b");',
    replace: "  // planted: @everyone survives",
    test: "tests/node/featpdc-content.test.ts",
    expect: "@everyone survived",
  },
  {
    id: "non-sharing-member-named",
    claim: "a non-sharer's own request is never posted (PDC-3, D22)",
    file: "src/reviews.ts",
    find: "    requireSharing: before === null ? [] : [before.requester_id, ctx.member.id],",
    replace: "    requireSharing: [],",
    test: "tests/node/featpdc-content.test.ts",
    expect: "a non-sharer's own request was posted",
  },
  {
    id: "post-enqueued-with-no-channel",
    claim: "a pod with no channel queues no post (PDC-5)",
    file: "src/pod-channel.ts",
    find: "      `WHERE EXISTS (SELECT 1 FROM pod_channels c WHERE c.space_id = ? AND c.${column} = 1 AND c.broken = 0)` +",
    replace: "      `WHERE EXISTS (SELECT 1 FROM spaces sq WHERE sq.id = ?)` +",
    test: "tests/node/featpdc-enqueue.test.ts",
    expect: "a pod with no channel queued a post",
  },
  {
    id: "duplicate-post-on-retried-night",
    claim: "a retried night queues its rotation post once (PDC-5)",
    file: "src/rotation.ts",
    find: "        dedupKey: `rotation:${pod.id}:${now.slice(0, 10)}`,",
    replace: "        dedupKey: `rotation:${pod.id}:${now.slice(0, 10)}:${Math.floor(Math.random() * 1e9)}`,",
    test: "tests/node/featpdc-enqueue.test.ts",
    expect: "a retried night queued a second rotation post",
  },
  {
    id: "nightly-over-49",
    claim: "the whole nightly run stays at or under its pinned 49 of 50 D1 queries (PDC-5)",
    file: "src/nightly.ts",
    find: "    const rotation = await nightlyRotation(env.DB, now, { instanceUrl: env.INSTANCE_URL ?? \"\" });",
    replace:
      "    await env.DB.prepare(\"SELECT 1 AS one\").first();\n    const rotation = await nightlyRotation(env.DB, now, { instanceUrl: env.INSTANCE_URL ?? \"\" });",
    test: "tests/node/featpdc-budget.test.ts",
    expect: "the pin is 49 of 50",
  },
  {
    id: "429-treated-as-failed",
    claim: "a 429 leaves the post queued and waits for Retry-After (PDC-6)",
    file: "src/pod-channel.ts",
    find: "  if (response.status === 429) {",
    replace: "  if (response.status === 999) {",
    test: "tests/node/featpdc-delivery.test.ts",
    expect: "429 was treated as failed",
  },
  {
    id: "404-not-stopping-the-channel",
    claim: "a 404 from Discord breaks the channel and stops posting (PDC-6)",
    file: "src/pod-channel.ts",
    find: "  if (response.status === 401 || response.status === 404) {",
    replace: "  if (response.status === 401) {",
    test: "tests/node/featpdc-delivery.test.ts",
    expect: "a 404 did not break the channel",
  },
  {
    id: "pod-deletion-leaving-queued-posts",
    claim: "deleting the pod removes its channel and queued posts (PDC-7)",
    file: "src/spaces.ts",
    find: "  const statements = plan.map((entry) => db.prepare(entry.sql).bind(...entry.values));",
    replace:
      "  const statements = plan.filter((entry) => !entry.sql.includes(\"pod_channel_posts\")).map((entry) => db.prepare(entry.sql).bind(...entry.values));",
    test: "tests/node/featpdc-lifecycle.test.ts",
    expect: "pod deletion left queued posts behind",
  },
];

/** Copy the repository, plant one defect, and run the check that should catch it. */
function runPlant(plant, index) {
  const copy = mkdtempSync(join(tmpdir(), `featpdc-plant-${index}-`));
  cpSync(ROOT, copy, {
    recursive: true,
    filter: (source) =>
      !source.endsWith("/.git") && !source.includes("/.git/") && !source.includes("node_modules") && !source.includes("docs/evidence"),
  });
  try {
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
    const path = join(copy, plant.file);
    const source = readFileSync(path, "utf8");
    if (!source.includes(plant.find)) {
      return { ok: false, reason: `the plant's anchor is not in ${plant.file} any more`, output: "" };
    }
    writeFileSync(path, source.replace(plant.find, plant.replace));

    const run = spawnSync("node", ["--test", plant.test], {
      cwd: copy,
      encoding: "utf8",
      timeout: 180_000,
    });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const failed = run.status !== 0;
    const named = output.includes(plant.expect);
    return {
      ok: failed && named,
      reason: failed ? (named ? "caught" : "failed, but not on the named check") : "the check still passed",
      output,
    };
  } finally {
    if (!KEEP) rmSync(copy, { recursive: true, force: true });
  }
}

/** The control: the same checks on the unpainted tree must pass. */
function control() {
  const run = spawnSync("node", ["--test", ...TESTS], { cwd: ROOT, encoding: "utf8", timeout: 240_000 });
  return { ok: run.status === 0, output: `${run.stdout ?? ""}\n${run.stderr ?? ""}` };
}

const lines = [
  "Planted-failure proofs for feature lane PDC (the pod's Discord channel).",
  "Each plant is one defect a rule exists to catch; the unplanted control runs first.",
  "",
];
console.log(lines[0]);
const controlRun = control();
lines.push(`CONTROL  ${controlRun.ok ? "PASS" : "FAIL"}  the lane's seven node files, unplanted`);
console.log(lines.at(-1));
if (!controlRun.ok) {
  console.error(
    controlRun.output
      .split("\n")
      .filter((row) => row.includes("FAIL") || row.includes("not ok") || row.includes("✖"))
      .slice(-12)
      .join("\n"),
  );
  process.exitCode = 1;
  process.exit();
}

let caught = 0;
const chosen = ONLY === "" ? PLANTS : PLANTS.filter((plant) => plant.id === ONLY);
for (const [index, plant] of chosen.entries()) {
  process.stdout.write(`planting ${plant.id} … `);
  const result = runPlant(plant, index);
  if (result.ok) caught += 1;
  const line = `${result.ok ? "CAUGHT" : "MISSED"}  ${plant.id.padEnd(34)} ${plant.claim}`;
  lines.push(line);
  console.log(result.ok ? "caught" : `MISSED (${result.reason})`);
  if (!result.ok) {
    lines.push(`        ${result.reason}`);
    console.log(
      result.output
        .split("\n")
        .filter((row) => row.includes("FAIL") || row.includes("not ok") || row.includes("✖") || row.includes("Error"))
        .slice(-8)
        .join("\n"),
    );
  }
}

lines.push("");
lines.push(`RESULT: ${caught} of ${chosen.length} planted defects caught.`);
lines.push("");
mkdirSync(EVIDENCE, { recursive: true });
writeFileSync(join(EVIDENCE, "planted-failures.txt"), `${lines.join("\n")}\n`);
console.log("");
console.log(lines.at(-3));
if (caught !== chosen.length) process.exitCode = 1;
