#!/usr/bin/env node
/**
 * Round T2's browser run: everything findable, everything explained.
 *
 * Two real browsers' worth of proof over a real Worker and a real local D1:
 *
 *   - a member with nothing at all - the owner's own situation: no pod, no pull requests, no
 *     alerts - walks the WHOLE tour at 1440 and at 390, in Riso dark, with a screenshot of every
 *     step; every step points at a real element, says its own fallback where its element is
 *     missing, and never offers a try-it whose control cannot act;
 *   - a member in a pod walks the same tour and every step highlights its own element, including
 *     the pod's leaderboard, rotation, reviews and credits tabs;
 *   - Pods is in the menu with no pod, the four explainer cards are on the page with their
 *     examples labelled, and every pod tab opens with one sentence saying what it is;
 *   - How it works opens from the menu, from Settings and from the tour's last step, carries its
 *     thirteen sections, and states the numbers the code uses;
 *   - a clean device - no account, no storage - opens Riso in dark mode.
 *
 *   node scripts/featt2_e2e.mjs              # the whole run
 *   node scripts/featt2_e2e.mjs --keep       # keep the local databases behind for a look
 *   FEATT2_ONLY=tour node scripts/featt2_e2e.mjs   # one part (used while working on a defect)
 *
 * Nothing here touches a real GitHub account: the OAuth stand-in is a local server.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import {
  assertPortFree,
  freshTokenKey,
  journal,
  killWorker,
  seededDatabase,
  standInGitHub,
  startWorker,
} from "./lib/browser-harness.mjs";
import { FEATT_FIXTURE, FEATT_NEWCOMER, feattFirstTimeSeedSql, feattSeedSql } from "../fixtures/featt-seed.mjs";
import { assertSeedValid } from "../fixtures/seed-check.mjs";
import { HOW_FACTS, HOW_ORDER, HOW_TOPICS, howTopic, topicStrings } from "../public/app/howFacts.js";
import { TOURS } from "../public/app/tourSteps.js";
// The pod's own tab list, so the journey below cannot drift from the strip it walks.
import { POD_TABS as POD_TAB_ENTRIES } from "../public/app/pages/pods.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-T2");
const KEEP = process.argv.includes("--keep");
const ONLY = process.env.FEATT2_ONLY ?? "";

// This round's own port block, clear of every other run (8790 verify, 8850-8869 lane B,
// 8860 FEAT-2, 8872-8873 / 9472 round T, 8900-8919 lane C).
const APP_PORT = Number(process.env.FEATT2_PORT ?? 8882);
const SECOND_PORT = Number(process.env.FEATT2_SECOND_PORT ?? 8883);
const CDP_PORT = Number(process.env.FEATT2_CDP_PORT ?? 9482);

const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

/** The pod's tabs, in the order the strip draws them. */
const POD_TABS = POD_TAB_ENTRIES.map((tab) => tab.key);

/* --------------------------------------------------------------------------- */
/* Boot                                                                        */
/* --------------------------------------------------------------------------- */

/**
 * @param {{ port: number, seedText: string, githubBase: string, identity: { githubId: string, login: string } }} options
 */
async function startApp(options) {
  await assertPortFree(options.port);
  const instanceUrl = `http://127.0.0.1:${options.port}`;
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-featt2-db-", seedText: options.seedText });
  const worker = await startWorker({
    root: ROOT,
    port: options.port,
    persistTo: persist,
    vars: [
      "ENVIRONMENT:development",
      `GITHUB_API_BASE:${options.githubBase}`,
      `GITHUB_OAUTH_BASE:${options.githubBase}`,
      "OAUTH_CLIENT_ID:local-test-client",
      "OAUTH_CLIENT_SECRET:local-test-secret",
      `INSTANCE_URL:${instanceUrl}`,
      `TOKEN_KEY_1:${TOKEN_KEY}`,
      `OWNER_GITHUB_ID:${options.identity.githubId}`,
    ],
  });
  return { child: worker.child, persist, url: instanceUrl };
}

/**
 * @param {any} session
 * @param {string} base
 */
async function signIn(session, base) {
  await session.goto(`${base}/`);
  await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "the dashboard after sign-in" });
}

/**
 * @param {any} session
 * @param {string} selector
 * @returns {Promise<boolean>}
 */
async function click(session, selector) {
  return Boolean(
    await session.evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return false;
      node.click();
      return true;
    })()`),
  );
}

const TOUR_PROBE = `JSON.stringify((() => {
  const box = document.querySelector("#tour .tour-box");
  const spot = document.querySelector("#tour .tour-spot");
  if (box === null || spot === null) return { open: false };
  const b = box.getBoundingClientRect();
  const s = spot.getBoundingClientRect();
  const selector = box.getAttribute("data-tour-target");
  const target = selector === null ? null : document.querySelector(selector);
  const t = target === null ? null : target.getBoundingClientRect();
  const overlaps = (a, c) => a.left < c.right - 0.5 && a.right > c.left + 0.5 && a.top < c.bottom - 0.5 && a.bottom > c.top + 0.5;
  const tryLine = box.querySelector(".tour-try");
  const tryShown = tryLine !== null && tryLine.hidden === false;
  const control = tryShown ? document.querySelector(tryLine.getAttribute("data-tour-try")) : null;
  return {
    open: true,
    id: box.getAttribute("data-tour-id"),
    step: Number(box.getAttribute("data-tour-step")),
    page: box.getAttribute("data-tour-page"),
    dataPage: document.getElementById("main").dataset.page,
    hash: location.hash,
    selector,
    fallback: box.getAttribute("data-tour-fallback") === "true",
    count: box.querySelector(".tour-count") === null ? null : box.querySelector(".tour-count").textContent,
    text: box.querySelector(".tour-text") === null ? null : box.querySelector(".tour-text").textContent,
    progress: box.querySelector(".tour-bar") === null ? null : box.querySelector(".tour-bar").getAttribute("aria-valuenow"),
    tryText: tryShown ? tryLine.textContent : null,
    tryControl: tryShown ? tryLine.getAttribute("data-tour-try") : null,
    tryControlState: tryShown ? (control === null ? "absent" : control.disabled === true ? "disabled" : "live") : null,
    link: box.querySelector(".tour-go") === null || box.querySelector(".tour-go").hidden ? null : box.querySelector(".tour-go").textContent,
    linkHref: box.querySelector(".tour-go") === null || box.querySelector(".tour-go").hidden ? null : box.querySelector(".tour-go").getAttribute("data-tour-link"),
    linkShown: box.querySelector(".tour-go") !== null && box.querySelector(".tour-go").getClientRects().length > 0,
    targetFound: t !== null,
    spotInsideTarget: t !== null && s.left >= t.left - 9 && s.right <= t.right + 9 && s.top >= t.top - 9 && s.bottom <= t.bottom + 9,
    boxCoversSpot: overlaps(b, s),
    spotHeight: s.height,
    buttons: [...box.querySelectorAll("button")].map((node) => node.textContent.trim()),
    bottomGap: window.innerHeight - b.bottom,
    // The menu never hides an entry off the side of the screen (owner, 2026-12-14: Tour was off-screen at 390).
    menuOverflow: (() => { const side = document.querySelector(".side"); return side ? side.scrollWidth - side.clientWidth : 0; })(),
    menuCollisions: (() => { const r = [...document.querySelectorAll("#nav a")].map((n) => n.getBoundingClientRect()); let c = 0; for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) { const x = r[i], y = r[j]; if (x.left < y.right - 1 && y.left < x.right - 1 && x.top < y.bottom - 1 && y.top < x.bottom - 1) c++; } return c; })(),
    menuCurrentMarked: (() => { const n = document.querySelector("#nav a[aria-current=page]"); if (!n) return true; const ind = document.querySelector("#nav > .fx-ind"); if (ind && getComputedStyle(ind).display !== "none") return true; const bg = getComputedStyle(n).backgroundColor; return bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent"; })(),
    menuHidden: [...document.querySelectorAll(".side a, .side button")].filter((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && (r.left < 0 || r.right > window.innerWidth); }).map((n) => n.textContent.trim()),
  };
})())`;

/**
 * @param {any} session
 * @returns {Promise<any>}
 */
async function tourState(session) {
  return JSON.parse(String(await session.evaluate(TOUR_PROBE)));
}

/**
 * Walk one step: wait for it, wait for the spotlight to come to rest, and read the box.
 * @param {any} session
 * @param {number} index
 * @param {string} where
 * @returns {Promise<any>}
 */
async function stepTo(session, index, where) {
  await session.waitFor(`document.querySelector('#tour .tour-box')?.getAttribute('data-tour-step') === '${index}'`, {
    label: `${where}: step ${index + 1} arriving`,
    timeout: 15_000,
  });
  // The spotlight is measured again after the page settles (arrival, fonts, late rows), so the
  // check waits for it to stop moving rather than reading one early frame; a late shift (the
  // side panel's nav redraw, a font) can land just after the first settle, so it reads again.
  let settled = false;
  let state = await tourState(session);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    settled = await session
      .waitFor(
        `(() => {
          const spot = document.querySelector("#tour .tour-spot");
          const box = document.querySelector("#tour .tour-box");
          if (spot === null || box === null) return false;
          const target = document.querySelector(box.getAttribute("data-tour-target"));
          if (target === null) return false;
          const s = spot.getBoundingClientRect();
          const t = target.getBoundingClientRect();
          const b = box.getBoundingClientRect();
          const inside = s.left >= t.left - 9 && s.right <= t.right + 9 && s.top >= t.top - 9 && s.bottom <= t.bottom + 9;
          const clear = s.bottom <= b.top - 1;
          return s.height > 8 && (inside || clear);
        })()`,
        { label: `${where}: the spotlight settling`, timeout: 4000 },
      )
      .catch(() => false);
    await sleep(140);
    state = await tourState(session);
    if (settled !== false && state.spotInsideTarget === true) break;
  }
  check(settled !== false, `${where}: the spotlight comes to rest on or above its element`);
  return state;
}


/**
 * The six looks, over one page: the new surfaces must not break a theme. Each look is set through
 * the appearance route (the account's own choice, as Settings writes it), the page is opened
 * again, and the cards are checked for clipping and sideways scroll.
 * @param {any} session
 * @param {string} base
 * @param {string} hash
 * @param {string} selector  the cards to measure
 * @param {string} where
 */
async function checkLooks(session, base, hash, selector, where) {
  for (const variant of ["riso", "ember", "tide"]) {
    for (const mode of ["light", "dark"]) {
      const status = await session.evaluate(`fetch("/api/v1/me/appearance", {
        method: "PUT",
        headers: { "content-type": "application/json", origin: location.origin },
        body: JSON.stringify({ variant: "${variant}", mode: "${mode}" }),
        credentials: "same-origin",
      }).then((r) => r.status)`);
      check(String(status) === "200", `${where}: the ${variant}/${mode} choice is accepted`, String(status));
      await session.goto(`${base}/${hash}`);
      await sleep(260);
      const state = JSON.parse(
        String(
          await session.evaluate(`JSON.stringify((() => {
            const cards = [...document.querySelectorAll(${JSON.stringify(selector)})];
            const clipped = cards.filter((card) => card.scrollWidth - card.clientWidth > 1 || card.scrollHeight - card.clientHeight > 1);
            return {
              cards: cards.length,
              clipped: clipped.length,
              overflow: document.documentElement.scrollWidth - window.innerWidth,
              variant: document.documentElement.dataset.variant,
              mode: document.documentElement.dataset.theme,
            };
          })())`),
        ),
      );
      check(state.variant === variant && state.mode === mode, `${where}: ${variant}/${mode} is the look in force`, `${state.variant}/${state.mode}`);
      check(state.cards >= 1, `${where}: the cards are drawn in ${variant}/${mode}`, String(state.cards));
      check(state.clipped === 0, `${where}: no card clips its own content in ${variant}/${mode}`, String(state.clipped));
      check(state.overflow <= 1, `${where}: ${variant}/${mode} does not scroll sideways`, String(state.overflow));
      if (variant !== "riso" || mode !== "dark") {
        await session.resize(390, 900);
        await sleep(160);
        const narrow = await session.evaluate('document.documentElement.scrollWidth - window.innerWidth');
        check(narrow <= 1, `${where}: ${variant}/${mode} does not scroll sideways at 390`, String(narrow));
        await session.resize(1440, 900);
      }
    }
  }
}

/* --------------------------------------------------------------------------- */
/* 1. A member with nothing: the whole tour, screenshotted                     */
/* --------------------------------------------------------------------------- */

/**
 * @param {any} session
 * @param {string} base
 */
async function newcomerTour(session, base) {
  say("");
  say("A brand-new member walks Getting started, in Riso dark, at 1440 and at 390");

  const tour = TOURS.find((t) => t.id === "start");
  for (const width of [1440, 390]) {
    await session.resize(width, 900);
    await session.evaluate('localStorage.removeItem("ossledger.tour"); localStorage.removeItem("ossledger.tour.start")');
    if (width === 1440) {
      await session.goto(`${base}/#/overview`);
      await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "the tour starting by itself at 1440", timeout: 15_000 });
    } else {
      await session.goto(`${base}/#/how`);
      await session.waitFor('document.querySelector(\'[data-tour-start="start"]\') !== null', { label: "the picker" });
      await click(session, '[data-tour-start="start"]');
      await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "the tour from the picker at 390", timeout: 15_000 });
    }
    const look = await session.evaluate('document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme');
    check(look === "riso/dark", `${width}: the tour opens on the owner's new default look`, look);
    await session.waitFor('document.querySelector("#tour .tour-box")?.getAttribute("data-tour-id") === "start"', { label: `${width}: the box names its tour`, timeout: 8000 });
    check((await tourState(session)).id === "start", `${width}: the first-visit tour is Getting started`);

    for (let index = 0; index < tour.steps.length; index += 1) {
      const step = tour.steps[index];
      const where = `${width}, step ${index + 1} of ${tour.steps.length} (${step.id})`;
      const state = await stepTo(session, index, where);
      check(state.count === `Step ${index + 1} of ${tour.steps.length}`, `${where}: the counter says where the reader is`);
      check(state.progress === String(Math.round(((index + 1) / tour.steps.length) * 100)), `${where}: the progress bar matches the step`, String(state.progress));
      check(state.targetFound === true, `${where}: something real is highlighted`, String(state.selector));
      check(state.boxCoversSpot === false, `${where}: the box never covers what it points at`);
      check(state.spotHeight > 8, `${where}: the spotlight has a height`, String(Math.round(state.spotHeight)));
      if (width === 390) check(state.bottomGap <= 26, `${where}: at 390 the box sits at the bottom`, String(Math.round(state.bottomGap)));
      check(state.menuCollisions === 0, `${where}: no two menu entries overlap`, String(state.menuCollisions));
      check(state.menuCurrentMarked === true, `${where}: the current page is marked in the menu`);
      check(state.menuOverflow <= 0 && state.menuHidden.length === 0, `${where}: every menu entry and button is on screen`, `${state.menuOverflow}px; ${state.menuHidden.join(", ")}`);
      if (index > 0) check(state.dataPage === state.page, `${where}: the page drawn is the step's page`, String(state.dataPage));
      const expected = state.fallback ? step.fallback : step.text;
      check(state.text === expected, `${where}: the box says the step's own words`);
      if (state.fallback) check(step.fallbackSelector === undefined || state.selector === step.fallbackSelector, `${where}: the fallback points where the step says`);
      if (step.link === undefined) check(state.linkShown === false, `${where}: no empty "read more" button is drawn`);
      if (state.tryText !== null) check(state.tryControlState === "live", `${where}: no try-it names a control that cannot act`, String(state.tryControlState));
      if (state.fallback) check(state.tryText === null, `${where}: no try-it for something that is not there`);
      check(state.buttons.includes("Back") && state.buttons.includes("Skip tour"), `${where}: Back and Skip tour are there`, state.buttons.join(" / "));
      mkdirSync(EVIDENCE, { recursive: true });
      await session.screenshot(join(EVIDENCE, `step-${String(index + 1).padStart(2, "0")}-${step.id}-${width}.png`));
      if (index < tour.steps.length - 1) await click(session, ".tour-next");
    }
    const last = await tourState(session);
    check(last.link !== null && last.linkHref === "#/how", `${width}: the last step links to How it works`, String(last.linkHref));
    if (width === 1440) {
      await click(session, ".tour-go");
      await session.waitFor('document.querySelector("#tour") === null', { label: "the tour closing on its own link" });
      await session.waitFor('location.hash === "#/how" && document.querySelector("#main .ph h1") !== null && document.querySelector("#main .ph h1").textContent === "How it works"', { label: "How it works opening from the tour's last step" });
      check(true, "the tour's last step opens How it works");
      check(Boolean(await session.evaluate('localStorage.getItem("ossledger.tour.start") === "done"')), "taking the link counts as finishing Getting started");
    } else {
      await click(session, ".tour-next");
      await session.waitFor('document.querySelector("#tour") === null', { label: "the tour finishing at 390" });
    }
  }
  await session.resize(1440, 900);
}

/* --------------------------------------------------------------------------- */
/* 2. The Pods page without a pod                                             */
/* --------------------------------------------------------------------------- */

/**
 * @param {any} session
 * @param {string} base
 */
async function podsWithoutPod(session, base) {
  say("");
  say("Pods is in the menu with no pod, and the page explains the four features");

  await session.goto(`${base}/#/overview`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "Overview" });
  const nav = JSON.parse(
    String(
      await session.evaluate(`JSON.stringify({
        labels: [...document.querySelectorAll("#nav a")].map((a) => a.textContent.trim()),
        pods: [...document.querySelectorAll("#nav a")].some((a) => (a.getAttribute("href") ?? "") === "#/pods"),
        how: [...document.querySelectorAll(".side-foot .side-how")].some((a) => (a.getAttribute("href") ?? "") === "#/how"),
      })`),
    ),
  );
  check(nav.pods === true, "Pods is in the menu for a member with no pod", nav.labels.join(" / "));
  check(nav.how === true, "How it works is in the footer of the side panel", nav.labels.join(" / "));
  check(
    nav.labels.indexOf("Pods") === nav.labels.indexOf("Find work") + 1,
    "Pods sits straight after Find work",
    nav.labels.join(" / "),
  );

  // The Overview card points a member without a pod at the Pods page.
  const mine = JSON.parse(
    String(
      await session.evaluate(`JSON.stringify({
        card: document.querySelector('[data-tour="overview-pod"]') !== null,
        href: document.querySelector('[data-tour="overview-pod"] a')?.getAttribute("href") ?? null,
        text: document.querySelector('[data-tour="overview-pod"]')?.textContent ?? "",
      })`),
    ),
  );
  check(mine.card === true, "Overview has a Your pod card");
  check(mine.href === "#/pods", "a member with no pod is sent to the Pods page", String(mine.href));
  check(/not in a pod/i.test(String(mine.text)), "the card says the member is not in a pod yet");

  await click(session, '#nav a[href="#/pods"]');
  await session.waitFor('document.querySelector("#main [data-tour=\\"pod-explainer\\"]") !== null', { label: "the Pods page with no pod" });

  const page = JSON.parse(
    String(
      await session.evaluate(`JSON.stringify({
        head: document.querySelector("#main .ph h1").textContent,
        cards: [...document.querySelectorAll('#main [data-tour="pod-explainer"] [data-feature]')].map((card) => ({
          feature: card.getAttribute("data-feature"),
          title: card.querySelector("h3")?.textContent ?? "",
          body: card.querySelector("p")?.textContent ?? "",
          exampleLabel: card.querySelector(".example b")?.textContent ?? "",
          example: card.querySelector(".example")?.textContent ?? "",
        })),
        create: [...document.querySelectorAll("#main button")].some((b) => b.textContent === "Create a pod"),
        join: [...document.querySelectorAll("#main button")].some((b) => b.textContent === "Join with this code"),
        tabs: document.querySelectorAll("#main .tabs").length,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      })`),
    ),
  );
  check(page.head === "Pods", "the Pods page opens without a pod", String(page.head));
  check(page.cards.length === 4, "four feature cards are drawn", String(page.cards.length));
  for (const card of page.cards) {
    check(String(card.exampleLabel).trim() === "Example", `the ${card.feature} card labels its example`, card.exampleLabel);
    check(String(card.example).length > String(card.exampleLabel).length + 10, `the ${card.feature} card has an example`);
    check(String(card.body).length > 40, `the ${card.feature} card says what the feature is`);
  }
  check(
    page.cards.map((card) => card.feature).join(",") === "leaderboard,rotation,reviews,credits",
    "the cards are the owner's four, in order",
    page.cards.map((card) => card.feature).join(","),
  );
  check(page.create === true && page.join === true, "create-or-join is below the explanation");
  check(page.tabs === 0, "a member with no pod is not shown a tab strip they cannot use");
  check(page.overflow <= 1, "the page does not scroll sideways", String(page.overflow));
  mkdirSync(EVIDENCE, { recursive: true });
  await session.screenshot(join(EVIDENCE, "pods-no-pod-1440.png"));
  await session.resize(390, 900);
  await sleep(200);
  const narrow = await session.evaluate('document.documentElement.scrollWidth - window.innerWidth');
  check(narrow <= 1, "the Pods page without a pod does not scroll sideways at 390", String(narrow));
  await session.screenshot(join(EVIDENCE, "pods-no-pod-390.png"));
  await session.resize(1440, 900);

  await checkLooks(session, base, "#/pods", '#main [data-tour="pod-explainer"] [data-feature]', "the pod explainer cards");
  // Back to the owner's default after the looks, so the rest of the run sees it.
  await session.evaluate('fetch("/api/v1/me/appearance", { method: "PUT", headers: { "content-type": "application/json", origin: location.origin }, body: JSON.stringify({ variant: "riso", mode: "dark" }), credentials: "same-origin" }).then((r) => r.status)');
}

/* --------------------------------------------------------------------------- */
/* 3. How it works                                                            */
/* --------------------------------------------------------------------------- */

/**
 * @param {any} session
 * @param {string} base
 */
async function howItWorks(session, base) {
  say("");
  say("How it works: the reader, its picker, the topics and the numbers the code uses");

  await session.goto(`${base}/#/overview`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "Overview before How it works" });

  // From the side panel's footer.
  await click(session, '.side-foot .side-how');
  await session.waitFor('document.querySelector(\'[data-part="reader"]\') !== null', { label: "How it works from the footer" });

  const page = JSON.parse(
    String(
      await session.evaluate(`JSON.stringify({
        head: document.querySelector("#main .ph h1").textContent,
        picker: document.querySelectorAll("[data-tour-start]").length,
        topics: [...document.querySelectorAll(".hw-index-b")].map((b) => b.getAttribute("data-id")),
        groups: [...document.querySelectorAll(".hw-index-g")].map((g) => g.textContent),
        current: document.querySelector('[data-part="reader"]').getAttribute("data-topic"),
        title: document.querySelector(".hw-read-h")?.textContent ?? "",
        go: document.querySelector(".hw-go")?.getAttribute("href") ?? "",
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      })`),
    ),
  );
  check(page.head === "How it works", "the page names itself", String(page.head));
  check(page.picker === 4, "the tour picker draws four cards", String(page.picker));
  check(page.topics.length === HOW_TOPICS.length && page.topics.join(",") === HOW_ORDER.join(","), "the index lists the fifteen topics in order", String(page.topics.length));
  check(page.groups.length === 4, "the index is grouped in four", page.groups.join(" / "));
  check(page.current === "prs", "the reader opens on the first topic", String(page.current));
  check(page.go.startsWith("#/"), "the topic's Go to link is inside the app", page.go);
  check(page.overflow <= 1, "the page does not scroll sideways", String(page.overflow));

  // Every topic renders all seven parts and says its number and group.
  let seenText = "";
  for (const id of HOW_ORDER) {
    await click(session, `.hw-index-b[data-id="${id}"]`);
    await session.waitFor(`document.querySelector('[data-part="reader"]').getAttribute("data-topic") === "${id}"`, { label: `topic ${id}` });
    const part = JSON.parse(
      String(
        await session.evaluate(`JSON.stringify({
          no: document.querySelector(".hw-read-top .hint")?.textContent ?? "",
          eyebrow: document.querySelector(".hw-eyebrow")?.textContent ?? "",
          title: document.querySelector(".hw-read-h")?.textContent ?? "",
          lead: !!document.querySelector(".hw-lead"),
          facts: document.querySelectorAll(".hw-facts li").length,
          steps: document.querySelectorAll(".hw-steps li").length,
          example: !!document.querySelector(".hw-example"),
          pair: document.querySelectorAll(".hw-pair .hw-block, .hw-pair .hw-faq").length,
          text: document.querySelector('[data-part="reader"]').textContent,
        })`),
      ),
    );
    const topic = howTopic(id);
    check(part.no === `Topic ${HOW_ORDER.indexOf(id) + 1} of ${HOW_TOPICS.length}`, `topic ${id}: says Topic n of 15`, part.no);
    check(part.eyebrow.length > 2 && part.title.includes(topic.title), `topic ${id}: shows its group and title`);
    check(part.lead && part.facts >= 1 && part.steps >= 3 && part.example && part.pair === 2, `topic ${id}: renders all seven parts`, JSON.stringify(part));
    const expectedText = topicStrings(topic).join(" ");
    check(part.text.replace(/\s+/g, " ").includes(topic.lead(HOW_FACTS).slice(0, 40)), `topic ${id}: the card carries its own lead`, expectedText.slice(0, 30));
    seenText += ` ${part.text}`;
  }

  // Every number on the page is the code's own, read from the same facts module the page uses.
  for (const [name, value] of Object.entries(HOW_FACTS)) {
    const forms = Array.isArray(value) ? [value.join(" · "), value.join(",")] : [String(value), value.toLocaleString("en-GB")];
    check(forms.some((form) => seenText.includes(form)), `the page states ${name} the code uses`, String(value));
  }

  mkdirSync(EVIDENCE, { recursive: true });
  await session.screenshot(join(EVIDENCE, "how-it-works-1440.png"));

  await checkLooks(session, base, "#/how", '[data-part="reader"]', "How it works");
  await session.evaluate('fetch("/api/v1/me/appearance", { method: "PUT", headers: { "content-type": "application/json", origin: location.origin }, body: JSON.stringify({ variant: "riso", mode: "dark" }), credentials: "same-origin" }).then((r) => r.status)');
  await session.goto(`${base}/#/how`);

  // Settings: keeps a Tour entry that opens the picker on How it works.
  await session.goto(`${base}/#/settings`);
  await session.waitFor('document.querySelector("[data-open-tour-picker]") !== null', { label: "Settings" });
  const beside = JSON.parse(
    String(
      await session.evaluate(`JSON.stringify({
        how: [...document.querySelectorAll("#main .card[data-card=tour] a")].map((a) => a.getAttribute("href")),
        tour: document.querySelector("#main [data-open-tour-picker]")?.textContent ?? null,
      })`),
    ),
  );
  check(beside.tour !== null, "Settings keeps a Tour entry", String(beside.tour));
  check(beside.how.includes("#/how"), "How it works sits beside it in Settings", String(beside.how));
  await click(session, "#main [data-open-tour-picker]");
  await session.waitFor('document.querySelector(\'[data-part="reader"]\') !== null && location.hash === "#/how"', { label: "the picker from Settings" });
  check(true, "Settings opens the picker on How it works");

  // A topic's Go to link opens its page.
  await click(session, '.hw-index-b[data-id="credits"]');
  await session.waitFor('document.querySelector(".hw-go") !== null', { label: "the credits topic" });
  await click(session, ".hw-go");
  await session.waitFor('location.hash.startsWith("#/pods/credits") || location.hash.startsWith("#/pods")', { label: "a topic's link" });
  const linked = await session.evaluate('location.hash + " " + document.querySelector("#main .ph h1").textContent');
  check(String(linked).includes("#/pods"), "a topic's link opens the page it is about", String(linked));
}

/* --------------------------------------------------------------------------- */
/* 4. A member in a pod: the same tour, every tab reachable                    */
/* --------------------------------------------------------------------------- */

/**
 * @param {any} session
 * @param {string} base
 */
async function podMemberTour(session, base) {
  say("");
  say("A member in a pod: every tab reachable, and the tour points at each tab's own card");

  for (const tab of POD_TABS) {
    await session.goto(`${base}/#/pods/${tab}`);
    await session.waitFor(`document.getElementById("main").dataset.page === "pods" && location.hash === "#/pods/${tab}"`, {
      label: `the ${tab} tab`,
    });
    // FEAT-R: the Reviews tab reads for itself, so it draws its card a moment after the page lands
    // (that is what lets it say "loading", and then "that failed, try again"). The rule this check
    // holds - the tab draws its own content - is unchanged; it just waits for the content.
    await session.waitFor('document.querySelectorAll("#main section.card").length >= 1', {
      label: `the ${tab} tab's own content`,
      timeout: 10_000,
    });
    const state = JSON.parse(
      String(
        await session.evaluate(`JSON.stringify({
          lead: document.querySelector("#main .lead")?.textContent ?? null,
          tabs: [...document.querySelectorAll("#main .tabs a")].map((a) => a.textContent.trim()),
          cards: document.querySelectorAll("#main section.card").length,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        })`),
      ),
    );
    check(state.lead !== null && String(state.lead).length > 15, `${tab}: the tab opens with one sentence saying what it is`, String(state.lead));
    check(state.tabs.length === POD_TABS.length, `${tab}: every tab is in the strip`, state.tabs.join(" / "));
    check(state.cards >= 1, `${tab}: the tab draws its own content`, String(state.cards));
    check(state.overflow <= 1, `${tab}: the tab does not scroll sideways`, String(state.overflow));
  }

  await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector(\'[data-tour-start="pod"]\') !== null', { label: "the tour picker", timeout: 15_000 });
  await click(session, '[data-tour-start="pod"]');
  await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "the pod tour", timeout: 15_000 });
  const podTour = TOURS.find((t) => t.id === "pod");
  for (let index = 0; index < podTour.steps.length; index += 1) {
    const step = podTour.steps[index];
    const where = `pod member, step ${index + 1} (${step.id})`;
    const state = await stepTo(session, index, where);
    check(state.fallback === false, `${where}: the step points at its real element`, `${state.selector} on ${state.dataPage}`);
    if (step.tab !== undefined) {
      check(state.hash.startsWith(`#/pods/${step.tab}`), `${where}: the tour opened the "${step.tab}" tab`, state.hash);
    }
    if (index < podTour.steps.length - 1) await click(session, ".tour-next");
  }
  await click(session, ".tour-next");
  await session.waitFor('document.querySelector("#tour") === null', { label: "the pod member's tour finishing" });
}

/* --------------------------------------------------------------------------- */
/* 5. A clean device opens Riso dark                                          */
/* --------------------------------------------------------------------------- */

/**
 * @param {any} session
 * @param {string} base
 */
async function cleanDevice(session, base) {
  say("");
  say("A clean device: no account, no stored choice");
  await session.evaluate('localStorage.clear()');
  await session.send("Network.clearBrowserCookies");
  await session.goto(`${base}/`);
  await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page on a clean device" });
  const look = await session.evaluate(
    'document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme',
  );
  check(look === "riso/dark", "a clean device opens Riso in dark mode", look);
  await session.screenshot(join(EVIDENCE, "signed-out-riso-dark-1440.png"));
  // The signed-out page's own sign-in probe is a deliberate 401 on /api/v1/me; the run's audit is
  // reset past it, as the other rounds' runs do, so a real failure is not excused with it.
  session.resetAudit();
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "signed in again" });
  const signedIn = await session.evaluate(
    'document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme',
  );
  check(signedIn === "riso/dark", "and the member follows the same default", signedIn);
}

/* --------------------------------------------------------------------------- */
/* The run                                                                     */
/* --------------------------------------------------------------------------- */

/**
 * @param {{ port: number, seedText: string, identity: { githubId: string, login: string }, githubBase: string, label: string }} options
 * @param {(session: any, base: string) => Promise<void>} journey
 */
async function withApp(options, journey) {
  const app = await startApp(options);
  let chrome = null;
  try {
    say(`${options.label}: http://127.0.0.1:${options.port} (wrangler dev, local D1)`);
    chrome = await launch({ port: CDP_PORT });
    const session = chrome.session;
    await session.resize(1440, 900);
    await signIn(session, app.url);
    session.resetAudit();
    await journey(session, app.url);

    const audit = session.audit();
    check(audit.console.length === 0, `${options.label}: no console errors`, audit.console.map((entry) => `${entry.level}: ${entry.text}`).join(" | "));
    check(audit.offOrigin.length === 0, `${options.label}: no request left the origin`, audit.offOrigin.map((entry) => entry.url).join(" | "));
    check(audit.failed.length === 0, `${options.label}: no failed request`, audit.failed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`).join(" | "));
  } finally {
    if (chrome !== null) await chrome.close();
    killWorker(app.child);
    if (!KEEP) rmSync(app.persist, { recursive: true, force: true });
  }
}

async function main() {
  const github = await standInGitHub({ identity: FEATT_FIXTURE, token: "gho_featt2_local" });
  const newcomerGitHub = await standInGitHub({ identity: FEATT_NEWCOMER, token: "gho_featt2_new" });

  const seededAt = new Date().toISOString();
  const richSeed = feattSeedSql(seededAt);
  const newcomerSeed = feattFirstTimeSeedSql(seededAt);
  assertSeedValid(richSeed, "round T2", { now: seededAt });
  assertSeedValid(newcomerSeed, "round T2 newcomer", { now: seededAt });

  try {
    if (ONLY === "" || ONLY === "newcomer" || ONLY === "pods" || ONLY === "how") {
      await withApp(
        { port: SECOND_PORT, seedText: newcomerSeed, identity: FEATT_NEWCOMER, githubBase: newcomerGitHub.url, label: "A brand-new member" },
        async (session, base) => {
          // A member with nothing starts on Overview with the tour already open.
          await session.waitFor('document.querySelector("#tour .tour-box") !== null', {
            label: "the tour starting by itself",
            timeout: 15_000,
          });
          await click(session, ".tour-skip");
          await session.waitFor('document.querySelector("#tour") === null', { label: "the first tour skipped" });
          if (ONLY === "" || ONLY === "pods") await podsWithoutPod(session, base);
          if (ONLY === "" || ONLY === "how") await howItWorks(session, base);
          if (ONLY === "" || ONLY === "newcomer") await newcomerTour(session, base);
        },
      );
    }

    if (ONLY === "" || ONLY === "pod") {
      await withApp(
        { port: APP_PORT, seedText: richSeed, identity: FEATT_FIXTURE, githubBase: github.url, label: "A member in a pod" },
        async (session, base) => {
          await session.waitFor('document.querySelector("#tour .tour-box") !== null', {
            label: "the tour for the seeded member",
            timeout: 15_000,
          });
          await click(session, ".tour-skip");
          await session.waitFor('document.querySelector("#tour") === null', { label: "the seeded member's first tour skipped" });
          await podMemberTour(session, base);
          await cleanDevice(session, base);
        },
      );
    }
  } finally {
    github.close();
    newcomerGitHub.close();
  }

  mkdirSync(EVIDENCE, { recursive: true });
  const summary = [
    "Round T2's browser run: everything findable, everything explained.",
    "Chrome headless, a real Worker under wrangler dev, a real local D1, and a stand-in GitHub",
    "over a socket. Nothing left this machine.",
    "",
    ...lines,
    "",
    `${failures.length === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures.length})`}`,
    ...failures.map((failure) => `  - ${failure}`),
    "",
  ].join("\n");
  writeFileSync(join(EVIDENCE, `browser-run${ONLY === "" ? "" : `-${ONLY}`}.txt`), summary);

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("\nAll browser checks passed.");
}

await main();
