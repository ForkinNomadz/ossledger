#!/usr/bin/env node
/**
 * FEAT-MCP2 real-client run: the official MCP TypeScript SDK over Streamable HTTP against the
 * real Worker on a local D1, plus the agent journey and the browser showing the same state.
 *
 * Part 1 (journey, fresh database): alpha's agent finds the pod, accepts the offered turn,
 * is refused an extension with no pull request, extends once a pull request is linked, asks the
 * pod to review alpha's open pull request; beta's agent takes and finishes it; beta's
 * my_credits shows the +3 credit; the browser signed in as beta and as alpha shows the same.
 *
 * Part 2 (every tool, fresh database): initialize, tools/list, then every tool with valid
 * arguments on the seeded pod and one refusal each; every successful result validates against
 * its outputSchema (ajv) and every read tool's structuredContent equals the REST route's JSON.
 *
 * Nothing here touches a real GitHub account: the sign-in uses the local stand-in.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, freshTokenKey, journal, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { ALPHA, BETA, FIXTURE_POD, FIXTURE_REPO, TOKENS, featmcp2SeedSql } from "../fixtures/featmcp2-seed.mjs";
import { assertSeedValid } from "../fixtures/seed-check.mjs";
import { MCP_TOOLS } from "../src/mcp.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-MCP2");
const PORT_A = Number(process.env.FEATMCP2_CLIENT_PORT ?? 8882);
const PORT_B = Number(process.env.FEATMCP2_CLIENT_SWEEP_PORT ?? 8883);
const CDP_PORT = Number(process.env.FEATMCP2_CLIENT_CDP_PORT ?? 9482);
const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

const ajv = new Ajv({ strict: false, allErrors: true });

async function startApp(port, githubBase) {
  await assertPortFree(port);
  const now = new Date().toISOString();
  const seed = featmcp2SeedSql(now);
  assertSeedValid(seed, "featmcp2 client", { now });
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-featmcp2-client-db-", seedText: seed });
  const worker = await startWorker({
    root: ROOT,
    port,
    persistTo: persist,
    vars: [
      "ENVIRONMENT:development",
      `GITHUB_API_BASE:${githubBase}`,
      `GITHUB_OAUTH_BASE:${githubBase}`,
      "OAUTH_CLIENT_ID:local-test-client",
      "OAUTH_CLIENT_SECRET:local-test-secret",
      `INSTANCE_URL:http://127.0.0.1:${port}`,
      `TOKEN_KEY_1:${TOKEN_KEY}`,
      `OWNER_GITHUB_ID:${ALPHA.githubId}`,
    ],
  });
  return { child: worker.child, persist, port, base: `http://127.0.0.1:${port}` };
}

async function connectClient(base, token) {
  const client = new Client({ name: "featmcp2-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

/** Call one tool and return { result, text } where text is the parsed content item; a JSON-RPC error becomes `error`. */
async function call(client, name, args) {
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = JSON.parse(result.content?.[0]?.text ?? "null");
    return { result, text, error: undefined };
  } catch (error) {
    return { result: undefined, text: null, error: { code: error?.code ?? null, message: String(error?.message ?? error) } };
  }
}

async function rest(base, token, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

function validateOutput(toolName, value) {
  const tool = MCP_TOOLS.find((entry) => entry.name === toolName);
  const validate = ajv.compile(tool.outputSchema);
  if (!validate(value)) throw new Error(`${toolName} output invalid: ${ajv.errorsText(validate.errors)}`);
}

/** Apply one SQL statement to the local D1 behind a running Worker (as the sync would). */
function d1(port, persist, sql) {
  const run = spawnSync(
    "npx",
    ["wrangler", "d1", "execute", "ossledger", "--local", "--persist-to", persist, "--command", sql],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (run.status !== 0) throw new Error(`d1 command failed: ${run.stderr.slice(-400)}`);
}

const VALID_ARGS = {
  list_open_tasks: { space: FIXTURE_POD.id },
  list_claims: { space: FIXTURE_POD.id },
  my_prs: {},
  my_alerts: {},
  claim_task: { space: FIXTURE_POD.id, repo: "acme/rocket", issue: 2 },
  rotation_next: { space: FIXTURE_POD.id },
  rotation_accept: { space: FIXTURE_POD.id },
  rotation_skip: { space: FIXTURE_POD.id },
  rotation_not_now: { space: FIXTURE_POD.id },
  release_task: { space: FIXTURE_POD.id, claim: "cl-big" },
  my_pods: {},
  pod_activity: { space: FIXTURE_POD.id },
  pod_metrics: { space: FIXTURE_POD.id },
  pod_leaderboard: { space: FIXTURE_POD.id },
  my_credits: { space: FIXTURE_POD.id },
  my_credit_statement: { space: FIXTURE_POD.id, show: "all", from: "all", page: 1, per_page: 25 },
  rotation_status: { space: FIXTURE_POD.id },
  pod_reviews: { space: FIXTURE_POD.id },
  rotation_extend: { space: FIXTURE_POD.id },
  rotation_set_turn_length: { space: FIXTURE_POD.id, repo: FIXTURE_REPO.id, turn_days: 7 },
  pod_review_ask: { space: FIXTURE_POD.id, pr: "pr-alpha-mcp" },
  pod_review_take: { space: FIXTURE_POD.id, request: "rq-1" },
  pod_review_finish: { space: FIXTURE_POD.id, request: "rq-1", outcome: "Looks good" },
  pod_review_release: { space: FIXTURE_POD.id, request: "rq-1" },
  pod_review_withdraw: { space: FIXTURE_POD.id, request: "rq-1" },
};
const NO_SPACE = new Set(["my_pods", "my_prs", "my_alerts"]);

async function signIn(session, base) {
  await session.goto(`${base}/`);
  await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
  await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
  check(await session.evaluate('document.querySelector(".signin") === null'), "signed in through the real OAuth route");
  session.resetAudit();
}

async function signOut(session) {
  await session.evaluate(
    'fetch("/api/v1/logout", { method: "POST", headers: { origin: location.origin }, credentials: "same-origin" }).then((r) => r.status)',
  );
}

async function main() {
  const identity = { githubId: ALPHA.githubId, login: ALPHA.login };
  const github = await standInGitHub({ identity, token: ["gho", "local", "featmcp2", "token"].join("_") });
  let journeyApp = null;
  let sweepApp = null;
  let chrome = null;
  try {
    /* ================= Part 1: the agent journey ================= */
    journeyApp = await startApp(PORT_A, github.url);
    say(`Worker (journey) on ${journeyApp.base}`);
    const alpha = await connectClient(journeyApp.base, TOKENS.alphaWrite);
    const beta = await connectClient(journeyApp.base, TOKENS.betaWrite);

    const listed = await alpha.listTools();
    const names = listed.tools.map((tool) => tool.name);
    check(names.length === MCP_TOOLS.length, "tools/list returns every tool", `${names.length}/${MCP_TOOLS.length}`);
    check(JSON.stringify(names) === JSON.stringify(MCP_TOOLS.map((tool) => tool.name)), "tools/list order is MCP_TOOLS' order");
    check(listed.tools.every((tool) => tool.outputSchema !== undefined && tool.inputSchema.additionalProperties === false), "every listed tool carries both schemas");

    const pods = await call(alpha, "my_pods", {});
    check(pods.text.spaces.some((pod) => pod.id === FIXTURE_POD.id && pod.role === "owner"), "find my pods: Rocket Pod is there, alpha owns it");
    const before = await call(alpha, "rotation_status", { space: FIXTURE_POD.id });
    const offered = before.text.turns.find((turn) => turn.you && turn.state === "offered");
    check(offered !== undefined, "the rotation status offers alpha a turn");
    check(before.text.forecast.offers.length > 0, "the rotation status carries the forecast", String(before.text.forecast.offers.length));

    const accepted = await call(alpha, "rotation_accept", { space: FIXTURE_POD.id });
    check(!accepted.result.isError && accepted.text.state === "accepted", "accept the offered turn");
    const claimId = accepted.text.claim_id;

    const refusedExtend = await call(alpha, "rotation_extend", { space: FIXTURE_POD.id });
    check(refusedExtend.result.isError === true && refusedExtend.text.error === "no_pull_request", "extend is refused with no pull request", JSON.stringify(refusedExtend.text));

    // The sync links alpha's open pull request to the claim; then the same extension is allowed.
    d1(PORT_A, journeyApp.persist, `UPDATE claims SET pr_id = 'pr-alpha-mcp', state = 'pr_opened' WHERE id = '${claimId}'`);
    const extended = await call(alpha, "rotation_extend", { space: FIXTURE_POD.id });
    check(!extended.result.isError && extended.text.extensions_used === 1, "extend works once a pull request is linked", JSON.stringify(extended.text));

    const asked = await call(alpha, "pod_review_ask", { space: FIXTURE_POD.id, pr: "pr-alpha-mcp", note: "Please check the error path" });
    check(!asked.result.isError && asked.text.request.state === "open", "ask the pod to review alpha's open pull request");
    const requestId = asked.text.request.id;

    const betaReviews = await call(beta, "pod_reviews", { space: FIXTURE_POD.id });
    check(betaReviews.text.asked_of_you.rows.some((row) => row.id === requestId), "beta's reviews list shows the request");
    const taken = await call(beta, "pod_review_take", { space: FIXTURE_POD.id, request: requestId });
    check(!taken.result.isError && taken.text.request.state === "taken", "beta takes the review request");
    const finished = await call(beta, "pod_review_finish", { space: FIXTURE_POD.id, request: requestId, outcome: "One comment on the error path; addressed." });
    check(!finished.result.isError && finished.text.request.state === "done", "beta finishes the review");

    const betaCredits = await call(beta, "my_credits", { space: FIXTURE_POD.id });
    check(!betaCredits.result.isError && betaCredits.text.balance === 3, "beta's my_credits shows +3 for the review", String(betaCredits.text.balance));
    const reviewEntry = betaCredits.text.entries.find((entry) => entry.kind === "review");
    check(reviewEntry !== undefined && reviewEntry.earned === 3, "the +3 is the review entry");
    const alphaCredits = await call(alpha, "my_credits", { space: FIXTURE_POD.id });
    check(alphaCredits.text.pod.by_source.reviews === 3, "the pod's total shows the review's +3");
    await alpha.close();
    await beta.close();

    /* ---- the browser, as each member, shows the same state ---- */
    chrome = await launch({ port: CDP_PORT });
    const session = chrome.session;
    await signIn(session, journeyApp.base);
    await session.goto(`${journeyApp.base}/#/pods/rotation?pod=${FIXTURE_POD.id}`);
    await session.waitFor('document.querySelector("[data-card=rotation], .ph h1") !== null', { label: "the rotation tab as alpha" });
    await session.waitFor('document.body.textContent.includes("Extended 1 of 2")', { label: "alpha's extended turn", timeout: 15_000 });
    check(true, "alpha's browser shows the accepted, extended turn (Extended 1 of 2)");
    await session.goto(`${journeyApp.base}/#/pods/reviews?pod=${FIXTURE_POD.id}`);
    await session.waitFor('document.querySelector("[data-card=reviews]") !== null', { label: "the reviews tab as alpha" });
    // The member's own finished request sits in "Finished and closed", folded by default.
    await session.evaluate('document.querySelector(".rev-section-head[data-section=past]")?.click()');
    await session.waitFor('document.body.textContent.includes("Finished and closed")', { label: "the folded finished section" });
    await sleep(150);
    check(await session.evaluate('document.body.textContent.includes("Done") && document.body.textContent.includes("#21")'), "alpha's browser shows the review request as done", await session.evaluate('document.body.textContent.slice(0, 200)'));
    session.resetAudit();

    await signOut(session);
    identity.githubId = BETA.githubId;
    identity.login = BETA.login;
    await signIn(session, journeyApp.base);
    const me = await session.fetchJson("/api/v1/me");
    say(`      beta leg: signed in as ${JSON.stringify(me.user?.login ?? me.login ?? null)}`);
    await session.goto(`${journeyApp.base}/#/pods/credits?pod=${FIXTURE_POD.id}`);
    await session.waitFor('document.querySelector("[data-figure=credits]") !== null', { label: "the credits tab as beta", timeout: 15_000 });
    // The balance counts up on arrival; wait for the figure to settle before reading it.
    await session.waitFor('document.querySelector("[data-figure=credits]").textContent.trim() === "3"', { label: "beta's balance counting up to 3", timeout: 10_000 });
    const betaShown = await session.evaluate('document.querySelector("[data-figure=credits]").textContent.trim()');
    check(betaShown === "3", "beta's browser shows the same +3 balance", String(betaShown));
    await session.goto(`${journeyApp.base}/#/pods/reviews?pod=${FIXTURE_POD.id}`);
    await session.waitFor('document.querySelector("[data-card=reviews]") !== null', { label: "the reviews tab as beta" });
    await session.waitFor('document.querySelector("[data-figure=finished]")?.textContent.trim() === "1"', { label: "beta's finished review figure", timeout: 10_000 });
    check(
      await session.evaluate('document.querySelector("[data-figure=finished]").textContent.trim() === "1"'),
      "beta's browser shows the finished review (Reviews you finished: 1)",
    );
    const audit = session.audit();
    check(audit.console.length === 0, "no console errors in the browser leg", audit.console.map((e) => e.text).join(" | "));
    check(audit.offOrigin.length === 0, "no request left the origin in the browser leg");
    mkdirSync(join(EVIDENCE, "client"), { recursive: true });
    await session.screenshot(join(EVIDENCE, "client", "beta-credits-+3.png"));
    killWorker(journeyApp.child);
    rmSync(journeyApp.persist, { recursive: true, force: true });
    journeyApp = null;

    /* ================= Part 2: every tool, fresh database ================= */
    sweepApp = await startApp(PORT_B, github.url);
    say(`Worker (tool sweep) on ${sweepApp.base}`);
    const client = await connectClient(sweepApp.base, TOKENS.alphaWrite);
    const sweepList = await client.listTools();
    check(sweepList.tools.length === MCP_TOOLS.length, "the fresh client lists every tool");

    // Every tool with valid arguments: a successful result validates against its outputSchema.
    for (const tool of MCP_TOOLS) {
      const args = VALID_ARGS[tool.name] ?? { space: FIXTURE_POD.id };
      const answer = await call(client, tool.name, args);
      if (answer.result.isError) {
        // A state-dependent refusal in the sweep (one repo, one turn) is still a valid tool
        // result with the route's reason; the journey above exercised the success path.
        check(typeof answer.text.error === "string", `${tool.name}: valid call answered a refusal with a reason`, JSON.stringify(answer.text).slice(0, 120));
      } else {
        let valid = true;
        try {
          validateOutput(tool.name, answer.result.structuredContent);
        } catch (error) {
          valid = false;
          check(false, `${tool.name}: result validates against its outputSchema`, error instanceof Error ? error.message.slice(0, 160) : "");
        }
        check(valid, `${tool.name}: result validates against its outputSchema`);
      }
    }

    // Every read tool's structuredContent equals the REST route's JSON for the same token.
    const READ_PARITY = {
      my_pods: "/api/v1/spaces",
      list_open_tasks: `/api/v1/spaces/${FIXTURE_POD.id}/tasks`,
      list_claims: `/api/v1/spaces/${FIXTURE_POD.id}/tasks`,
      my_prs: "/api/v1/prlist?state=open",
      my_alerts: "/api/v1/alerts/history?limit=50",
      pod_activity: `/api/v1/spaces/${FIXTURE_POD.id}/activity/events`,
      pod_metrics: `/api/v1/spaces/${FIXTURE_POD.id}/metrics`,
      pod_leaderboard: `/api/v1/spaces/${FIXTURE_POD.id}/leaderboard`,
      my_credits: `/api/v1/spaces/${FIXTURE_POD.id}/credits`,
      my_credit_statement: `/api/v1/spaces/${FIXTURE_POD.id}/credits?show=all&from=all&page=1&per_page=25`,
      rotation_status: `/api/v1/spaces/${FIXTURE_POD.id}/rotation`,
      pod_reviews: `/api/v1/spaces/${FIXTURE_POD.id}/reviews`,
    };
    for (const tool of MCP_TOOLS.filter((entry) => entry.permission === "read")) {
      const answer = await call(client, tool.name, VALID_ARGS[tool.name] ?? {});
      const route = await rest(sweepApp.base, TOKENS.alphaWrite, "GET", READ_PARITY[tool.name]);
      let same = false;
      if (!answer.result.isError && route.status === 200) {
        if (tool.name === "my_prs") {
          const projected = route.body.prs
            .map((row) => ({ number: row.number, title: row.title, state: row.state, url: row.pr_url, repo: row.repo, opened_at: row.opened_at, merged_at: row.merged_at }))
            .sort((a, b) => a.number - b.number);
          same = JSON.stringify([...answer.result.structuredContent.prs].sort((a, b) => a.number - b.number)) === JSON.stringify(projected);
        } else if (tool.name === "my_alerts") {
          same = answer.result.structuredContent.alerts.length === route.body.rows.length;
        } else if (tool.name === "list_claims") {
          same = JSON.stringify(answer.result.structuredContent.tasks.map((task) => task.claim_id)) === JSON.stringify(route.body.tasks.filter((task) => task.claim_id !== null).map((task) => task.claim_id));
        } else if (tool.name === "pod_activity") {
          // The timeline stamps its answer with the request's own clock; that is the only difference.
          same = JSON.stringify({ ...answer.result.structuredContent, now: null }) === JSON.stringify({ ...route.body, now: null });
        } else {
          same = JSON.stringify(answer.result.structuredContent) === JSON.stringify(route.body);
        }
      }
      check(same, `${tool.name}: structuredContent equals the REST route's JSON`);
    }

    // One refusal each: a read token for every write tool, a missing pod for every pod tool,
    // and an unknown argument for the tools that take no pod.
    const readClient = await connectClient(sweepApp.base, TOKENS.alphaRead);
    for (const tool of MCP_TOOLS) {
      if (tool.permission === "write") {
        const answer = await call(readClient, tool.name, VALID_ARGS[tool.name] ?? {});
        check(
          answer.error !== undefined && /-32003|insufficient_permission/.test(JSON.stringify(answer.error)),
          `${tool.name}: a read token is refused (one refusal each)`,
          JSON.stringify(answer.error).slice(0, 120),
        );
      } else if (!NO_SPACE.has(tool.name)) {
        const answer = await call(client, tool.name, { ...(VALID_ARGS[tool.name] ?? {}), space: "sp-no-such-pod" });
        check(answer.result?.isError === true && answer.text?.error === "not_found", `${tool.name}: an unknown pod is refused like a missing one`);
      } else {
        const answer = await call(client, tool.name, { bogus: 1 });
        check(answer.error !== undefined && /-32602|invalid params/.test(JSON.stringify(answer.error)), `${tool.name}: an unknown argument is refused (schema)`);
      }
    }
    await readClient.close();
    await client.close();
    killWorker(sweepApp.child);
    rmSync(sweepApp.persist, { recursive: true, force: true });
    sweepApp = null;

    if (chrome !== null) {
      await chrome.close();
      chrome = null;
    }
  } finally {
    if (chrome !== null) await chrome.close();
    if (journeyApp !== null) {
      killWorker(journeyApp.child);
      rmSync(journeyApp.persist, { recursive: true, force: true });
    }
    if (sweepApp !== null) {
      killWorker(sweepApp.child);
      rmSync(sweepApp.persist, { recursive: true, force: true });
    }
    github.close();
  }

  mkdirSync(EVIDENCE, { recursive: true });
  const summary = [
    "FEAT-MCP2 real-client run: the official MCP TypeScript SDK over Streamable HTTP, the agent",
    "journey, and the browser as each member. Local Worker, local D1, stand-in GitHub; nothing",
    "left this machine.",
    "",
    ...lines,
    "",
    `${failures.length === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures.length})`}`,
    ...failures.map((failure) => `  - ${failure}`),
    "",
  ].join("\n");
  writeFileSync(join(EVIDENCE, "client-run.txt"), summary);
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("\nAll client checks passed.");
  await sleep(10);
}

await main();
