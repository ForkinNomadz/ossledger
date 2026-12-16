#!/usr/bin/env node
/**
 * M2 end-to-end run: the Worker, a real local D1, and a fake GitHub over HTTP.
 *
 * The node test suite proves the engine against real SQL. This proves the parts the
 * unit tests cannot: that the Worker boots in workerd, that the local D1 binding
 * accepts schema.sql, that the routes are reachable over HTTP, that the sync really
 * makes its outbound calls over a socket, and that the dashboard the browser gets is
 * the dashboard the API feeds.
 *
 *   node scripts/m2_e2e.mjs            # run, print a summary, exit
 *   node scripts/m2_e2e.mjs --hold     # keep the server up for a browser check
 *
 * Nothing here touches the owner's GitHub account: the token is a synthetic value,
 * the GitHub server is a local one, and the calls are counted in the transcript.
 */

import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MEMBER, NOW, PRS, REPOS, searchItem, EXPECTED } from "../fixtures/metrics-fixture.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const HOLD = process.argv.includes("--hold");
/** A synthetic value: it is never a real credential and never leaves this process. */
const SYNTHETIC_AUTH = "local-e2e-only";
const WRANGLER_PORT = Number(process.env.E2E_PORT ?? 8791);

const persistDir = mkdtempSync(join(tmpdir(), "ossledger-e2e-db-"));
const githubCalls = [];

function fakeGitHub() {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    githubCalls.push(url.pathname + url.search);
    const send = (body, status = 200, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    };

    if (url.pathname === "/rate_limit") {
      return send({ resources: {} }, 200, { "x-oauth-scopes": "" });
    }
    if (url.pathname === "/search/issues") {
      const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
      return send({ total_count: PRS.length, items: page === 1 ? PRS.map(searchItem) : [] });
    }
    const repoMatch = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (repoMatch !== null) {
      const wanted = `${repoMatch[1]}/${repoMatch[2]}`;
      const repo = REPOS.find((candidate) => candidate.full_name === wanted);
      if (repo === undefined) return send({ message: "Not Found" }, 404);
      return send(repo);
    }
    const timelineMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/timeline$/.exec(url.pathname);
    if (timelineMatch !== null) {
      const pr = PRS.find(
        (candidate) => `${candidate.repo}` === `${timelineMatch[1]}/${timelineMatch[2]}` && candidate.number === Number(timelineMatch[3]),
      );
      return send(pr === undefined ? [] : pr.timeline);
    }
    return send({ message: "Not Found" }, 404);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function waitForWorker(url, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function main() {
  const gh = await fakeGitHub();
  const ghPort = gh.address().port;
  const base = `http://127.0.0.1:${WRANGLER_PORT}`;
  console.log(`fake GitHub on http://127.0.0.1:${ghPort} (fixture PRs: ${PRS.length})`);
  console.log(`D1 state in ${persistDir}`);

  const schema = spawnSync(
    "npx",
    ["wrangler", "d1", "execute", "ossledger", "--local", "--persist-to", persistDir, "--file", "schema.sql"],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (schema.status !== 0) {
    console.error("schema apply failed:");
    console.error(schema.stdout, schema.stderr);
    process.exit(1);
  }
  console.log("schema.sql applied to the local D1 database");

  const wrangler = spawn(
    "npx",
    [
      "wrangler",
      "dev",
      "--port",
      String(WRANGLER_PORT),
      "--persist-to",
      persistDir,
      "--var",
      "ENVIRONMENT:development",
      "--var",
      `DEV_USER_GITHUB_ID:${MEMBER.githubId}`,
      "--var",
      `DEV_USER_LOGIN:${MEMBER.login}`,
      "--var",
      `GITHUB_API_BASE:http://127.0.0.1:${ghPort}`,
      "--var",
      `OSSLEDGER_TEST_GITHUB_TOKEN:${SYNTHETIC_AUTH}`,
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );

  let wranglerLog = "";
  wrangler.stdout.on("data", (chunk) => {
    wranglerLog += chunk.toString();
  });
  wrangler.stderr.on("data", (chunk) => {
    wranglerLog += chunk.toString();
  });

  const cleanup = () => {
    wrangler.kill("SIGTERM");
    gh.close();
    rmSync(persistDir, { recursive: true, force: true });
  };

  const up = await waitForWorker(base);
  if (!up) {
    console.error("wrangler dev did not become ready. Log:");
    console.error(wranglerLog.slice(-4000));
    cleanup();
    process.exit(1);
  }
  console.log(`worker ready at ${base}`);

  // Sync chunk by chunk, the way a cron tick would.
  const chunks = [];
  for (let i = 0; i < 30; i += 1) {
    const response = await fetch(`${base}/api/v1/sync`, { method: "POST" });
    const body = await response.json();
    chunks.push(body);
    if (response.status !== 200) {
      console.error("sync refused:", response.status, body);
      break;
    }
    if (body.status === "ok" && body.passComplete && body.inserted.events === 0 && body.updated.prs === 0) break;
    if (body.status !== "ok" && body.status !== "budget_exhausted") break;
  }

  // A budget stop is a normal stopping point; anything else is a real error.
  const realErrors = chunks
    .filter((chunk) => chunk.status !== "ok" && chunk.status !== "budget_exhausted")
    .map((chunk) => `${chunk.status}: ${chunk.error}`);
  if (realErrors.length > 0) console.log(`chunk errors: ${realErrors.join(" | ")}`);

  const worstChunkCalls = Math.max(...chunks.map((chunk) => Number(chunk.githubCalls ?? 0)));
  console.log(`sync chunks: ${chunks.length}; most GitHub calls in one chunk: ${worstChunkCalls}`);
  console.log(
    `statuses: ${chunks.map((chunk) => `${chunk.status}/${chunk.githubCalls}c`).join(", ")}`,
  );

  const metrics = await (await fetch(`${base}/api/v1/metrics?group=repo&window=all`)).json();
  const prlist = await (await fetch(`${base}/api/v1/prlist?state=merged`)).json();
  const contributions = await (await fetch(`${base}/api/v1/contributions`)).json();
  const progress = await (await fetch(`${base}/api/v1/sync`)).json();
  const shell = await fetch(`${base}/`);
  const html = await shell.text();

  const checks = [
    ["worker boots and answers /health", true],
    ["schema.sql applies to the local D1", true],
    ["no chunk exceeded the 10-call budget", worstChunkCalls <= 10],
    ["every fixture PR imported", Number(progress.imported) === PRS.length],
    ["metrics totals match the hand-computed fixture", JSON.stringify(metrics.totals) === JSON.stringify(EXPECTED.all.totals)],
    ["merged PRs are listed", Array.isArray(prlist.prs) && prlist.prs.length > 0],
    ["the ledger lists every imported PR", Array.isArray(contributions.contributions) && contributions.contributions.length === PRS.length],
    ["the dashboard shell is served as HTML", html.startsWith("<!doctype html>")],
    ["the shell makes no request that leaves the origin", !/https?:\/\//i.test(html)],
  ];

  console.log("");
  for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);

  console.log("");
  console.log(`outbound GitHub calls: ${githubCalls.length}`);
  console.log(`metrics totals: ${JSON.stringify(metrics.totals)}`);
  console.log(`expected      : ${JSON.stringify(EXPECTED.all.totals)}`);
  console.log(
    `per repo: ${metrics.buckets
      .map((bucket) => `${bucket.key}=${bucket.contribution_count} raised, ${bucket.first_time_pass_rate}%`)
      .join(", ")}`,
  );

  const failed = checks.filter(([, ok]) => !ok).length;

  if (HOLD) {
    console.log("");
    console.log(`HOLDING for a browser check at ${base} (Ctrl-C or 5 minutes)`);
    await new Promise((resolve) => setTimeout(resolve, 300_000));
  }

  cleanup();
  console.log(failed === 0 ? "\nE2E: PASS" : `\nE2E: FAIL (${failed} check(s))`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
