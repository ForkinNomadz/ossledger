#!/usr/bin/env node
/**
 * M2 live sync: the real Worker, real local D1, real GitHub, for one public account.
 *
 * The token is read from OSSLEDGER_TEST_GITHUB_TOKEN in the environment and handed to
 * wrangler through a temporary `.dev.vars` that is gitignored and removed on exit. It is
 * never printed, never written anywhere else, and never put in the evidence this script
 * prints. The evidence is counts and shapes only: no titles, no bodies, no other
 * people's logins.
 *
 *   OSSLEDGER_TEST_GITHUB_TOKEN=... node scripts/m2_live_sync.mjs \
 *     --login Sahil-SS9 --id 218421507 --call-cap 130 --port 8793
 *
 * Call accounting (gap A15): every POST /api/v1/sync reports the GitHub calls it made, and the
 * script stops while the calls already spent PLUS the most one tick can spend still fit inside
 * --call-cap. A tick's cost is only known after it runs, so a "< cap" check before the tick could
 * overshoot by a whole tick; and the replay phase used to be allowed 15 calls on top, making the
 * stated cap 130 reachable at 155. Both phases are now planned against the ONE stated cap. D1
 * inspection goes through wrangler's local database and costs no GitHub calls.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBudgetedTicks } from "./live_sync_budget.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const TOKEN = (process.env.OSSLEDGER_TEST_GITHUB_TOKEN ?? "").trim();
const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
};

const LOGIN = arg("--login", "Sahil-SS9");
const ACCOUNT_ID = arg("--id", "");
const CALL_CAP = Number(arg("--call-cap", "130"));
/**
 * The most one POST /api/v1/sync can spend. It is the route's own per-invocation budget
 * (`SYNC_CALL_BUDGET` in src/api.ts, enforced there), not an estimate: the planner needs to know
 * the worst case before a tick runs. Override only if that constant changes.
 */
const PER_TICK_MAX = Number(arg("--per-tick-max", "10"));
const PORT = Number(arg("--port", "8793"));
/** When set, the local D1 is left in place so a follow-up can read the same rows. */
const KEEP_DB = arg("--keep-db", "");

if (TOKEN === "") {
  console.error("OSSLEDGER_TEST_GITHUB_TOKEN is not set; refusing to run");
  process.exit(2);
}
if (ACCOUNT_ID === "") {
  console.error("--id is required (the account's numeric GitHub id)");
  process.exit(2);
}
if (!Number.isFinite(CALL_CAP) || CALL_CAP < PER_TICK_MAX) {
  console.error(`--call-cap must be at least one tick's maximum (${PER_TICK_MAX} calls); got ${CALL_CAP}`);
  process.exit(2);
}

const persistDir = KEEP_DB === "" ? mkdtempSync(join(tmpdir(), "ossledger-live-db-")) : KEEP_DB;
const devVarsPath = join(ROOT, ".dev.vars");
if (existsSync(devVarsPath)) {
  console.error(".dev.vars already exists; refusing to overwrite it");
  process.exit(2);
}

// Gitignored by .gitignore, and removed in `cleanup` whatever happens.
writeFileSync(
  devVarsPath,
  [
    "ENVIRONMENT=development",
    `DEV_USER_GITHUB_ID=${ACCOUNT_ID}`,
    `DEV_USER_LOGIN=${LOGIN}`,
    "GITHUB_API_BASE=https://api.github.com",
    `OSSLEDGER_TEST_GITHUB_TOKEN=${TOKEN}`,
    "",
  ].join("\n"),
  { mode: 0o600 },
);

const base = `http://127.0.0.1:${PORT}`;
let wrangler = null;
let log = "";

function cleanup() {
  if (wrangler !== null) wrangler.kill("SIGTERM");
  if (existsSync(devVarsPath)) rmSync(devVarsPath);
  if (KEEP_DB === "") rmSync(persistDir, { recursive: true, force: true });
}

async function waitReady(timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return true;
    } catch {
      // not yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function syncTick() {
  const response = await fetch(`${base}/api/v1/sync`, { method: "POST" });
  const body = await response.json();
  if (response.status !== 200) throw new Error(`sync refused ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

/** Counts only - never a title, a body or a login. */
function d1(sql) {
  const result = spawnSync(
    "npx",
    ["wrangler", "d1", "execute", "ossledger", "--local", "--persist-to", persistDir, "--json", "--command", sql],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.status !== 0) throw new Error(`d1 query failed: ${result.stderr || result.stdout}`);
  const text = result.stdout.trim();
  const start = text.indexOf("[");
  const parsed = JSON.parse(text.slice(start));
  return parsed[0]?.results ?? [];
}

const SHAPES = `
  SELECT
    (SELECT COUNT(*) FROM pull_requests) AS prs,
    (SELECT COUNT(*) FROM pull_requests WHERE confirmed = 1) AS confirmed,
    (SELECT COUNT(*) FROM pull_requests WHERE state = 'open') AS open,
    (SELECT COUNT(*) FROM pull_requests WHERE state = 'closed') AS closed,
    (SELECT COUNT(*) FROM pull_requests WHERE state = 'merged') AS merged,
    (SELECT COUNT(*) FROM pr_events) AS events,
    (SELECT COUNT(DISTINCT pr_id) FROM pr_events) AS prs_with_events,
    (SELECT COUNT(*) FROM review_rounds) AS rounds,
    (SELECT COUNT(DISTINCT pr_id) FROM review_rounds) AS prs_with_rounds,
    (SELECT COUNT(*) FROM repos) AS repos,
    (SELECT COUNT(*) FROM sync_runs) AS runs;
`;

async function main() {
  const schema = spawnSync(
    "npx",
    ["wrangler", "d1", "execute", "ossledger", "--local", "--persist-to", persistDir, "--file", "schema.sql"],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (schema.status !== 0) throw new Error(`schema apply failed: ${schema.stderr}`);

  wrangler = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--persist-to", persistDir], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  wrangler.stdout.on("data", (chunk) => {
    log += chunk.toString();
  });
  wrangler.stderr.on("data", (chunk) => {
    log += chunk.toString();
  });

  if (!(await waitReady())) {
    console.error(log.slice(-2000));
    throw new Error("wrangler dev never answered /health");
  }

  let tickNumber = 0;
  const firstPass = await runBudgetedTicks({
    cap: CALL_CAP,
    perTickMax: PER_TICK_MAX,
    maxTicks: 40,
    tick: async () => {
      tickNumber += 1;
      const tick = await syncTick();
      return {
        n: tickNumber,
        status: tick.status,
        calls: tick.githubCalls,
        queries: tick.queries,
        inserted: tick.inserted,
        updated: tick.updated,
        passComplete: tick.passComplete,
        discoveryComplete: tick.discoveryComplete,
        progress: tick.progress,
        error: tick.error,
      };
    },
    stopWhen: (tick) => {
      if (tick.status !== "ok" && tick.status !== "budget_exhausted") return `stopped: ${tick.status}`;
      if (tick.status === "ok" && tick.passComplete && tick.inserted.events === 0 && tick.updated.prs === 0) return "complete";
      return null;
    },
  });
  const ticks = firstPass.ticks;
  const calls = firstPass.calls;
  const stopReason = firstPass.stopReason;

  const afterFirstPass = d1(SHAPES)[0];
  const eventTypes = d1("SELECT type, COUNT(*) AS n FROM pr_events GROUP BY type ORDER BY type");
  const progress = await (await fetch(`${base}/api/v1/sync`)).json();

  // A10 against real data: replay the same work and check nothing new lands. It is planned against
  // the SAME cap, not cap + 15: the stated cap is the whole run's.
  let replayNumber = 0;
  const replay = await runBudgetedTicks({
    cap: CALL_CAP,
    perTickMax: PER_TICK_MAX,
    maxTicks: 3,
    calls,
    tick: async () => {
      replayNumber += 1;
      const tick = await syncTick();
      return { n: replayNumber, status: tick.status, calls: tick.githubCalls, inserted: tick.inserted, updated: tick.updated };
    },
    stopWhen: (tick) => (tick.status !== "ok" && tick.status !== "budget_exhausted" ? `stopped: ${tick.status}` : null),
  });
  const replayTicks = replay.ticks;
  const replayCalls = replay.calls - calls;
  if (!replay.withinCap) {
    throw new Error(`the run spent ${replay.calls} GitHub calls against a stated cap of ${CALL_CAP}`);
  }
  const afterReplay = d1(SHAPES)[0];
  const eventTypesAfter = d1("SELECT type, COUNT(*) AS n FROM pr_events GROUP BY type ORDER BY type");

  const roundsDistribution = d1(
    "SELECT rounds, COUNT(*) AS prs FROM (SELECT p.id AS id, COALESCE(rr.n, 0) AS rounds " +
      "FROM pull_requests p LEFT JOIN (SELECT pr_id, COUNT(*) AS n FROM review_rounds GROUP BY pr_id) rr ON rr.pr_id = p.id) " +
      "GROUP BY rounds ORDER BY rounds",
  );
  const perRepoTop = d1(
    "SELECT r.owner || '/' || r.name AS repo, COUNT(*) AS prs FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
      "GROUP BY repo ORDER BY prs DESC LIMIT 5",
  );

  const candidates = d1(
    "SELECT r.owner || '/' || r.name AS repo, p.number AS number, p.state AS state, p.reached_review AS reached, " +
      "p.self_merged_own_repo AS self_merged, p.move_state AS move_state, p.move_reason AS move_reason, " +
      "(SELECT COUNT(*) FROM review_rounds rr WHERE rr.pr_id = p.id) AS rounds " +
      "FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
      "WHERE p.final_synced_at IS NOT NULL " +
      "ORDER BY CASE p.state WHEN 'merged' THEN 0 WHEN 'closed' THEN 1 ELSE 2 END, p.id LIMIT 40",
  );

  console.log(
    JSON.stringify(
      {
        persistDir: KEEP_DB === "" ? "(removed)" : persistDir,
        candidates,
        login: LOGIN,
        port: PORT,
        stopReason,
        callCap: CALL_CAP,
        // The one number the cap is about: what the whole run actually spent, first pass and
        // replay together. It is `<= callCap` or the run threw above.
        callsUsed: replay.calls,
        withinCap: replay.calls <= CALL_CAP,
        firstPassCalls: calls,
        replayCalls,
        ticks,
        replayTicks,
        progress: {
          imported: progress.imported,
          total: progress.total,
          capped: progress.capped,
          discoveryComplete: progress.discovery_complete,
          awaitingDetail: progress.awaiting_detail,
        },
        shapeAfterFirstPass: afterFirstPass,
        shapeAfterReplay: afterReplay,
        eventTypes,
        eventTypesAfter,
        roundsDistribution,
        perRepoTop,
        // sync_runs is an append-only log, so it is excluded: the question is whether
        // the replay added a ROW of data, not whether it recorded a run.
        replayAddedNothing:
          JSON.stringify({ ...afterFirstPass, runs: 0 }) === JSON.stringify({ ...afterReplay, runs: 0 }),
      },
      null,
      2,
    ),
  );
}

main()
  .then(() => {
    cleanup();
    process.exit(0);
  })
  .catch((error) => {
    console.error(String(error));
    cleanup();
    process.exit(1);
  });
