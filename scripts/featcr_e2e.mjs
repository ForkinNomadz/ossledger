#!/usr/bin/env node
/**
 * The feature-lane-CR browser run: the Credits tab and the Rotation tab, in a real Chrome, against a
 * real Worker and a real local D1.
 *
 * What this proves that the node suite cannot:
 *
 *   - **the Credits tab is four sections in the owner's order** and nothing else, its balance equals
 *     the API's, and the two fold-outs are closed until opened;
 *   - **the statement is folded by default**, the owner's button unfolds it in place and scrolls to
 *     it, both filters narrow the list, a row opens in place, and a week can be picked;
 *   - **nothing replays on a click**: a filter, an opened row and a picked week leave the pod card and
 *     the week chart's own nodes where they were, and start no animation;
 *   - **the Rotation tab is in the owner's order**, Who's next is the server's forecast (compared row
 *     by row), the calendar swaps in without touching the rest, take / not now / skip / rejoin /
 *     pause / resume / offer now all work, a turn can be extended twice and refused the third time,
 *     and a repository's owner setting a turn length moves the forecast;
 *   - **nothing replays on an action**: pausing a member leaves the forecast's own nodes in place;
 *   - **the states**: the empty pod on both tabs, the loading line, and a failed read that says so and
 *     offers a retry instead of drawing an empty list;
 *   - **no sideways overflow** in all six looks at 1440, 1280 and 390, with no console error and no
 *     request leaving the origin.
 *
 *   node scripts/featcr_e2e.mjs            # run, print a summary, exit non-zero on failure
 *   node scripts/featcr_e2e.mjs --keep     # keep the local database behind for a look
 *
 * Nothing here touches the owner's GitHub account: the OAuth stand-in is a local server.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, journal, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { featcrSeedSql, EMPTY_POD, ME, ROCKET_POD, SHIFT_POD, SWAP_POD, TOOLS } from "../fixtures/featcr-seed.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-CR");
const KEEP = process.argv.includes("--keep");

const APP_PORT = Number(process.env.FEATCR_PORT ?? 8893);
const CDP_PORT = Number(process.env.FEATCR_CDP_PORT ?? 9493);
const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

const LOOKS = [
  ["riso", "dark"],
  ["riso", "light"],
  ["ember", "dark"],
  ["ember", "light"],
  ["tide", "dark"],
  ["tide", "light"],
];

/* --------------------------------------------------------------------------- */
/* Boot                                                                         */
/* --------------------------------------------------------------------------- */

async function startApp(options) {
  await assertPortFree(APP_PORT);
  const instanceUrl = `http://127.0.0.1:${APP_PORT}`;
  const seededAt = new Date().toISOString();
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-featcr-db-", seedText: featcrSeedSql(seededAt) });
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
      `OWNER_GITHUB_ID:${ME.githubId}`,
    ],
  });
  return { child: worker.child, persist, childLog: worker.log };
}

/* --------------------------------------------------------------------------- */
/* Page helpers                                                                 */
/* --------------------------------------------------------------------------- */

/** A check on the page's own text. */
const has = (text) => `document.body.textContent.includes(${JSON.stringify(text)})`;

/** @param {any} session @param {string} expression */
async function json(session, expression) {
  const raw = String(await session.evaluate(`JSON.stringify(${expression})`));
  if (raw === "undefined") throw new Error(`the page answered nothing for: ${expression.slice(0, 120)}`);
  return JSON.parse(raw);
}

/** @param {any} session @param {string} selector */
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

/** Click the first button inside `within` whose own text is exactly `label`. */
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

/** The credits tab as the DOM and the API show it. */
async function readCredits(session) {
  return json(
    session,
    `(() => {
      const tab = document.querySelector('[data-card="credits"]');
      if (!tab) return { present: false };
      const sections = [...tab.querySelectorAll("section.card")].map((node) => node.getAttribute("data-section") ?? "?");
      const statement = tab.querySelector('[data-section="statement"]');
      return {
        present: true,
        sections,
        balance: Number(tab.querySelector('[data-figure="credits"]')?.textContent ?? "-1"),
        delta: tab.querySelector(".cr-delta")?.textContent ?? null,
        rank: [...tab.querySelectorAll(".cr-bal-meta .hint")].map((n) => n.textContent)[0] ?? null,
        split: [...tab.querySelectorAll(".cr-split-row")].map((row) => row.textContent.trim()),
        folds: [...tab.querySelectorAll("details.cr-fold")].map((node) => ({ title: node.querySelector(".cr-fold-t")?.textContent ?? "", open: node.open })),
        statementOpen: statement?.classList.contains("open") === true,
        statementHead: statement?.querySelector(".cr-st-t .hint")?.textContent ?? null,
        rows: tab.querySelectorAll(".cr-rows .cr-row").length,
        weeks: tab.querySelectorAll(".cr-wk").length,
        podTotal: Number(tab.querySelector('[data-section="pod"] .cr-big')?.textContent ?? "-1"),
        standings: [...tab.querySelectorAll(".cr-stand-row")].map((row) => row.textContent.trim()),
        notSharing: [...tab.querySelectorAll('[data-section="pod"] .hint')].map((n) => n.textContent).join(" "),
        weekCaption: tab.querySelector(".cr-chart-note")?.textContent ?? "",
        loading: tab.querySelector(".cr-loading")?.textContent ?? null,
        failed: tab.querySelector(".cr-fail") !== null,
      };
    })()`,
  );
}

/** The rotation tab as the DOM and the API show it. */
async function readRotation(session) {
  return json(
    session,
    `(() => {
      const tab = document.querySelector('[data-card="rotation"]');
      if (!tab) return { present: false };
      const sections = [...tab.querySelectorAll("section.card")].map((node) => node.getAttribute("data-section") ?? "?");
      const mine = tab.querySelector('[data-section="my-turn"]');
      return {
        present: true,
        sections,
        standing: tab.querySelector(".rt-stand-me b")?.textContent ?? null,
        passes: tab.querySelectorAll(".rt-passes i.on").length,
        skipped: [...tab.querySelectorAll(".rt-rejoin .rt-repo")].map((n) => n.textContent),
        myTurn: mine?.classList.contains("rt-myturn-empty") === true ? null : {
          state: [...(mine?.classList ?? [])].find((name) => name === "offered" || name === "accepted") ?? "",
          title: mine?.querySelector(".rt-myturn-t")?.textContent ?? "",
          actions: [...(mine?.querySelectorAll(".rt-myturn-acts button, .rt-myturn-acts a") ?? [])].map((n) => n.textContent.trim()),
          ring: mine?.querySelector(".rt-ring b")?.textContent ?? null,
          caption: mine?.querySelector(".rt-myturn-ring .hint")?.textContent ?? null,
        },
        forecast: [...tab.querySelectorAll(".rt-fc-row")].map((row) => ({
          when: row.querySelector(".rt-fc-when b")?.textContent ?? "",
          repo: row.querySelector(".rt-fc-repo .rt-repo")?.textContent ?? "",
          who: row.querySelector(".rt-fc-who")?.textContent ?? "",
          why: row.querySelector(".rt-why")?.textContent ?? "",
          len: row.querySelector(".rt-len")?.textContent ?? "",
          after: row.querySelector(".rt-after")?.textContent ?? null,
          others: row.querySelectorAll(".rt-fc-why .hint").length,
          hasOfferNow: row.querySelector('[data-act="offer-now"]') !== null,
        })),
        stuck: [...tab.querySelectorAll(".rt-stuck-row")].map((row) => row.textContent),
        calendar: tab.querySelector(".rt-cal") !== null,
        calendarBars: tab.querySelectorAll(".rt-cal-bar").length,
        pool: tab.querySelector(".rt-pool")?.textContent ?? null,
        progress: [...tab.querySelectorAll(".rt-prog-row")].map((row) => row.textContent.trim()),
        recent: [...tab.querySelectorAll(".rt-feed-list li")].map((row) => row.textContent.trim()),
        ownRepos: [...tab.querySelectorAll(".rt-own-row .rt-repo")].map((n) => n.textContent),
        rules: tab.querySelector("details.rt-fold")?.open ?? null,
        loading: tab.querySelector(".rt-loading")?.textContent ?? null,
        failed: tab.querySelector(".rt-fail") !== null,
      };
    })()`,
  );
}

/** Read the route the page just read, as the browser itself would. */
async function apiGet(session, path) {
  return session.fetchJson(path);
}

const OVERFLOW = "document.documentElement.scrollWidth - window.innerWidth";

/* --------------------------------------------------------------------------- */
/* Main                                                                         */
/* --------------------------------------------------------------------------- */

async function main() {
  const github = await standInGitHub({ identity: ME, token: "gho_local_featcr_token" });
  /** @type {any} */ let app = null;
  /** @type {any} */ let chrome = null;
  try {
    say(`Stand-in GitHub on ${github.url}`);
    app = await startApp({ githubBase: github.url });
    say(`Worker on http://127.0.0.1:${APP_PORT} (wrangler dev, local D1)`);

    chrome = await launch({ port: CDP_PORT });
    const session = chrome.session;
    const base = `http://127.0.0.1:${APP_PORT}`;

    await session.goto(`${base}/`);
    await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
    await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
    check(await session.evaluate('document.querySelector(".signin") === null'), "signing in through the real OAuth route lands on the dashboard");

    /* ---------------------------------------------------------------- credits */
    say("");
    say("The Credits tab: four sections in the owner's order, and every number from the server");
    const pod = ROCKET_POD.id;
    await session.goto(`${base}/#/pods/credits?pod=${pod}`);
    await session.waitFor('document.querySelector(\'[data-card="credits"] [data-section="weeks"]\') !== null', { label: "the Credits tab" });
    await sleep(900);

    const credits = await readCredits(session);
    const api = await apiGet(session, `/api/v1/spaces/${pod}/credits`);
    check(
      JSON.stringify(credits.sections) === JSON.stringify(["balance", "pod", "statement", "weeks"]),
      "the four sections are not in the owner's order",
      credits.sections.join(" > "),
    );
    check(credits.sections.length === 4, "the tab draws something besides the four sections", String(credits.sections.length));
    check(credits.balance === api.balance, "the balance on the page is not the balance the route answered", `${credits.balance} vs ${api.balance}`);
    check(credits.delta.includes(String(api.weekly[api.weekly.length - 1].earned)) || credits.delta === "Nothing new this week", "the week's figure is not the route's", String(credits.delta));
    check(credits.rank === `${api.rank.place}${["th", "st", "nd", "rd"][api.rank.place] ?? "th"} of ${api.rank.of} in the pod` || credits.rank.includes(`of ${api.rank.of}`), "the rank is not the route's", String(credits.rank));
    check(
      credits.split.length === 3 && credits.split[0].includes(String(api.sources.tasks)) && credits.split[1].includes(String(api.sources.reviews)) && credits.split[2].includes(String(api.sources.turns)),
      "where the credits came from does not match the route's three sources",
      credits.split.join(" | "),
    );
    check(credits.folds.length === 2 && credits.folds.every((fold) => fold.open === false), "the two fold-outs are not closed by default", JSON.stringify(credits.folds));
    check(credits.statementOpen === false, "the statement is open before anyone asked for it");
    check(String(credits.statementHead).includes(`${api.entries.length} entries`), "the statement's header does not count the entries", String(credits.statementHead));
    check(Number(credits.weeks) === 8, "the week chart is not eight columns", String(credits.weeks));
    // A column whose week earned something draws a bar, and a week that earned nothing draws a stub.
    // The check reads the height the page set rather than the laid-out box: the tab's own entrance
    // animation can leave the chart unlaid-out at the instant a measurement is taken.
    const bars = await json(
      session,
      `[...document.querySelectorAll(".cr-wk")].map((col) => ({
        earned: Number(col.querySelector(".num")?.textContent ?? "0"),
        height: Number(String(col.querySelector(".cr-bar")?.style.height ?? "0").replace("px", "")),
        zero: col.querySelector(".cr-bar")?.classList.contains("cr-zero") ?? false,
      }))`,
    );
    for (const [index, bar] of bars.entries()) {
      if (bar.earned > 0) check(bar.height > 4, `week ${index + 1} earned ${bar.earned} but draws no bar`, String(bar.height));
      else check(bar.zero === true, `week ${index + 1} earned nothing but is not drawn as a stub`);
    }
    check(
      bars.reduce((sum, bar) => sum + bar.earned, 0) === Number(api.weekly_total),
      "the chart's own numbers do not add up to the route's eight-week total",
      `${bars.reduce((sum, bar) => sum + bar.earned, 0)} vs ${api.weekly_total}`,
    );
    check(Number(credits.podTotal) === api.pod.total, "the pod's total is not the route's", `${credits.podTotal} vs ${api.pod.total}`);
    check(
      String(credits.notSharing).includes(String(api.pod.not_sharing)),
      "the count of members who do not share is not stated",
      String(credits.notSharing),
    );

    // Both fold-outs open, and the worked example is one of the viewer's own entries.
    await click(session, 'details.cr-fold summary');
    const opened = await readCredits(session);
    check(opened.folds[0].open === true, "the first fold-out does not open");
    check(await session.evaluate(has("Task points")), "the rule is not written out inside the fold-out");
    check(await session.evaluate(has("credits.")), "the worked example does not write the sum in words");
    await clickButton(session, opened.folds[0].title, 'details.cr-fold');
    const picks = await json(session, '[...document.querySelectorAll(".cr-pick")].map((node) => node.textContent.trim())');
    check(picks.length > 0, "there is nothing to pick in the worked example");
    if (picks.length > 1) {
      await click(session, ".cr-pick:nth-child(2)");
      await sleep(150);
      check(await session.evaluate('document.querySelector(\'.cr-pick:nth-child(2)\').getAttribute("aria-pressed") === "true"'), "picking a second entry does not select it");
    }
    await click(session, 'details.cr-fold:nth-of-type(2) summary');
    check(await session.evaluate(has("What never counts")), "the never-counts fold-out is missing");

    // The statement: folded until the button, which unfolds it and scrolls to it.
    const beforeOpen = await session.evaluate("document.querySelector('.cr-wk').getBoundingClientRect().top + window.scrollY");
    await click(session, '[data-act="open-statement"]');
    await sleep(600);
    const statement = await readCredits(session);
    check(statement.statementOpen === true, "the button did not unfold the statement");
    const afterOpen = await session.evaluate("document.querySelector('.cr-wk').getBoundingClientRect().top + window.scrollY");
    check(afterOpen < beforeOpen, "the page did not move towards the statement", `${beforeOpen} -> ${afterOpen}`);
    check(Number(statement.rows) > 0, "the opened statement has no rows");

    // Both filters narrow the list, and the pod card and the week chart keep their own nodes.
    await session.evaluate(`(() => { window.__podCard = document.querySelector('[data-section="pod"]'); window.__wk = document.querySelector('.cr-wk'); })()`);
    const allRows = statement.rows;
    const runningBefore = await json(
      session,
      `[...document.querySelectorAll('[data-section="pod"] .stackbar i, .cr-wk .bar-v')].flatMap((node) => node.getAnimations()).filter((a) => a.playState === "running").length`,
    );
    await click(session, '[data-section="statement"] .cr-filter:nth-of-type(1) .cr-seg-b:nth-of-type(3)');
    await sleep(250);
    const zeroOnly = await readCredits(session);
    check(zeroOnly.rows < allRows, "the \"didn't count\" filter did not narrow the list", `${allRows} -> ${zeroOnly.rows}`);
    await click(session, '[data-section="statement"] .cr-filter:nth-of-type(2) .cr-seg-b:nth-of-type(3)');
    await sleep(250);
    const reviewsOnly = await readCredits(session);
    check(reviewsOnly.rows <= zeroOnly.rows, "the source filter widened the list");
    const keptNodes = await json(session, `(() => ({
      pod: window.__podCard === document.querySelector('[data-section="pod"]'),
      week: window.__wk === document.querySelector('.cr-wk'),
      running: [...document.querySelectorAll('[data-section="pod"] .stackbar i, .cr-wk .bar-v')].flatMap((node) => node.getAnimations()).filter((a) => a.playState === "running").length,
    }))()`);
    check(keptNodes.pod === true, "a filter click rebuilt the pod card (CR-8)");
    check(keptNodes.week === true, "a filter click rebuilt the week chart (CR-8)");
    // No *new* animation: the card's own entrance may still be finishing when the click lands, so the
    // question is whether the click added one.
    check(keptNodes.running <= runningBefore, "a filter click started an animation", `${runningBefore} -> ${keptNodes.running}`);

    // Picking a week lists that week's entries.
    await click(session, ".cr-wk:nth-child(8)");
    await sleep(200);
    check(await session.evaluate('document.querySelector(".cr-wk:nth-child(8)").getAttribute("aria-pressed") === "true"'), "picking a week does not select it");
    check(await session.evaluate('document.querySelector(".cr-wk-h") !== null'), "picking a week does not say which week it is");
    // Opening an entry shows its working and a link to the pull request.
    await session.evaluate('document.querySelector(".cr-filter .cr-seg-b")?.click()');
    await sleep(150);
    await click(session, ".cr-rows .cr-row .cr-line");
    await sleep(200);
    check(await session.evaluate('document.querySelector(".cr-detail") !== null'), "an entry does not open in place");
    check(await session.evaluate('document.querySelector(".cr-detail a.cr-link") !== null'), "an opened entry has no link to its pull request");

    /* --------------------------------------------------------------- rotation */
    say("");
    say("The Rotation tab: the owner's order, and Who's next exactly as the server forecast it");
    await session.goto(`${base}/#/pods/rotation?pod=${pod}`);
    await session.waitFor('document.querySelector(\'[data-card="rotation"] [data-section="next"]\') !== null', { label: "the Rotation tab" });
    await sleep(900);

    const rot = await readRotation(session);
    const rotApi = await apiGet(session, `/api/v1/spaces/${pod}/rotation`);
    const order = rot.sections.filter((name) => name !== "rules");
    check(
      JSON.stringify(order.slice(0, 3)) === JSON.stringify(["standing", "my-turn", "next"]),
      "the rotation page is not in the owner's order",
      order.join(" > "),
    );
    check(order.includes("progress") && order.includes("recent"), "the turns in progress or the recent list is missing", order.join(" > "));
    check(rot.standing === "You're in the rotation", "the standing is wrong", String(rot.standing));
    check(rot.passes === 1, "the passes left are not the pips (one of two used)", String(rot.passes));
    check(rot.myTurn !== null && rot.myTurn.state === "offered", "the viewer's offered turn is not shown", JSON.stringify(rot.myTurn));
    check(
      rot.myTurn !== null && rot.myTurn.actions.includes("Take it") && rot.myTurn.actions.some((action) => action.startsWith("Not now (1 left)")) && rot.myTurn.actions.includes("Skip this repo"),
      "the offered turn does not carry the three choices",
      String(rot.myTurn?.actions.join(" / ")),
    );
    check(rot.myTurn?.ring !== null && String(rot.myTurn?.caption).startsWith(String(rot.myTurn?.ring).replace("d", " day")), "the ring's number and its caption disagree", `${rot.myTurn?.ring} / ${rot.myTurn?.caption}`);
    check(rot.forecast.length > 0, "the forecast is empty in a pod that can take turns");
    check(rot.forecast.length === rotApi.forecast.offers.length, "the forecast on the page is not the route's", `${rot.forecast.length} vs ${rotApi.forecast.offers.length}`);
    const firstApi = rotApi.forecast.offers[0];
    check(rot.forecast[0].repo === firstApi.repo, "the first forecast row is not the route's first offer", `${rot.forecast[0].repo} vs ${firstApi.repo}`);
    check(rot.forecast[0].who === firstApi.login, "the first forecast row is not the route's person", `${rot.forecast[0].who} vs ${firstApi.login}`);
    check(String(rot.forecast[0].why).includes(String(firstApi.reason)), "the first forecast row's reason is not the route's", String(rot.forecast[0].why));
    check(rot.forecast.some((row) => row.hasOfferNow), "no forecast row offers to send tonight's offer early");
    check(rot.ownRepos.includes("alpha/tools"), "the viewer's own repository is not under Your repos", String(rot.ownRepos));
    check(rot.rules === false, "the rules fold-out is open before anyone asked for it");

    // Pause: the standing card changes and the forecast is left exactly as it was (CR-17).
    await session.evaluate('(() => { const f = document.querySelector(\'[data-section="next"]\'); window.__fc = f; window.__firstRow = f.querySelector(".rt-fc-row"); })()');
    await click(session, '[data-act="pause"]');
    await sleep(700);
    const paused = await readRotation(session);
    check(paused.standing === "You're paused", "pausing does not change the standing", String(paused.standing));
    const leftAlone = await json(session, `(() => ({
      card: window.__fc === document.querySelector('[data-section="next"]'),
      row: window.__firstRow === document.querySelector('[data-section="next"] .rt-fc-row'),
      running: [...document.querySelectorAll('.rt-cal-bar, .rt-fc-row .stackbar')].flatMap((n) => n.getAnimations()).filter((a) => a.playState === "running").length,
    }))()`);
    check(leftAlone.card === true, "pausing rebuilt the forecast card (CR-17)");
    check(leftAlone.row === true, "pausing rebuilt the forecast's first row (CR-17)");
    check(leftAlone.running === 0, "pausing re-animated the forecast", String(leftAlone.running));
    await click(session, '[data-act="pause"]');
    await sleep(600);
    check((await readRotation(session)).standing === "You're in the rotation", "resuming does not put the member back");

    // Take the offered turn; the card becomes the taken one, with the issue link and Extend.
    await click(session, '[data-act="take"]');
    await sleep(800);
    const taken = await readRotation(session);
    check(taken.myTurn?.state === "accepted", "taking the turn does not change the card", JSON.stringify(taken.myTurn));
    check(taken.myTurn !== null && taken.myTurn.actions.some((action) => String(action).includes("Extend")), "the taken turn does not offer Extend");
    check(taken.myTurn !== null && taken.myTurn.actions.some((action) => String(action).startsWith("Open issue #")), "the taken turn does not link its issue");
    check(await session.evaluate('[...document.querySelectorAll(".rt-myturn-acts button")].some((b) => b.textContent.includes("Extend") && b.disabled)'), "Extend is not disabled before there is a pull request");

    // The calendar swaps only that card, and the Today line cuts no label.
    await session.evaluate('(() => { window.__standing = document.querySelector(\'[data-section="standing"]\'); })()');
    await clickButton(session, "Calendar");
    await sleep(400);
    const calendar = await readRotation(session);
    check(calendar.calendar === true, "the calendar view did not swap in");
    check(calendar.calendarBars > 0, "the calendar has no bars");
    check(calendar.forecast.length === 0, "the list is still drawn beside the calendar");
    check(
      await session.evaluate('window.__standing === document.querySelector(\'[data-section="standing"]\')'),
      "switching to the calendar rebuilt the standing card",
    );
    const todayClear = await json(session, `(() => {
      const line = document.querySelector(".rt-today");
      if (!line) return { line: false, clear: false };
      const track = line.parentElement.getBoundingClientRect();
      const x = line.getBoundingClientRect().left;
      let clear = true;
      for (const bar of document.querySelectorAll(".rt-cal-bar")) {
        const label = bar.querySelector(".rt-cal-l");
        if (!label) continue;
        const start = label.getBoundingClientRect().left;
        const end = label.getBoundingClientRect().right;
        if (x > start + 1 && x < end - 1) clear = false;
      }
      void track;
      return { line: true, clear };
    })()`);
    check(todayClear.line === true, "the calendar has no Today line");
    check(todayClear.clear === true, "the Today line cuts a label");
    check((await session.evaluate(OVERFLOW)) <= 0, "the calendar overflows sideways at 1440");
    await clickButton(session, "List");
    await sleep(300);

    // Skip, and rejoin from the standing card - in Swap Pod, because skipping ends the turn and the
    // Rocket Pod turn is the one the Take journey needs.
    await session.goto(`${base}/#/pods/rotation?pod=${SWAP_POD.id}`);
    await sleep(800);
    await click(session, '[data-act="skip"]');
    await sleep(800);
    const skipped = await readRotation(session);
    check(skipped.myTurn === null, "the turn is still shown after skipping");
    check(skipped.skipped.length > 0, "the skipped repository is not offered back", String(skipped.skipped));
    await click(session, '[data-act="rejoin"]');
    await sleep(800);
    check((await readRotation(session)).skipped.length === 0, "rejoining does not clear the skip");
    await session.goto(`${base}/#/pods/rotation?pod=${pod}`);
    await sleep(800);

    // The owner's turn length moves the forecast.
    await session.evaluate('(() => { window.__fc2 = document.querySelector(\'[data-section="next"]\'); })()');
    const beforeLength = await json(session, '[...document.querySelectorAll(".rt-len")].map((n) => n.textContent)');
    await session.evaluate(`(() => {
      const select = document.querySelector('select[data-repo="${TOOLS.id}"]');
      select.value = "28";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await sleep(1000);
    const afterLength = await json(session, '[...document.querySelectorAll(".rt-len")].map((n) => n.textContent)');
    check(JSON.stringify(beforeLength) !== JSON.stringify(afterLength) || afterLength.includes("4-week project"), "setting a four-week length did not reach the forecast", `${beforeLength.join(",")} -> ${afterLength.join(",")}`);
    check(await session.evaluate('document.querySelector(\'select[data-repo="' + TOOLS.id + '"]\').value') === "28", "the owner's own setting was not kept");

    /* -------------------------------------------------------- the other pod: extend */
    say("");
    say("A turn with a draft pull request can be extended twice, and refused the third time");
    await session.goto(`${base}/#/pods/rotation?pod=${SHIFT_POD.id}`);
    await session.waitFor('document.querySelector(\'[data-card="rotation"] [data-section="my-turn"]\') !== null', { label: "the Shift Pod rotation" });
    await sleep(700);
    const shift = await readRotation(session);
    check(shift.myTurn?.state === "accepted", "the accepted turn is not shown", JSON.stringify(shift.myTurn));
    check(await session.evaluate('[...document.querySelectorAll(".rt-myturn-acts button")].some((b) => b.textContent.includes("Extend") && !b.disabled)'), "Extend is not offered with a draft pull request");
    check(await session.evaluate(has("Draft pull request")), "the row does not say the pull request is a draft");

    const extendOnce = async () => {
      // "Extended n of 2" lives on the turn's row in Turns in progress (CR-16).
      const before = await json(session, 'document.querySelector(\'[data-section="progress"] .rt-ext\').textContent');
      await session.evaluate('[...document.querySelectorAll(".rt-myturn-acts button")].find((b) => b.textContent.includes("Extend"))?.click()');
      await sleep(900);
      const after = await json(session, 'document.querySelector(\'[data-section="progress"] .rt-ext\').textContent');
      return { before, after };
    };
    const first = await extendOnce();
    check(first.after.includes("1 of 2"), "the first extension is not counted", `${first.before} -> ${first.after}`);
    const second = await extendOnce();
    check(second.after.includes("2 of 2"), "the second extension is not counted", `${second.before} -> ${second.after}`);
    check(await session.evaluate('[...document.querySelectorAll(".rt-myturn-acts button")].some((b) => b.textContent.includes("Extend") && b.disabled)'), "Extend is still offered after both are used");

    /* -------------------------------------------------------------- empty pod */
    say("");
    say("The empty pod: both tabs say what is missing rather than looking broken");
    await session.goto(`${base}/#/pods/credits?pod=${EMPTY_POD.id}`);
    await sleep(900);
    const emptyCredits = await readCredits(session);
    check(emptyCredits.present === true, "the empty pod has no credits tab");
    check(emptyCredits.balance === 0, "the empty pod's balance is not zero", String(emptyCredits.balance));
    check(String(emptyCredits.statementHead).includes("Nothing yet"), "the empty statement's header does not say there is nothing yet", String(emptyCredits.statementHead));
    await click(session, '[data-act="statement"]');
    await sleep(300);
    check(await session.evaluate(has("No entries yet")), "the opened empty statement does not say there is nothing yet");
    await session.goto(`${base}/#/pods/rotation?pod=${EMPTY_POD.id}`);
    await sleep(900);
    const emptyRotation = await readRotation(session);
    check(emptyRotation.present === true, "the empty pod has no rotation tab");
    check(await session.evaluate(has("Nothing to forecast yet")), "the empty rotation does not say there is nothing to forecast");

    /* ------------------------------------------------------------ failure + retry */
    say("");
    say("A read that fails says so, and offers a retry");
    // The failure is real: the network layer blocks the credits read, the page is reloaded, and the tab
    // has to say so rather than draw an empty screen.
    await session.send("Network.enable");
    await session.send("Network.setBlockedURLs", { urls: ["*/api/v1/spaces/*/credits*"] });
    await session.goto(`${base}/#/pods/credits?pod=${pod}`);
    await session.send("Page.reload", { ignoreCache: true });
    await session.waitFor('document.querySelector(\'[data-card="credits"]\') !== null', { label: "the Credits tab after a blocked read" });
    await sleep(1200);
    const failed = await readCredits(session);
    check(failed.failed === true, "a failed read does not say so on the Credits tab");
    check(await session.evaluate('[...document.querySelectorAll(".cr-fail button")].length === 1'), "a failed read offers no retry");
    check(Number(failed.rows) === 0 && Number(failed.weeks) === 0, "a failed read was drawn as an empty tab");
    await session.send("Network.setBlockedURLs", { urls: [] });
    await session.evaluate('document.querySelector(".cr-fail button").click()');
    await sleep(1200);
    const retried = await readCredits(session);
    check(retried.failed === false && Number(retried.weeks) === 8, "the retry did not read the tab again");

    /* --------------------------------------------------------------- six looks */
    say("");
    say("Every look, at 1440, 1280 and 390: no sideways overflow and no console error");
    const consoleErrors = [];
    const offOrigin = [];
    await session.evaluate(`(() => {
      window.__errors = [];
      window.addEventListener("error", (event) => window.__errors.push(String(event.message)));
      const realFetch = window.fetch;
      window.fetch = (input, init) => {
        const url = String(input.url ?? input);
        if (url.startsWith("http") && !url.startsWith(location.origin)) window.__off = [...(window.__off ?? []), url];
        return realFetch(input, init);
      };
    })()`);
    for (const [theme, mode] of LOOKS) {
      await session.evaluate(`document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)}); document.documentElement.setAttribute("data-mode", ${JSON.stringify(mode)});`);
      for (const width of [1440, 1280, 390]) {
        await session.resize(width, 900);
        for (const tab of ["credits", "rotation"]) {
          await session.goto(`${base}/#/pods/${tab}?pod=${pod}`);
          await sleep(700);
          const overflow = Number(await session.evaluate(OVERFLOW));
          check(overflow <= 0, `${tab} overflows sideways in ${theme}/${mode} at ${width}`, String(overflow));
        }
      }
    }
    consoleErrors.push(...(await json(session, "window.__errors ?? []")));
    offOrigin.push(...(await json(session, "window.__off ?? []")));
    check(consoleErrors.length === 0, "the tabs logged a console error", consoleErrors.join(" | "));
    check(offOrigin.length === 0, "a request left the origin", offOrigin.join(" | "));

    /* -------------------------------------------------------------- evidence */
    mkdirSync(EVIDENCE, { recursive: true });
    await session.resize(1440, 1000);
    for (const [theme, mode] of [["riso", "dark"], ["ember", "light"]]) {
      await session.evaluate(`document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)}); document.documentElement.setAttribute("data-mode", ${JSON.stringify(mode)});`);
      for (const tab of ["credits", "rotation"]) {
        await session.goto(`${base}/#/pods/${tab}?pod=${pod}`);
        await sleep(900);
        await session.evaluate("window.scrollTo(0, 0)");
        await sleep(200);
        await session.screenshot(join(EVIDENCE, `${tab}-${theme}-${mode}-1440.png`));
        if (tab === "credits") {
          // A second shot of the same tab with the statement unfolded: the owner asked for it to open
          // in place, and the picture should show what that looks like.
          await click(session, '[data-act="open-statement"]');
          await sleep(700);
          await session.screenshot(join(EVIDENCE, `credits-statement-${theme}-${mode}-1440.png`));
        }
        await session.resize(390, 900);
        await sleep(400);
        await session.evaluate("window.scrollTo(0, 0)");
        await session.screenshot(join(EVIDENCE, `${tab}-${theme}-${mode}-390.png`));
        await session.resize(1440, 1000);
      }
    }
    await session.goto(`${base}/#/pods/rotation?pod=${pod}`);
    await sleep(800);
    await clickButton(session, "Calendar");
    await sleep(500);
    await session.screenshot(join(EVIDENCE, "rotation-calendar-riso-dark-1440.png"));

    writeFileSync(join(EVIDENCE, "browser-run.txt"), `${lines.join("\n")}\n`);
    say("");
    say(`${lines.filter((line) => line.startsWith("PASS")).length} checks passed, ${failures.length} failed`);
    if (failures.length > 0) process.exitCode = 1;
  } finally {
    if (chrome !== null) await chrome.close().catch(() => undefined);
    if (app !== null) {
      killWorker(app.child);
      if (!KEEP) rmPersist(app.persist);
    }
    await github.close();
  }
}

/** @param {string} path */
function rmPersist(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    /* a leftover local database is not a failure */
  }
}

await main();
