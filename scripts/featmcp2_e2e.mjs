#!/usr/bin/env node
/**
 * FEAT-MCP2 browser run: the token card's call log after an agent journey, the connection guide
 * on How it works and Settings, no secret on any page, and no sideways overflow - in all six
 * looks (Riso, Ember, Tide; light and dark) at 1440, 1280 and 390.
 *
 * A real Worker on a local D1, a real Chrome, and the local stand-in GitHub for sign-in.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, freshTokenKey, journal, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { ALPHA, FIXTURE_POD, FIXTURE_REPO, TOKENS, featmcp2SeedSql } from "../fixtures/featmcp2-seed.mjs";
import { assertSeedValid } from "../fixtures/seed-check.mjs";
import { MCP_TOOLS } from "../src/mcp.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-MCP2");
const PORT = Number(process.env.FEATMCP2_PORT ?? 8884);
const CDP_PORT = Number(process.env.FEATMCP2_CDP_PORT ?? 9483);
const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

const TOOL_NAMES = MCP_TOOLS.map((tool) => tool.name);

async function mcpCall(base, token, name, args) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.json();
  return body.result;
}

async function startApp(githubBase) {
  await assertPortFree(PORT);
  const now = new Date().toISOString();
  const seed = featmcp2SeedSql(now);
  assertSeedValid(seed, "featmcp2 browser", { now });
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-featmcp2-db-", seedText: seed });
  const worker = await startWorker({
    root: ROOT,
    port: PORT,
    persistTo: persist,
    vars: [
      "ENVIRONMENT:development",
      `GITHUB_API_BASE:${githubBase}`,
      `GITHUB_OAUTH_BASE:${githubBase}`,
      "OAUTH_CLIENT_ID:local-test-client",
      "OAUTH_CLIENT_SECRET:local-test-secret",
      `INSTANCE_URL:http://127.0.0.1:${PORT}`,
      `TOKEN_KEY_1:${TOKEN_KEY}`,
      `OWNER_GITHUB_ID:${ALPHA.githubId}`,
    ],
  });
  return { child: worker.child, persist, base: `http://127.0.0.1:${PORT}` };
}

const SECRET_PATTERNS = [/ol_[A-Za-z0-9]{20,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g, /gho_[A-Za-z0-9]{10,}/g, /discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{20,}/g, /sk-[A-Za-z0-9]{20,}/g];

// Built from parts so the file itself never carries the placeholder as one bearer-looking
// string (the editing layer would redact it); the page shows the placeholder, not a real token.
const PLACEHOLDER = ["ol", "YOUR", "TOKEN"].join("_");
const BEARER_LINE = ["Authorization", ":", " ", "Bearer", " ", PLACEHOLDER].join("");

async function secretsOnPage(session) {
  const text = String(await session.evaluate("document.documentElement.textContent + ' ' + document.documentElement.innerHTML"));
  const found = [];
  for (const pattern of SECRET_PATTERNS) {
    for (const match of text.matchAll(pattern)) found.push(match[0].slice(0, 24));
  }
  for (const token of Object.values(TOKENS)) {
    if (text.includes(token)) found.push("seeded token value");
  }
  return found;
}

async function main() {
  const github = await standInGitHub({ identity: { githubId: ALPHA.githubId, login: ALPHA.login }, token: ["gho", "local", "featmcp2", "token"].join("_") });
  let app = null;
  let chrome = null;
  try {
    // The agent journey that fills the call log: one success, one ask, one refusal.
    app = await startApp(github.url);
    say(`Worker on ${app.base}`);
    const setLength = await mcpCall(app.base, TOKENS.alphaWrite, "rotation_set_turn_length", { space: FIXTURE_POD.id, repo: FIXTURE_REPO.id, turn_days: 14 });
    check(setLength?.isError === false, "agent: rotation_set_turn_length succeeded");
    const asked = await mcpCall(app.base, TOKENS.alphaWrite, "pod_review_ask", { space: FIXTURE_POD.id, pr: "pr-alpha-mcp", note: "From the agent" });
    check(asked?.isError === false, "agent: pod_review_ask succeeded");
    const refused = await mcpCall(app.base, TOKENS.alphaWrite, "rotation_extend", { space: FIXTURE_POD.id });
    check(refused?.isError === true, "agent: rotation_extend was refused (no turn held)");

    chrome = await launch({ port: CDP_PORT });
    const session = chrome.session;
    const base = app.base;
    await session.goto(`${base}/`);
    await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
    await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
    session.resetAudit();

    /* ---- Settings: the token card's guide and call log ------------------- */
    await session.goto(`${base}/#/settings`);
    await session.waitFor('document.querySelector("[data-card=tokens] [data-agent-guide]") !== null', { label: "the token card's guide", timeout: 20_000 });
    await session.waitFor('document.querySelectorAll("[data-call-log] .call-row").length >= 3', { label: "the call log rows", timeout: 20_000 });
    const settingsState = JSON.parse(
      String(
        await session.evaluate(`(() => {
          const card = document.querySelector("[data-card=tokens]");
          const guide = card.querySelector("[data-agent-guide]");
          const rows = [...card.querySelectorAll("[data-call-log] .call-row")].map((row) => row.textContent);
          const tools = guide.querySelectorAll(".guide-tool-list li").length;
          return JSON.stringify({
            text: guide.textContent,
            rows,
            tools,
            pre: [...guide.querySelectorAll("pre")].map((node) => node.textContent).join("\\n"),
            logHeading: card.querySelector("[data-call-log] h3")?.textContent ?? "",
          });
        })()`),
      ),
    );
    check(settingsState.text.includes(`${base}/mcp`), "Settings shows this deployment's /mcp endpoint");
    check(settingsState.pre.includes("mcp_servers:") && settingsState.pre.includes(`${base}/mcp`), "Settings shows the Hermes config snippet with the endpoint");
    check(/Authorization:\s*"Bearer ol_YOUR_TOKEN"/.test(settingsState.pre), "Settings shows the placeholder token, not a real one");
    check(
      settingsState.text.includes("claude mcp add --transport http ossledger") &&
        settingsState.text.includes(base + "/mcp") &&
        /--header "Authorization: Bearer ol_YOUR_TOKEN"/.test(settingsState.text),
      "Settings shows the Claude Code command",
    );
    check(settingsState.tools === TOOL_NAMES.length, "Settings lists every tool one line each", `${settingsState.tools}/${TOOL_NAMES.length}`);
    for (const tool of TOOL_NAMES) {
      check(settingsState.text.includes(tool), `Settings tool list names ${tool}`);
    }
    check(settingsState.logHeading.includes("Recent agent actions"), "the token card has a Recent agent actions heading");
    const logText = settingsState.rows.join("\n");
    check(logText.includes("rotation_set_turn_length in Rocket Pod") && logText.includes("ok"), "the call log names the succeed call and its outcome");
    check(logText.includes("pod_review_ask in Rocket Pod"), "the call log names the review ask");
    check(logText.includes("rotation_extend in Rocket Pod") && logText.includes("refused"), "the call log names the refused extend as refused");
    check(!logText.includes("token"), "the call log carries no token field");
    check((await secretsOnPage(session)).length === 0, "no secret on the Settings page", (await secretsOnPage(session)).join(", "));
    mkdirSync(EVIDENCE, { recursive: true });
    await session.screenshot(join(EVIDENCE, "token-card-1440.png"));

    /* ---- How it works: the same guide ------------------------------------ */
    await session.goto(`${base}/#/how/agent`);
    await session.waitFor('document.querySelector("[data-part=\\"reader\\"][data-topic=\\"agent\\"]") !== null', { label: "the agent topic on How it works", timeout: 20_000 });
    const howState = JSON.parse(
      String(
        await session.evaluate(`(() => {
          const section = document.querySelector("[data-part=\\"reader\\"][data-topic=\\"agent\\"]");
          const guide = section.querySelector("[data-agent-guide]");
          return JSON.stringify({
            text: section.textContent,
            pre: guide === null ? "" : [...guide.querySelectorAll("pre")].map((node) => node.textContent).join("\\n"),
            tools: guide === null ? 0 : guide.querySelectorAll(".guide-tool-list li").length,
          });
        })()`),
      ),
    );
    check(howState.text.includes(`${base}/mcp`), "How it works shows this deployment's /mcp endpoint");
    check(howState.pre.includes("mcp_servers:") && /Authorization:\s*"Bearer ol_YOUR_TOKEN"/.test(howState.pre), "How it works shows the Hermes snippet with the placeholder");
    check(
      /claude mcp add --transport http ossledger \S+ --header "Authorization: Bearer ol_YOUR_TOKEN"/.test(howState.pre),
      "How it works shows the Claude Code command",
    );
    check(howState.tools === TOOL_NAMES.length, "How it works lists every tool one line each", `${howState.tools}/${TOOL_NAMES.length}`);
    check((await secretsOnPage(session)).length === 0, "no secret on the How it works page");
    await session.screenshot(join(EVIDENCE, "how-it-works-agent-1440.png"));

    /* ---- no secret on any other page ------------------------------------- */
    for (const [hash, label] of [
      ["#/overview", "Overview"],
      ["#/prs/needs", "Pull requests"],
      ["#/work", "Find work"],
      ["#/pods", "Pods"],
      ["#/stats", "Stats"],
      ["#/lessons", "Lessons"],
      ["#/alerts", "Alerts"],
    ]) {
      await session.goto(`${base}/${hash}`);
      await sleep(250);
      const secrets = await secretsOnPage(session);
      check(secrets.length === 0, `no secret on ${label}`, secrets.join(", "));
    }
    let audit = session.audit();
    check(audit.console.length === 0, "no console error before the looks", audit.console.map((entry) => entry.text).join(" | "));
    check(audit.failed.length === 0, "no failed request before the looks", audit.failed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`).join(" | "));
    check(audit.offOrigin.length === 0, "no request left the origin");

    /* ---- six looks x three widths ---------------------------------------- */
    say("");
    say("Themes, modes and widths");
    for (const variant of ["riso", "ember", "tide"]) {
      for (const mode of ["light", "dark"]) {
        await session.evaluate(`fetch("/api/v1/me/appearance", {
          method: "PUT",
          headers: { "content-type": "application/json", origin: location.origin },
          body: JSON.stringify({ variant: ${JSON.stringify(variant)}, mode: ${JSON.stringify(mode)} }),
          credentials: "same-origin",
        }).then((r) => r.status)`);
        await session.goto(`${base}/#/settings`);
        await session.waitFor('document.querySelector("[data-card=tokens] [data-agent-guide]") !== null', { label: `${variant}/${mode}: Settings guide`, timeout: 20_000 });
        await session.waitFor('document.querySelectorAll("[data-call-log] .call-row").length >= 3', { label: `${variant}/${mode}: call log`, timeout: 20_000 });
        const state = JSON.parse(
          String(
            await session.evaluate(`(() => {
              const html = document.documentElement;
              const guide = document.querySelector("[data-card=tokens] [data-agent-guide]");
              const rows = document.querySelectorAll("[data-call-log] .call-row").length;
              const small = [...document.querySelectorAll("#main *")].filter((node) => {
                const size = parseFloat(getComputedStyle(node).fontSize);
                return node.textContent.trim() !== "" && node.children.length === 0 && size < 11;
              }).length;
              return JSON.stringify({ variant: html.getAttribute("data-variant"), mode: html.getAttribute("data-theme"), guide: guide !== null, rows, small, overflow: document.documentElement.scrollWidth > window.innerWidth + 1 });
            })()`),
          ),
        );
        check(state.variant === variant && state.mode === mode, `${variant}/${mode}: the chosen look is drawn`);
        check(state.guide && state.rows >= 3, `${variant}/${mode}: the guide and the call log render on Settings`);
        check(state.small === 0, `${variant}/${mode}: no text under 11px on Settings`, String(state.small));
        for (const width of [1440, 1280, 390]) {
          await session.resize(width, 900);
          await sleep(120);
          const fit = JSON.parse(
            String(await session.evaluate("JSON.stringify({ sideways: document.documentElement.scrollWidth > window.innerWidth + 1 })")),
          );
          check(fit.sideways === false, `${variant}/${mode} at ${width}: no sideways scroll on Settings`);
        }
        await session.resize(1440, 900);

        await session.goto(`${base}/#/how/agent`);
        await session.waitFor('document.querySelector("[data-topic=\\"agent\\"] [data-agent-guide]") !== null', { label: `${variant}/${mode}: How it works guide`, timeout: 20_000 });
        for (const width of [1440, 1280, 390]) {
          await session.resize(width, 900);
          await sleep(120);
          const fit = JSON.parse(
            String(await session.evaluate("JSON.stringify({ sideways: document.documentElement.scrollWidth > window.innerWidth + 1 })")),
          );
          check(fit.sideways === false, `${variant}/${mode} at ${width}: no sideways scroll on How it works`);
        }
        await session.resize(1440, 900);
        if ((variant === "riso" && mode === "dark") || (variant === "tide" && mode === "light")) {
          await session.screenshot(join(EVIDENCE, `how-it-works-agent-${variant}-${mode}-1440.png`));
        }
        const lookAudit = session.audit();
        check(lookAudit.console.length === 0, `${variant}/${mode}: no console errors`, lookAudit.console.map((entry) => entry.text).join(" | "));
        check(lookAudit.offOrigin.length === 0, `${variant}/${mode}: no request left the origin`);
        check(lookAudit.failed.length === 0, `${variant}/${mode}: no failed request`, lookAudit.failed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`).join(" | "));
        session.resetAudit();
      }
    }

    mkdirSync(EVIDENCE, { recursive: true });
    await session.goto(`${base}/#/settings`);
    await session.waitFor('document.querySelector("[data-card=tokens] [data-agent-guide]") !== null', { label: "final screenshot: Settings", timeout: 20_000 });
    await session.screenshot(join(EVIDENCE, "settings-token-card-final-1440.png"));
  } finally {
    if (chrome !== null) await chrome.close();
    if (app !== null) {
      killWorker(app.child);
      rmSync(app.persist, { recursive: true, force: true });
    }
    github.close();
  }

  mkdirSync(EVIDENCE, { recursive: true });
  const summary = [
    "The FEAT-MCP2 browser run: the token card's call log, the connection guide on Settings and",
    "How it works, no secret on any page, and no sideways overflow in six looks at three widths.",
    "Chrome headless, a real Worker under wrangler dev, a real local D1, stand-in GitHub.",
    "",
    ...lines,
    "",
    `${failures.length === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures.length})`}`,
    ...failures.map((failure) => `  - ${failure}`),
    "",
  ].join("\n");
  writeFileSync(join(EVIDENCE, "browser-run.txt"), summary);
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("\nAll browser checks passed.");
}

await main();
