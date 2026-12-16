/**
 * The parts every browser run shares: the pass/fail journal, a stand-in GitHub, a local D1
 * with the schema and a seed applied, and a `wrangler dev` brought up and taken down.
 *
 * scripts/m2u_e2e.mjs, scripts/laneb_e2e.mjs and scripts/feat2_e2e.mjs each keep their own
 * journeys, fixtures and ports; what a run *is* lives here once.
 *
 * Nothing here touches the owner's GitHub account or a real Discord.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sleep } from "../cdp.mjs";

/**
 * The journal: every check prints one line and is kept, so the end of a run can list the failures.
 * @returns {{ say: (line: string) => void, check: (ok: boolean, label: string, detail?: string) => boolean, failures: string[], lines: string[] }}
 */
export function journal() {
  /** @type {string[]} */
  const failures = [];
  /** @type {string[]} */
  const lines = [];

  /** @param {string} line */
  function say(line) {
    lines.push(line);
    console.log(line);
  }

  /** @param {boolean} ok @param {string} label @param {string} [detail] */
  function check(ok, label, detail = "") {
    if (!ok) failures.push(`${label}${detail === "" ? "" : ` (${detail})`}`);
    say(`${ok ? "PASS" : "FAIL"}  ${label}${detail === "" ? "" : `  [${detail}]`}`);
    return ok;
  }

  return { say, check, failures, lines };
}

/** A fresh 32-byte key for this run: base64, so `TOKEN_KEY_1` is valid, and never reused. */
export function freshTokenKey() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
}

/** Refuse a port something else is answering on, rather than attaching a run to it. */
export async function assertPortFree(port, what = "server") {
  const taken = await fetch(`http://127.0.0.1:${port}/health`).then(
    () => true,
    () => false,
  );
  if (taken) throw new Error(`port ${port} is already answering; stop that ${what} first`);
}

/**
 * A local D1 with the schema and then a seed applied. The run that owns the seed checks it first
 * with `assertSeedValid` (A14), so a fixture that breaks the schema's or the API's own rules
 * stops the run before this is called and before a browser opens.
 * @param {{ root: string, prefix: string, seedText: string }} options
 * @returns {string} the directory the database lives in
 */
export function seededDatabase(options) {
  const persist = mkdtempSync(join(tmpdir(), options.prefix));
  const seedPath = join(persist, "seed.sql");
  writeFileSync(seedPath, options.seedText);
  const run = (file) =>
    spawnSync(
      "npx",
      ["wrangler", "d1", "execute", "ossledger", "--local", "--persist-to", persist, "--file", file],
      { cwd: options.root, encoding: "utf8" },
    );
  const schema = run("schema.sql");
  if (schema.status !== 0) throw new Error(`schema did not apply: ${schema.stderr.slice(-400)}`);
  const seeded = run(seedPath);
  if (seeded.status !== 0) throw new Error(`seed did not apply: ${seeded.stderr.slice(-600)}`);
  return persist;
}

/**
 * `wrangler dev` on one port, with the given `NAME:value` variables, waited on until it answers
 * /health. Its own process group, so stopping it takes the workerd children with it.
 * @param {{ root: string, port: number, persistTo: string, vars: string[] }} options
 *   `persistTo` is the directory `seededDatabase` returned. Without it the Worker would open
 *   whatever database `wrangler dev` finds by default, which is not the seeded one.
 * @returns {Promise<{ child: import("node:child_process").ChildProcess, url: string, log: () => string }>}
 */
export async function startWorker(options) {
  const args = ["wrangler", "dev", "--port", String(options.port), "--persist-to", options.persistTo];
  // FEAT-PDC (D26): the browser run drives the Worker's own cron triggers through /__scheduled.
  if (options.scheduled === true) args.push("--test-scheduled");
  for (const value of options.vars) args.push("--var", value);
  const child = spawn("npx", args, {
    cwd: options.root,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  /** @type {string} */
  let log = "";
  child.stdout?.on("data", (chunk) => {
    log += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    log += String(chunk);
  });

  const url = `http://127.0.0.1:${options.port}`;
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    if (child.exitCode !== null) break;
    const ready = await fetch(`${url}/health`).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) return { child, url, log: () => log };
    await sleep(250);
  }
  killWorker(child);
  throw new Error(`wrangler dev did not answer /health: ${log.slice(-800)}`);
}

/** Stop a Worker and its children. Safe to call twice. */
export function killWorker(child) {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
  } catch {
    // already gone, or the group was never made
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * The stand-in GitHub every run needs for a sign-in: the rate-limit read, the authorise page
 * (a redirect back with a code), the token exchange (with the empty X-OAuth-Scopes header a
 * no-scope token has) and the signed-in member. Whatever else a run's sync calls is `answer`.
 *
 * @param {{
 *   identity: { githubId: string, login: string },
 *   token?: string,
 *   unauthorized?: boolean,
 *   rateLimited?: boolean,
 *   record?: string[],
 *   answer?: (url: URL, send: (body: unknown, status?: number, headers?: Record<string, string>) => void) => boolean,
 * }} options
 *   `unauthorized` answers the probe with 401 (a dead token), `rateLimited` answers the data
 *   calls with 429 (a live token, a stopped chunk), `record` collects `METHOD /path` lines.
 */
export function standInGitHub(options) {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (options.record !== undefined) options.record.push(`${request.method} ${url.pathname}`);
    /** @param {unknown} body @param {number} [status] @param {Record<string,string>} [headers] */
    const send = (body, status = 200, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    };

    if (url.pathname === "/rate_limit") {
      if (options.unauthorized === true) return send({ message: "Bad credentials" }, 401);
      return send({ resources: {} }, 200, { "x-oauth-scopes": "" });
    }
    if (options.rateLimited === true && (url.pathname === "/search/issues" || url.pathname === "/graphql")) {
      return send({ message: "API rate limit exceeded" }, 429, { "x-ratelimit-remaining": "0" });
    }
    if (url.pathname === "/login/oauth/authorize") {
      const target = new URL(url.searchParams.get("redirect_uri") ?? "http://127.0.0.1/");
      target.searchParams.set("code", "local-test-code");
      target.searchParams.set("state", url.searchParams.get("state") ?? "");
      response.writeHead(302, { location: target.toString() });
      return response.end();
    }
    if (url.pathname === "/login/oauth/access_token") {
      return send(
        { access_token: options.token ?? "gho_local_test_token", token_type: "bearer", scope: "" },
        200,
        { "x-oauth-scopes": "" },
      );
    }
    if (url.pathname === "/user") {
      return send({ id: Number(options.identity.githubId), login: options.identity.login, type: "User" });
    }
    if (options.answer !== undefined && options.answer(url, send)) return;
    return send({ message: "Not Found" }, 404);
  });

  /** @returns {Promise<{ url: string, close: () => void }>} */
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
    });
  });
}
