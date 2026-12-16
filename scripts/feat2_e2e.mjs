#!/usr/bin/env node
/**
 * The feature-lane-2 browser run: the Reviews tab and the drawer's "Ask my pod to review", in a
 * real Chrome, against a real Worker and a real local D1.
 *
 * What it proves that the node suite cannot:
 *   - the Reviews tab draws both lists from the API, and picking "Take it" really moves the
 *     request: the row redraws with "Finish" and the API agrees element for element;
 *   - finishing a review through the inline form records the outcome, and the request leaves the
 *     list it was offered in;
 *   - the drawer's "Ask my pod to review" asks the pod, and the request appears under "Your
 *     requests" waiting for a reviewer; "Take it back" takes it back;
 *
 * FEAT-R rebuilt this tab (two surfaces, one card and one sectioned list), so the selectors here
 * follow the new markup: `.rev-glance` for the card, `.rev-row` for a row, the row's own button to
 * open it, and the labels the design puts on the actions. What each check holds is unchanged.
 *   - the page fits at 1440, 1280 and 390 wide, and no console error, failed request or request
 *     leaving the origin happens while it does.
 *
 *   node scripts/feat2_e2e.mjs            # run, print a summary, exit non-zero on failure
 *   node scripts/feat2_e2e.mjs --keep     # keep the local database behind for a look
 *
 * Nothing here touches the owner's GitHub account: the OAuth stand-in is a local server.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, journal, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { feat2SeedSql, FIXTURE, FIXTURE_POD, FIXTURE_REPO } from "../fixtures/feat2-seed.mjs";
import { assertSeedValid } from "../fixtures/seed-check.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-2");
const KEEP = process.argv.includes("--keep");

// The lane's own port block: 8850-8869 and CDP 9450-9469, clear of every other lane.
const APP_PORT = Number(process.env.FEAT2_PORT ?? 8860);
const CDP_PORT = Number(process.env.FEAT2_CDP_PORT ?? 9460);

const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

/* --------------------------------------------------------------------------- */
/* Stand-in GitHub, for sign-in                                                 */
/* --------------------------------------------------------------------------- */

function fakeGitHub() {
  return standInGitHub({ identity: FIXTURE, token: "gho_local_feat2_token" });
}

/* --------------------------------------------------------------------------- */
/* Boot                                                                         */
/* --------------------------------------------------------------------------- */

async function startApp(options) {
  await assertPortFree(APP_PORT);
  const instanceUrl = `http://127.0.0.1:${APP_PORT}`;
  const seededAt = new Date().toISOString();
  const seedText = feat2SeedSql(seededAt);
  // A14: a fixture that breaks the schema's or the API's own rules stops the run here, before a
  // browser opens, instead of being repeated faithfully by every page.
  assertSeedValid(seedText, "feature lane 2", { now: seededAt });
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-feat2-db-", seedText });

  const worker = await startWorker({
    root: ROOT,
    port: APP_PORT,
    persistTo: persist,
    vars: [
      "ENVIRONMENT:development",
      `GITHUB_API_BASE:${options.githubBase}`,
      `GITHUB_OAUTH_BASE:${options.githubBase}`,
      "OAUTH_CLIENT_ID:local-test-client",
      "OAUTH_CLIENT_SECRET:local-test-secret",
      `INSTANCE_URL:${instanceUrl}`,
      `TOKEN_KEY_1:${TOKEN_KEY}`,
      `OWNER_GITHUB_ID:${FIXTURE.githubId}`,
    ],
  });
  return { child: worker.child, persist, childLog: worker.log };
}

/**
 * Click the button whose own text is exactly `label` (optionally within `within`).
 * @param {any} session
 * @param {string} label
 * @param {string} [within]
 * @returns {Promise<boolean>}
 */
async function clickButton(session, label, within = "body") {
  return Boolean(
    await session.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(within)}) ?? document.body;
      const button = [...root.querySelectorAll("button")].find((candidate) => candidate.textContent.trim() === ${JSON.stringify(label)});
      if (!button) return false;
      button.click();
      return true;
    })()`),
  );
}

/**
 * @param {any} session
 * @param {string} selector
 * @param {string} value
 * @returns {Promise<boolean>}
 */
async function setValue(session, selector, value) {
  return Boolean(
    await session.evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)});
      if (!field) return false;
      field.value = ${JSON.stringify(value)};
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`),
  );
}

const TEXT_HAS = (text) => `document.body.textContent.includes(${JSON.stringify(text)})`;

/* --------------------------------------------------------------------------- */
/* The run                                                                      */
/* --------------------------------------------------------------------------- */

async function main() {
  const github = await fakeGitHub();
  const githubBase = github.url;

  let app = null;
  let chrome = null;
  try {
    say(`Stand-in GitHub on ${githubBase}`);
    app = await startApp({ githubBase });
    say(`Worker on http://127.0.0.1:${APP_PORT} (wrangler dev, local D1)`);

    chrome = await launch({ port: CDP_PORT });
    const session = chrome.session;
    const base = `http://127.0.0.1:${APP_PORT}`;

    /* ---- sign in --------------------------------------------------------- */
    await session.goto(`${base}/`);
    await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
    // FEAT-T: the guided tour starts by itself on a device's first Overview visit, and it is a
    // deliberate overlay. This lane's journeys are about its own pages, so this device has
    // already seen it; the tour's own journey is scripts/featt_e2e.mjs.
    await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
    check(await session.evaluate('document.querySelector(".signin") === null'), "signing in through the real OAuth route lands on the dashboard");
    session.resetAudit();

    /* ---- the Reviews tab ------------------------------------------------- */
    await session.goto(`${base}/#/pods/reviews?pod=${FIXTURE_POD.id}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "the Reviews tab" });
    check(await session.evaluate(TEXT_HAS("Rocket Pod")), "the pod's Reviews tab is open");

    const listBefore = await session.fetchJson(`/api/v1/spaces/${FIXTURE_POD.id}/reviews`);
    check(listBefore.sharing === true, "the Reviews tab knows the member shares with the pod");
    check(listBefore.asked_of_you.total === 1, "the API offers one live request", String(listBefore.asked_of_you.total));
    // R1: the row carries the pull request, who asked and the status; the link out to GitHub, and
    // the note as text, are in the row's own opened part.
    check(
      await session.evaluate(`(() => {
        const row = document.querySelector(".rev-row");
        return row !== null && row.textContent.includes("#12") && row.textContent.includes("beta") && row.textContent.includes("Waiting");
      })()`),
      "the request draws as a row with its number, who asked and its status",
    );
    await session.evaluate('document.querySelector(".rev-row .rev-line")?.click()');
    await session.waitFor('document.querySelector(".rev-row.open .rev-detail") !== null', { label: "the opened row" });
    check(
      await session.evaluate(`document.querySelector('.rev-row.open a[href="https://github.com/acme/rocket/pull/12"]') !== null`),
      "the opened row links out to its pull request on GitHub",
    );
    check(await session.evaluate(`document.body.textContent.includes("Mostly the error path")`), "the note is shown as text");
    check((await clickButton(session, "Take it")) === true, "the request offers Take it");
    // The row's own action, not the words "Finished and closed" in a section heading.
    await session.waitFor('[...document.querySelectorAll(".rev-quick button")].some((button) => button.textContent.trim() === "Finish")', {
      label: "the taken request's actions",
      timeout: 12_000,
    });

    const listTaken = await session.fetchJson(`/api/v1/spaces/${FIXTURE_POD.id}/reviews`);
    check(listTaken.asked_of_you.rows[0].state === "taken", "the API records the take");
    check(listTaken.asked_of_you.rows[0].taken_by_you === true, "the tab marks it as yours to finish");

    /* ---- finish it through the form -------------------------------------- */
    check((await clickButton(session, "Finish")) === true, "the taker can finish it");
    await session.waitFor('document.querySelector("textarea[data-field=outcome]") !== null', { label: "the finish form" });
    await setValue(session, "textarea[data-field=outcome]", "One blocking comment on the lock path; addressed.");
    check((await clickButton(session, "Mark as reviewed · +3 credits")) === true, "the finish form saves");
    await session.waitFor(`fetch("/api/v1/spaces/${FIXTURE_POD.id}/reviews").then((r) => r.json()).then((b) => b.asked_of_you.total === 0)`, {
      label: "the finished request leaving the list",
      timeout: 12_000,
    });
    const listDone = await session.fetchJson(`/api/v1/spaces/${FIXTURE_POD.id}/reviews`);
    check(listDone.asked_of_you.total === 0, "a finished request is no longer offered");
    check(listDone.you_asked.rows.length === 0, "the requester's own list did not absorb it");

    /* ---- ask, then take it back, through the drawer ---------------------- */
    await session.goto(`${base}/#/prs/waiting`);
    await session.waitFor('document.querySelector(\'button[data-open="pr-alpha-feat2"]\') !== null', {
      label: "the pull request list",
    });
    await session.evaluate('document.querySelector(\'button[data-open="pr-alpha-feat2"]\').click()');
    await session.waitFor(TEXT_HAS("Ask my pod to review"), { label: "the drawer's ask action" });
    check((await clickButton(session, "Ask my pod to review")) === true, "the drawer offers Ask my pod to review");
    await session.waitFor('document.querySelector("#review-pod") !== null', { label: "the ask form" });
    await setValue(session, "#review-pod", FIXTURE_POD.id);
    await setValue(session, "#review-note", "Please check the retry math.");
    check((await clickButton(session, "Ask", "aside[role=dialog]")) === true, "the ask form submits");
    await session.waitFor(
      `fetch("/api/v1/spaces/${FIXTURE_POD.id}/reviews").then((r) => r.json()).then((b) => b.you_asked.rows.length === 1)`,
      { label: "the new request", timeout: 12_000 },
    );
    const asked = await session.fetchJson(`/api/v1/spaces/${FIXTURE_POD.id}/reviews`);
    check(asked.you_asked.rows[0].state === "open", "the new request is waiting for a reviewer");
    check(asked.you_asked.rows[0].note === "Please check the retry math.", "the note is stored as written");
    check(asked.you_asked.rows[0].can_withdraw === true, "the requester can take it back");

    await session.goto(`${base}/#/pods/reviews?pod=${FIXTURE_POD.id}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-row") !== null', { label: "the request in the member's own list" });
    await session.evaluate('document.querySelector(".rev-row .rev-line")?.click()');
    await session.waitFor('document.querySelector(".rev-row.open .rev-detail") !== null', { label: "the member's own request, opened" });
    check((await clickButton(session, "Take it back")) === true, "the requester can take it back");
    await session.waitFor(
      `fetch("/api/v1/spaces/${FIXTURE_POD.id}/reviews").then((r) => r.json()).then((b) => b.you_asked.rows.length === 1 && b.you_asked.rows[0].state === "withdrawn")`,
      { label: "the withdrawal", timeout: 12_000 },
    );
    const withdrawn = await session.fetchJson(`/api/v1/spaces/${FIXTURE_POD.id}/reviews`);
    check(withdrawn.you_asked.rows[0].state === "withdrawn", "the API records the withdrawal");

    /* ---- every theme, both modes, three widths --------------------------- */
    say("");
    say("Themes, modes and widths");
    for (const variant of ["riso", "ember", "tide"]) {
      for (const mode of ["light", "dark"]) {
        // The choice is the account's (D21), so it is made through the route the theme picker
        // calls, not by writing localStorage behind the product's back.
        await session.evaluate(`fetch("/api/v1/me/appearance", {
          method: "PUT",
          headers: { "content-type": "application/json", origin: location.origin },
          body: JSON.stringify({ variant: ${JSON.stringify(variant)}, mode: ${JSON.stringify(mode)} }),
          credentials: "same-origin",
        }).then((r) => r.status)`);
        await session.goto(`${base}/#/pods/reviews?pod=${FIXTURE_POD.id}`);
        await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: `${variant}/${mode}: the Reviews tab` });
        const state = JSON.parse(
          String(
            await session.evaluate(`(() => {
              const html = document.documentElement;
              const rows = document.querySelectorAll("#main .rev-row").length;
              // FEAT-R: a finished or expired request of the member's own now sits in "Finished and
              // closed", which starts folded. The rule this holds is that the member's own request
              // is on the tab in every look, so it is counted where it lives rather than by rows on
              // screen.
              const past = [...document.querySelectorAll(".rev-section-head")].find((node) => node.dataset.section === "past");
              const pastCount = Number(past?.querySelector(".rev-count")?.textContent ?? 0);
              const small = [...document.querySelectorAll("#main *")].filter((node) => {
                const size = parseFloat(getComputedStyle(node).fontSize);
                return node.textContent.trim() !== "" && node.children.length === 0 && size < 11;
              }).length;
              return JSON.stringify({
                variant: html.getAttribute("data-variant"),
                mode: html.getAttribute("data-theme"),
                text: document.querySelector("#main")?.textContent ?? "",
                rows,
                pastCount,
                small,
              });
            })()`),
          ),
        );
        check(state.variant === variant && state.mode === mode, `${variant}/${mode}: the theme and mode are the ones chosen`);
        check(state.text.includes("At a glance") && state.text.includes("Your requests"), `${variant}/${mode}: the card and the list render`);
        check(state.rows + state.pastCount >= 1, `${variant}/${mode}: the member's own request renders`, `${state.rows} + ${state.pastCount}`);
        check(state.small === 0, `${variant}/${mode}: no text under 11px`, String(state.small));

        for (const width of [1440, 1280, 390]) {
          await session.resize(width, 900);
          await sleep(120);
          const fit = JSON.parse(
            String(await session.evaluate("JSON.stringify({ sideways: document.documentElement.scrollWidth > window.innerWidth + 1 })")),
          );
          check(fit.sideways === false, `${variant}/${mode} at ${width}: no sideways scroll`);
        }
        await session.resize(1440, 900);

        // The console and the network, in this look: a defect one theme triggers must not be
        // averaged away by the looks that are clean.
        const lookAudit = session.audit();
        check(lookAudit.console.length === 0, `${variant}/${mode}: no console errors`, lookAudit.console.map((entry) => `${entry.level}: ${entry.text}`).join(" | "));
        check(lookAudit.offOrigin.length === 0, `${variant}/${mode}: no request left the origin`, lookAudit.offOrigin.map((entry) => entry.url).join(" | "));
        check(lookAudit.failed.length === 0, `${variant}/${mode}: no failed request`, lookAudit.failed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`).join(" | "));
        session.resetAudit();
      }
    }

    /* ---- the audit ------------------------------------------------------- */
    say("");
    say("Console and network");
    const audit = session.audit();
    check(audit.console.length === 0, "no console errors", audit.console.map((entry) => `${entry.level}: ${entry.text}`).join(" | "));
    check(audit.offOrigin.length === 0, "no request left the origin", audit.offOrigin.map((entry) => entry.url).join(" | "));
    check(audit.failed.length === 0, "no failed request", audit.failed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`).join(" | "));

    mkdirSync(EVIDENCE, { recursive: true });
    await session.screenshot(join(EVIDENCE, "reviews-tab-1440.png"));
    say("      screenshot: docs/evidence/FEAT-2/reviews-tab-1440.png");
  } finally {
    if (chrome !== null) await chrome.close();
    if (app !== null) {
      killWorker(app.child);
      if (!KEEP) rmSync(app.persist, { recursive: true, force: true });
    }
    github.close();
  }

  mkdirSync(EVIDENCE, { recursive: true });
  const summary = [
    "The feature-lane-2 browser run (FEAT-2: pod review requests).",
    "Chrome headless, a real Worker under wrangler dev, a real local D1, and a stand-in GitHub",
    "over a socket. Nothing left this machine.",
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
