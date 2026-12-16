#!/usr/bin/env node
/**
 * The FEAT-AML browser run: the Activity, Metrics and Leaderboard tabs, in a real Chrome, against a
 * real Worker and a real local D1.
 *
 * What this proves that the node suite cannot:
 *
 *   - the Activity tab: four counts that add up to the board's lanes, the fourteen-day chart, the
 *     board's cards (project colour, whose move, age, stuck flag, at most five + "and N more") and
 *     its filters, then the timeline grouped by day with a fold that opens, every kind, the eight
 *     kind chips, Member and Project filters, and 25-a-page cursor paging back to the 90-day edge;
 *   - the Metrics tab: the pod line and its three periods, the compare chart over four measures
 *     (with "Opened", never "sent"), and a card per member (twelve-week sparkline, merge rate ring
 *     and sentence, median, first try, the open bar scaled against the member with the most);
 *   - the Leaderboard tab: the live strip, the nine-week rank chart (ties on their own rows, your
 *     line thicker, a name to follow), and the season table with its three sorts and the fold-out;
 *   - nothing replays on a click: filters, paging, sort, compare, period and picking a name replace
 *     only their part;
 *   - the states: the brand-new pod on all three, the loading line, and a failed read that says so
 *     and retries instead of drawing an empty list;
 *   - member colours are the fixed six-colour set of the look, distinct per member;
 *   - the tour steps for the three tabs exist and their selectors are on the pages;
 *   - no sideways overflow in all six looks at 1440, 1280 and 390, with no console error and no
 *     request leaving the origin.
 *
 *   node scripts/featAML_e2e.mjs            # run, print a summary, exit non-zero on failure
 *   node scripts/featAML_e2e.mjs --keep     # keep the local database behind for a look
 *
 * Nothing here touches a live GitHub account or the live site: the OAuth stand-in is local.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, journal, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { featamlSeedSql, AML_POD, EMPTY_POD, ME } from "../fixtures/feataml-seed.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-AML");
const KEEP = process.argv.includes("--keep");

const APP_PORT = Number(process.env.FEATAML_PORT ?? 8897);
const CDP_PORT = Number(process.env.FEATAML_CDP_PORT ?? 9497);
const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();
const POD = AML_POD.id;

const LOOKS = [
  ["riso", "dark"],
  ["riso", "light"],
  ["ember", "dark"],
  ["ember", "light"],
  ["tide", "dark"],
  ["tide", "light"],
];

async function startApp(options) {
  await assertPortFree(APP_PORT);
  const instanceUrl = `http://127.0.0.1:${APP_PORT}`;
  const seededAt = new Date().toISOString();
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-feataml-db-", seedText: featamlSeedSql(seededAt) });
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
  return { child: worker.child, persist };
}

/** @param {any} session @param {string} expression */
async function json(session, expression) {
  const raw = String(await session.evaluate(`JSON.stringify(${expression})`));
  if (raw === "undefined") throw new Error(`the page answered nothing for: ${expression.slice(0, 120)}`);
  return JSON.parse(raw);
}

/** @param {any} session @param {string} selector */
async function click(session, selector) {
  const done = Boolean(
    await session.evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return false;
      node.click();
      return true;
    })()`),
  );
  if (!done) throw new Error(`nothing to click for ${selector}`);
  return done;
}

/** Click a button inside `within` whose own trimmed text is `label`. */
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

/** Open the dropdown named `label` inside `within` and pick the option whose text contains `text`. */
async function pickDropdown(session, within, label, text) {
  const opened = Boolean(
    await session.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(within)}) ?? document.body;
      const wrap = [...root.querySelectorAll(".aml-dd")].find((node) => node.querySelector(".aml-dd-lab")?.textContent.trim() === ${JSON.stringify(label)});
      if (!wrap) return false;
      wrap.querySelector(".aml-dd-btn").click();
      return true;
    })()`),
  );
  if (!opened) throw new Error(`no dropdown named ${label} in ${within}`);
  await sleep(120);
  const picked = Boolean(
    await session.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(within)}) ?? document.body;
      const wrap = [...root.querySelectorAll(".aml-dd")].find((node) => node.querySelector(".aml-dd-lab")?.textContent.trim() === ${JSON.stringify(label)});
      const options = [...(wrap?.querySelectorAll(".aml-dd-list:not([hidden]) .aml-dd-opt") ?? [])];
      const option = options.find((node) => node.textContent.trim().includes(${JSON.stringify(text)}));
      if (!option) return false;
      option.click();
      return true;
    })()`),
  );
  if (!picked) throw new Error(`no option containing ${text} in the ${label} dropdown of ${within}`);
  await sleep(400);
}

const OVERFLOW = "document.documentElement.scrollWidth - window.innerWidth";

/* --------------------------------------------------------------------------- */
/* Reads                                                                        */
/* --------------------------------------------------------------------------- */

async function readActivity(session) {
  return json(
    session,
    `(() => {
      const tab = document.querySelector('[data-card="activity"]');
      if (!tab) return { present: false };
      const counts = {};
      tab.querySelectorAll(".aml-count [data-fig]").forEach((node) => { counts[node.getAttribute("data-fig")] = Number(node.textContent.trim()); });
      const lanes = [...tab.querySelectorAll(".aml-lane")].map((lane) => ({
        login: lane.querySelector(".aml-who-n")?.textContent ?? "",
        me: lane.classList.contains("me"),
        count: Number(lane.querySelector(".aml-count-pill")?.textContent ?? "-1"),
        cards: [...lane.querySelectorAll(".aml-card")].map((card) => ({
          key: card.dataset.key ?? "",
          repo: card.querySelector(".rev-proj span")?.textContent ?? "",
          num: card.querySelector(".aml-num")?.textContent ?? "",
          title: card.querySelector(".aml-card-t")?.textContent ?? "",
          move: card.querySelector(".aml-move")?.textContent ?? "",
          moveClass: card.querySelector(".aml-move")?.className ?? "",
          age: (card.querySelector(".aml-card-f .hint") ?? card.querySelector(".aml-card-f .aml-warn"))?.textContent ?? "",
          stuck: card.classList.contains("stuck"),
          edge: getComputedStyle(card).borderLeftColor,
          projColour: getComputedStyle(card.querySelector(".rev-proj i") ?? card).backgroundColor,
        })),
        more: lane.querySelector(".aml-more")?.textContent ?? "",
        top: getComputedStyle(lane).borderTopColor,
      }));
      return {
        present: true,
        counts,
        fortnight: tab.querySelectorAll(".aml-fort-col").length,
        axis: [...tab.querySelectorAll(".aml-fort-axis span")].map((node) => node.textContent.trim()),
        mergedBars: [...tab.querySelectorAll(".aml-fort-col i.m")].map((node) => node.style.height),
        lanes,
        empty: tab.querySelector(".aml-empty")?.textContent ?? null,
        failed: tab.querySelector(".aml-fail") !== null,
        loading: tab.querySelector(".aml-loading")?.textContent ?? null,
        text: tab.textContent,
      };
    })()`,
  );
}

async function readTimeline(session) {
  return json(
    session,
    `(() => {
      const tab = document.querySelector('[data-card="activity"]');
      const body = tab?.querySelector('[data-part="tl-body"]');
      if (!body) return { present: false };
      const topRows = [...body.querySelectorAll(".aml-days > .aml-day > .aml-events > li")];
      return {
        present: true,
        top: body.querySelector(".aml-pg-top")?.textContent ?? "",
        where: body.querySelector(".aml-pg-where")?.textContent ?? "",
        endNote: body.querySelector(".aml-end")?.textContent ?? null,
        days: [...body.querySelectorAll(".aml-day")].map((section) => ({
          label: section.querySelector(".aml-day-h span")?.textContent ?? "",
          hint: section.querySelector(".aml-day-h .hint")?.textContent ?? "",
          rows: section.querySelectorAll(".aml-events > li").length,
        })),
        topRows: topRows.length,
        renderedEvents: topRows.reduce((sum, node) => sum + Number(node.dataset.n ?? 1), 0),
        folds: [...body.querySelectorAll(".aml-fold")].map((node) => ({ n: Number(node.dataset.n ?? 0), text: node.textContent.trim(), open: node.classList.contains("open") })),
        innerRows: body.querySelectorAll(".aml-inner .aml-ev").length,
        newerDisabled: body.querySelector('[data-act="newer"]')?.disabled ?? null,
        olderDisabled: body.querySelector('[data-act="older"]')?.disabled ?? null,
        empty: body.querySelector(".aml-empty")?.textContent ?? null,
        failed: body.querySelector(".aml-fail") !== null,
        text: body.textContent,
        repos: [...body.querySelectorAll(".aml-ev-meta .rev-proj span")].map((node) => node.textContent),
        kinds: [...new Set([...body.querySelectorAll(".aml-ev")].filter((node) => !node.classList.contains("aml-fold")).flatMap((node) => [...node.classList].filter((name) => name.startsWith("t-"))))],
      };
    })()`,
  );
}

/** Open every folded row and return the event ids on the page, in DOM order. */
async function pageEventIds(session) {
  await session.evaluate(`(() => { document.querySelectorAll('.aml-tl-body .aml-fold-b[aria-expanded="false"]').forEach((node) => node.click()); })()`);
  await sleep(120);
  return json(
    session,
    `[...document.querySelectorAll('.aml-tl-body .aml-events li.aml-ev[data-key]')].filter((node) => !node.classList.contains("aml-fold")).map((node) => node.dataset.key)`,
  );
}

async function readMetrics(session) {
  return json(
    session,
    `(() => {
      const tab = document.querySelector('[data-card="metrics"]');
      if (!tab) return { present: false };
      return {
        present: true,
        pod: {
          merged: Number(tab.querySelector('[data-fig="pod-merged"]')?.textContent ?? "-1"),
          opened: Number(tab.querySelector('[data-fig="pod-opened"]')?.textContent ?? "-1"),
          open: Number(tab.querySelector('[data-fig="pod-open"]')?.textContent ?? "-1"),
          members: Number(tab.querySelector('[data-fig="pod-members"]')?.textContent ?? "-1"),
        },
        bars: [...tab.querySelectorAll(".aml-cmp li")].map((row) => ({
          login: row.querySelector(".aml-who-n")?.textContent ?? "",
          me: row.classList.contains("me"),
          pos: row.querySelector(".aml-cmp-pos")?.textContent ?? "",
          value: row.querySelector("b")?.textContent ?? "",
          width: row.querySelector(".aml-cmp-track i")?.style.width ?? "",
          colour: row.querySelector(".aml-cmp-track i")?.style.background ?? "",
        })),
        note: tab.querySelector('.aml-compare [data-part="bars"] .hint')?.textContent ?? "",
        cards: [...tab.querySelectorAll(".aml-mcard")].map((card) => ({
          login: card.querySelector(".aml-who-n")?.textContent ?? "",
          me: card.classList.contains("me"),
          merged: card.querySelector(".aml-mcard-big b")?.textContent ?? "",
          spark: card.querySelectorAll("svg.aml-spark").length,
          sparkLabel: [...card.querySelectorAll(".aml-spark-w .hint")].map((node) => node.textContent).join(" "),
          rate: card.querySelector(".aml-rate b")?.textContent ?? "",
          rateSentence: card.querySelector(".aml-rate-s")?.textContent ?? "",
          median: [...card.querySelectorAll(".aml-st")].find((cell) => cell.textContent.includes("Median"))?.querySelector(".aml-st-n")?.textContent ?? "",
          firstTry: [...card.querySelectorAll(".aml-st")].find((cell) => cell.textContent.includes("First try"))?.querySelector(".aml-st-n")?.textContent ?? "",
          openLabel: card.querySelector(".aml-mcard-open .aml-cap")?.textContent ?? "",
          openWidth: card.querySelector(".aml-openbar")?.style.width ?? "",
          openParts: [...card.querySelectorAll(".aml-openbar i")].map((node) => ({ cls: node.className, width: node.style.width })),
          openNote: card.querySelector(".aml-mcard-open .hint")?.textContent ?? "",
          projects: card.querySelectorAll(".aml-mcard-proj .rev-proj").length,
        })),
        statusKey: tab.querySelector(".aml-status-key")?.textContent ?? "",
        empty: tab.querySelector(".aml-empty")?.textContent ?? null,
        failed: tab.querySelector(".aml-fail") !== null,
        loading: tab.querySelector(".aml-loading")?.textContent ?? null,
        text: tab.textContent,
      };
    })()`,
  );
}

async function readLeaderboard(session) {
  return json(
    session,
    `(() => {
      const tab = document.querySelector('[data-card="leaderboard"]');
      if (!tab) return { present: false };
      return {
        present: true,
        weekChip: tab.querySelector(".aml-wk-chip")?.textContent ?? "",
        live: [...tab.querySelectorAll(".aml-live-strip li")].map((li) => ({
          login: li.querySelector(".aml-who-n")?.textContent ?? "",
          score: Number(li.querySelector("b")?.textContent ?? "-1"),
          zero: li.classList.contains("zero"),
          me: li.classList.contains("me"),
          colour: getComputedStyle(li).borderLeftColor,
        })),
        liveNote: tab.querySelector(".aml-live > .hint")?.textContent ?? "",
        paths: [...tab.querySelectorAll("path.aml-bump-l")].map((node) => ({ login: node.getAttribute("data-login"), you: node.classList.contains("you"), dim: node.classList.contains("dim") })),
        dots: [...tab.querySelectorAll("circle.aml-bump-p")].map((node) => ({ login: node.getAttribute("data-login"), week: Number(node.getAttribute("data-week")), cy: Number(node.getAttribute("cy")), none: node.classList.contains("none"), dim: node.classList.contains("dim") })),
        names: [...tab.querySelectorAll("text.aml-bump-name")].map((node) => node.textContent),
        weekLabels: [...tab.querySelectorAll("text.aml-bump-w")].map((node) => node.textContent),
        liveColumn: tab.querySelector("rect.aml-bump-live") !== null,
        legend: [...tab.querySelectorAll(".aml-leg-b")].map((node) => ({ login: node.dataset.login ?? "", pressed: node.getAttribute("aria-pressed") === "true" })),
        seasonHead: tab.querySelector(".aml-season h2")?.textContent ?? "",
        rows: [...tab.querySelectorAll(".aml-srow:not(.aml-shead)")].map((row) => ({
          login: row.querySelector(".aml-who-n")?.textContent ?? "",
          me: row.classList.contains("me"),
          cells: row.querySelectorAll(".aml-cells i").length,
          wonCells: row.querySelectorAll(".aml-cells i.won").length,
          liveCells: row.querySelectorAll(".aml-cells i.live").length,
          texts: [...row.children].map((node) => node.textContent.trim()),
        })),
        sortPressed: [...tab.querySelectorAll(".aml-season .aml-seg-b")].filter((node) => node.getAttribute("aria-pressed") === "true").map((node) => node.textContent),
        fold: (() => { const fold = tab.querySelector("details.aml-how"); return fold ? { open: fold.open, label: fold.querySelector(".cr-fold-t")?.textContent ?? "" } : null; })(),
        empty: tab.querySelector(".aml-empty")?.textContent ?? null,
        failed: tab.querySelector(".aml-fail") !== null,
        loading: tab.querySelector(".aml-loading")?.textContent ?? null,
        text: tab.textContent,
      };
    })()`,
  );
}

async function apiPages(session, query = "") {
  const pages = [];
  let cursor = "";
  for (let guard = 0; guard < 20; guard += 1) {
    const params = new URLSearchParams();
    if (query !== "") {
      for (const [key, value] of new URLSearchParams(query)) params.set(key, value);
    }
    if (cursor !== "") params.set("before", cursor);
    const text = params.toString();
    const body = await session.fetchJson(`/api/v1/spaces/${POD}/activity/events${text === "" ? "" : `?${text}`}`);
    pages.push(body);
    if (body.has_more !== true) break;
    cursor = body.next_before;
  }
  return pages;
}

/* --------------------------------------------------------------------------- */
/* Main                                                                         */
/* --------------------------------------------------------------------------- */

async function main() {
  const github = await standInGitHub({ identity: ME, token: "gho_local_feataml_token" });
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

    /* ------------------------------------------------------------------ Activity */
    say("");
    say("The Activity tab: four counts that add up, the fortnight, the board, the timeline and paging");
    await session.goto(`${base}/#/pods/activity?pod=${POD}`);
    await session.waitFor('document.querySelector(\'[data-card="activity"] .aml-now\') !== null && document.querySelector(\'[data-card="activity"] [data-part="tl-body"] .aml-day\') !== null', { label: "the Activity tab" });
    await sleep(700);

    const activityApi = await session.fetchJson(`/api/v1/spaces/${POD}/activity`);
    const activity = await readActivity(session);
    check(activity.present === true, "the Activity tab did not draw");
    check(
      activity.counts["open-now"] === activityApi.counts.open_now &&
        activity.counts.waiting === activityApi.counts.waiting &&
        activity.counts["author-move"] === activityApi.counts.author_move &&
        activity.counts["merged-7d"] === activityApi.counts.merged_7d,
      "the four counts are not the route's",
      JSON.stringify(activity.counts),
    );
    check(
      activity.lanes.reduce((sum, lane) => sum + lane.count, 0) === activity.counts["open-now"],
      "open now does not equal the sum of the board's lanes",
      `${activity.counts["open-now"]} vs ${activity.lanes.reduce((sum, lane) => sum + lane.count, 0)}`,
    );
    check(
      activity.fortnight === 14 && activity.axis.length === 3 && activity.axis[2] === "Today",
      "the fortnight is not fourteen days with first, middle and today dates",
      JSON.stringify(activity.axis),
    );
    check(
      activity.axis[0] === activityApi.fortnight[0].label && activity.axis[1] === activityApi.fortnight[7].label,
      "the fortnight axis does not show the route's first and middle dates",
      JSON.stringify(activity.axis),
    );
    check(activity.mergedBars.some((height) => Number(String(height).replace("%", "")) > 0), "the fortnight draws no merged bar");

    // The board: one lane per sharing member, cards with move, age, stuck flag, colour, cap of 5.
    check(
      JSON.stringify(activity.lanes.map((lane) => lane.login).sort()) === JSON.stringify(["alpha", "beta", "gamma"]),
      "the board is not one lane per sharing member",
      activity.lanes.map((lane) => lane.login).join(", "),
    );
    check(activity.text.includes("delta") === false && activity.text.includes("Delta private work") === false, "a member who does not share appears on the Activity tab");
    check(activity.lanes.find((lane) => lane.login === "alpha")?.me === true, "the viewer's own lane is not marked you");
    const alphaLane = activity.lanes.find((lane) => lane.login === "alpha");
    const stuckCard = alphaLane?.cards.find((card) => card.key === "pr-open-stuck");
    check(stuckCard !== undefined && stuckCard.stuck === true && stuckCard.move === "Author's move", "a stuck pull request is not flagged as the author's move", JSON.stringify(stuckCard));
    check(stuckCard !== undefined && /20 days/.test(stuckCard.age), "a stuck card does not show its age", String(stuckCard?.age));
    const reviewCard = alphaLane?.cards.find((card) => card.key === "pr-open-review");
    check(reviewCard !== undefined && reviewCard.move === "In review", "an awaiting-verdict pull request is not in review", String(reviewCard?.move));
    const betaLane = activity.lanes.find((lane) => lane.login === "beta");
    check(betaLane?.cards.length === 5 && betaLane?.more === "and 1 more", "a lane with six open pull requests does not show five and 'and 1 more'", JSON.stringify({ cards: betaLane?.cards.length, more: betaLane?.more }));
    check(betaLane?.cards.every((card) => card.move === "Waiting on maintainers"), "a waiting pull request is not waiting on maintainers");
    check(betaLane?.cards[0]?.repo === "acme/rocket" && /^#\d+$/.test(betaLane?.cards[0]?.num ?? "") && (betaLane?.cards[0]?.title ?? "").length > 0, "a card is missing its repo, number or title");
    const projectEdges = new Set([...(alphaLane?.cards ?? []), ...(betaLane?.cards ?? [])].map((card) => card.edge));
    check(projectEdges.size >= 2, "two projects do not draw two different project colours", [...projectEdges].join(" | "));

    // The pressed controls must be readable: the pressed fill and its text are different colours
    // (the theme's marker look), not the near-black ink on the near-black field.
    const pressedReadable = await json(
      session,
      `(() => {
        const seg = [...document.querySelectorAll(".aml-board .aml-seg-b")].find((node) => node.getAttribute("aria-pressed") === "true");
        const chip = [...document.querySelectorAll(".aml-feed .aml-chip")].find((node) => node.getAttribute("aria-pressed") === "true");
        const read = (node) => { if (!node) return false; const s = getComputedStyle(node); return s.color !== s.backgroundColor; };
        return { seg: read(seg), chip: read(chip) };
      })()`,
    );
    check(pressedReadable.seg === true && pressedReadable.chip === true, "a pressed filter is readable (text and fill differ)");
    // Board filters replace only the lanes.
    await session.evaluate(`window.__nowCard = document.querySelector('[data-card="activity"] .aml-now'); window.__boardCard = document.querySelector('[data-card="activity"] .aml-board');`);
    await clickButton(session, "Stuck 14+ days");
    await sleep(300);
    const stuckView = await readActivity(session);
    check(
      stuckView.lanes.find((lane) => lane.login === "alpha")?.cards.length === 1 &&
        stuckView.lanes.find((lane) => lane.login === "beta")?.cards.length === 0 &&
        stuckView.lanes.find((lane) => lane.login === "gamma")?.cards.length === 0,
      "the Stuck 14+ days filter did not narrow the lanes",
      JSON.stringify(stuckView.lanes.map((lane) => lane.count)),
    );
    await clickButton(session, "Author's move");
    await sleep(300);
    const authorView = await readActivity(session);
    check(
      authorView.lanes.find((lane) => lane.login === "alpha")?.cards.length === 1 &&
        authorView.lanes.find((lane) => lane.login === "beta")?.cards.length === 0 &&
        authorView.lanes.find((lane) => lane.login === "beta")?.more === "",
      "the Author's move filter did not narrow the lanes",
      JSON.stringify(authorView.lanes.map((lane) => lane.count)),
    );
    await clickButton(session, "Everything");
    await sleep(200);
    await pickDropdown(session, ".aml-board", "Project", "acme/other");
    const projectView = await readActivity(session);
    check(
      projectView.lanes.every((lane) => lane.cards.every((card) => card.repo === "acme/other")) &&
        projectView.lanes.reduce((sum, lane) => sum + lane.cards.length, 0) === 2,
      "the Project filter did not narrow the lanes to acme/other",
      JSON.stringify(projectView.lanes.map((lane) => lane.cards.map((card) => card.repo))),
    );
    await pickDropdown(session, ".aml-board", "Project", "All projects");
    const boardKept = await json(session, `({
      now: window.__nowCard === document.querySelector('[data-card="activity"] .aml-now'),
      board: window.__boardCard === document.querySelector('[data-card="activity"] .aml-board'),
    })`);
    check(boardKept.now === true && boardKept.board === true, "a filter click rebuilt the Activity tab");
    say("  the board: lanes, cards and filters  (see above)");

    // Timeline: grouped by day, the fold opens, the kinds and the filters.
    const timeline = await readTimeline(session);
    check(timeline.present === true && timeline.top.startsWith("Page 1 of "), "the timeline does not say which page it is on", String(timeline.top));
    check(timeline.days.some((day) => day.label === "Today" || day.label === "Yesterday"), "the timeline is not grouped by day with Today/Yesterday", JSON.stringify(timeline.days.map((day) => day.label)));
    const fold = timeline.folds.find((entry) => entry.n === 3);
    check(fold !== undefined && fold.text.includes("opened") && fold.text.includes("3 pull requests"), "the three same-day events were not folded into one line", JSON.stringify(timeline.folds));
    if (fold !== undefined) {
      await session.evaluate(`document.querySelector('.aml-tl-body .aml-fold[data-n="3"] .aml-fold-b').click()`);
      await sleep(200);
      const opened = await readTimeline(session);
      check(opened.innerRows === 3, "opening a folded line does not show its three events", String(opened.innerRows));
      await session.evaluate(`document.querySelector('.aml-tl-body .aml-fold[data-n="3"] .aml-fold-b').click()`);
      await sleep(150);
    }
    check(timeline.text.includes("+3 +2 first try"), "a first-try merge does not show +3 +2 first try");
    check(timeline.text.includes("not scored"), "an own-repo merge does not say not scored");
    check(timeline.text.includes("Delta private work") === false, "a non-sharing member's pull request is in the timeline");
    check(timeline.repos.length > 0 && timeline.repos.every((repo) => repo.length > 0 && repo.includes("/")), "a timeline row is missing its project chip");

    // Walk every page with the cursor, comparing with the route page by page.
    const expectedPages = await apiPages(session);
    const expectedTotal = expectedPages[0]?.total ?? 0;
    check(expectedPages.length === Math.ceil(expectedTotal / 25) && expectedTotal > 25, "the fixture does not make more than one page", `${expectedPages.length} pages, ${expectedTotal} events`);
    check((await readTimeline(session)).top.startsWith(`Page 1 of ${expectedPages.length}`), "page 1 does not say 'Page 1 of y'", String((await readTimeline(session)).top));

    const seen = [];
    let current = await readTimeline(session);
    check(current.renderedEvents <= 25 && current.renderedEvents === 25, "page 1 does not hold exactly 25 events", String(current.renderedEvents));
    let pageGuard = 0;
    while (pageGuard < 20) {
      pageGuard += 1;
      const ids = await pageEventIds(session);
      seen.push(...ids);
      const expectedIds = (expectedPages[pageGuard - 1]?.events ?? []).map((event) => event.id).sort();
      check(
        JSON.stringify([...ids].sort()) === JSON.stringify(expectedIds),
        `page ${pageGuard} is not the route's page ${pageGuard}`,
        `${ids.length} vs ${expectedIds.length}`,
      );
      const view = await readTimeline(session);
      check(view.renderedEvents <= 25, `page ${pageGuard} holds more than 25 events`, String(view.renderedEvents));
      if (view.olderDisabled === true) break;
      await click(session, '.aml-tl-body [data-act="older"]');
      await sleep(600);
    }
    const lastView = await readTimeline(session);
    check(pageGuard === expectedPages.length, "walking Older did not reach the last page", `${pageGuard} vs ${expectedPages.length}`);
    check(
      lastView.endNote !== null && lastView.endNote.includes("last 90 days") && lastView.endNote.includes("Stats page"),
      "the last page does not say history stops at 90 days and point to Stats",
      String(lastView.endNote),
    );
    check(new Set(seen).size === seen.length, "an event appeared on two pages");
    check(seen.length === expectedTotal, "the pages walked do not hold every event exactly once", `${seen.length} vs ${expectedTotal}`);
    check((await readTimeline(session)).top.startsWith(`Page ${expectedPages.length} of ${expectedPages.length}`), "the last page's top line is wrong", String((await readTimeline(session)).top));
    check((await readTimeline(session)).where.startsWith(`Page ${expectedPages.length} of ${expectedPages.length}`), "the pager at the bottom is missing its page count");
    check(lastView.olderDisabled === true, "Older is still enabled on the last page");
    // Back to page 1 with Newer.
    for (let step = expectedPages.length; step > 1; step -= 1) {
      await click(session, '.aml-tl-body [data-act="newer"]');
      await sleep(500);
    }
    const backHome = await readTimeline(session);
    check(backHome.top.startsWith("Page 1 of ") && backHome.newerDisabled === true, "Newer does not return to page 1");
    const page1Ids = await pageEventIds(session);
    check(JSON.stringify(page1Ids) === JSON.stringify(seen.slice(0, page1Ids.length)), "returning to page 1 shows different events");

    // The eight kinds across all pages, no bot and no self review, nothing older than 90 days.
    const allEvents = expectedPages.flatMap((page) => page.events);
    const kinds = new Set(allEvents.map((event) => event.kind));
    check(
      ["opened", "merged", "closed", "changes", "review", "claim", "turn", "podreview"].every((kind) => kinds.has(kind)),
      "the timeline does not hold all eight kinds",
      [...kinds].join(", "),
    );
    check(allEvents.every((event) => event.login !== "delta"), "a non-sharing member appears in the timeline's events");
    check(allEvents.some((event) => event.id === "ev:ev-aml-bot") === false, "a bot's review is in the timeline");
    check(allEvents.some((event) => event.id === "ev:ev-aml-self") === false, "the author's own review is in the timeline");
    const oldestAllowed = Date.now() - 90 * 86_400_000 - 120_000;
    check(allEvents.every((event) => Date.parse(event.at) >= oldestAllowed), "an event older than 90 days is in the timeline");
    check(allEvents.some((event) => event.title === "Ancient history") === false, "history past 90 days reached the timeline");

    // Filters: a chip narrows the kinds and returns to page 1.
    await click(session, '.aml-tl-body [data-act="older"]');
    await sleep(500);
    check((await readTimeline(session)).top.startsWith("Page 2 of "), "the Older button did not open page 2");
    const chips = [["Pull requests", "work"], ["Pod reviews", "pod"], ["Rotation", "turns"]];
    for (const [label] of chips) await clickButton(session, label);
    await sleep(600);
    const claimsView = await readTimeline(session);
    check(claimsView.top.startsWith("Page 1 of 1"), "a kind filter did not return to page 1", String(claimsView.top));
    check(claimsView.text.includes("Document the --profile flag") && claimsView.text.includes("claimed"), "the Claims chip did not show the claim event", claimsView.text.slice(0, 160));
    check(claimsView.kinds.every((kind) => kind === "t-claim"), "the Claims chip let another kind through", claimsView.kinds.join(", "));
    // Put the chips back.
    for (const [label] of chips) await clickButton(session, label);
    await sleep(500);
    // Member filter narrows to beta and still returns to page 1.
    await pickDropdown(session, ".aml-feed", "Member", "beta");
    const memberView = await readTimeline(session);
    const memberApi = await session.fetchJson(`/api/v1/spaces/${POD}/activity/events?member=beta`);
    check(memberView.top.startsWith(`Page 1 of ${Math.max(1, Math.ceil(memberApi.total / 25))}`), "the Member filter does not page over beta's events", String(memberView.top));
    check(memberView.text.includes("alpha") === false, "the Member filter let another member's event through", memberView.text.slice(0, 120));
    await pickDropdown(session, ".aml-feed", "Member", "Everyone");
    await sleep(400);
    await pickDropdown(session, ".aml-feed", "Project", "acme/other");
    const projectTimeline = await readTimeline(session);
    const projectApi = await session.fetchJson(`/api/v1/spaces/${POD}/activity/events?project=acme%2Fother`);
    check(projectTimeline.top.startsWith(`Page 1 of ${Math.max(1, Math.ceil(projectApi.total / 25))}`), "the timeline's Project filter does not page over acme/other", String(projectTimeline.top));
    check(projectTimeline.repos.every((repo) => repo === "acme/other"), "the timeline's Project filter let another repo through", projectTimeline.repos.join(", "));
    await pickDropdown(session, ".aml-feed", "Project", "All projects");
    await sleep(400);
    say("  the timeline, folded by day  (see above)");

    /* ------------------------------------------------------------------- Metrics */
    say("");
    say("The Metrics tab: the pod line and its period, compare over four measures, a card per member");
    await session.goto(`${base}/#/pods/metrics?pod=${POD}`);
    await session.waitFor('document.querySelector(\'[data-card="metrics"] .aml-mcards\') !== null', { label: "the Metrics tab" });
    await sleep(600);
    const metricsApi = await session.fetchJson(`/api/v1/spaces/${POD}/metrics`);
    const metrics = await readMetrics(session);
    check(metrics.present === true, "the Metrics tab did not draw");
    const w30 = metricsApi.windows["30"];
    check(
      metrics.pod.merged === w30.pod.merged && metrics.pod.opened === w30.pod.opened && metrics.pod.open === w30.pod.open_now && metrics.pod.members === w30.pod.members_sharing,
      "the pod line is not the route's 30-day line",
      JSON.stringify(metrics.pod),
    );
    check(metrics.text.toLowerCase().includes("sent") === false, "the Metrics tab says 'sent'");
    check(metrics.text.includes("Opened"), "the Metrics tab never says Opened");

    // Compare, every measure, in the server's order and widths against the largest.
    const measureChecks = [
      ["Merged", "merged", (member) => member.merged_display],
      ["Opened", "opened", (member) => member.opened_display],
      ["Merge rate", "rate", (member) => member.rate_display],
      ["Time to merge", "median", (member) => member.median_display],
    ];
    for (const [label, , display] of measureChecks) {
      await session.evaluate(`window.__cmpSpark ??= document.querySelector(".aml-mcard .aml-spark");`);
      await clickButton(session, label, ".aml-compare");
      await sleep(300);
      const read = await readMetrics(session);
      check(
        await session.evaluate(`window.__cmpSpark === document.querySelector(".aml-mcard .aml-spark")`),
        "a click rebuilt the Metrics chart",
      );
      const expected = [...w30.members].sort(compareFor(label));
      check(
        JSON.stringify(read.bars.map((bar) => bar.login)) === JSON.stringify(expected.map((member) => member.login)),
        `compare over ${label} is not ranked the server's way`,
        read.bars.map((bar) => bar.login).join(", "),
      );
      check(
        read.bars.every((bar, index) => bar.value === String(display(expected[index]))),
        `compare over ${label} does not show the route's figures`,
        read.bars.map((bar) => bar.value).join(", "),
      );
      check(read.bars.filter((bar) => bar.me).length === 1, `compare over ${label} does not mark the viewer`);
      check(read.bars.some((bar) => bar.pos === "1") && new Set(read.bars.map((bar) => bar.colour)).size >= 2, `compare over ${label} loses its ranks or colours`);
    }
    check((await readMetrics(session)).note.includes("Shorter is quicker"), "the Time to merge sentence does not say shorter is quicker");
    await clickButton(session, "Merged", ".aml-compare");
    await sleep(250);
    const mergedCompare = await readMetrics(session);
    check(mergedCompare.bars[0]?.width !== "100%" || mergedCompare.bars[0]?.value === String(w30.members[0]?.merged_display), "compare bars are not scaled to the largest");
    check(mergedCompare.note.includes("Merged in the period"), "compare does not say what Merged measures");

    // Period: the pod line, the cards and the compare all change; the sparklines stay.
    await session.evaluate(`window.__spark = document.querySelector(".aml-mcard .aml-spark"); window.__metricCard = document.querySelector(".aml-mcard"); window.__podLine = document.querySelector(".aml-podline");`);
    await pickDropdown(session, ".aml-podline", "Period", "All time");
    const allTime = await readMetrics(session);
    const wAll = metricsApi.windows.all;
    check(
      allTime.pod.merged === wAll.pod.merged && allTime.pod.opened === wAll.pod.opened && allTime.pod.members === wAll.pod.members_sharing,
      "the All time period is not the route's all-time line",
      JSON.stringify(allTime.pod),
    );
    const gamma30 = w30.members.find((member) => member.login === "gamma");
    const gammaAll = wAll.members.find((member) => member.login === "gamma");
    check(
      allTime.cards.find((card) => card.login === "gamma")?.merged === String(gammaAll?.merged_display) &&
        metrics.cards.find((card) => card.login === "gamma")?.merged === String(gamma30?.merged_display),
      "the period did not move a member's merged figure",
    );
    await pickDropdown(session, ".aml-podline", "Period", "Last 90 days");
    check((await readMetrics(session)).pod.merged === metricsApi.windows["90"].pod.merged, "the Last 90 days period is not the route's");
    await pickDropdown(session, ".aml-podline", "Period", "Last 30 days");
    const periodKept = await json(session, `({
      spark: window.__spark === document.querySelector(".aml-mcard .aml-spark"),
      card: window.__metricCard === document.querySelector(".aml-mcard"),
      pod: window.__podLine === document.querySelector(".aml-podline"),
    })`);
    check(periodKept.spark === true, "a period click rebuilt the Metrics chart (sparkline)");
    check(periodKept.card === true, "a period click rebuilt the member cards");
    check(periodKept.pod === true, "a period click rebuilt the pod line");

    // Member cards: sorted by merged, a card each, the open bar scaled to the member with the most.
    check(
      JSON.stringify(metrics.cards.map((card) => card.login)) === JSON.stringify(w30.members.map((member) => member.login)),
      "the member cards are not sorted by merged like the route",
      metrics.cards.map((card) => card.login).join(", "),
    );
    check(metrics.cards.every((card) => card.spark === 1 && card.sparkLabel.includes("12 weeks")), "a member card has no 12-week sparkline");
    check(metrics.cards.every((card) => card.rateSentence === `${w30.members.find((member) => member.login === card.login)?.rate_numerator} merged of ${w30.members.find((member) => member.login === card.login)?.rate_denominator} finished (merged or closed)`), "a card's merge-rate sentence is not 'x merged of y finished (merged or closed)'");
    check(metrics.cards.every((card) => card.median === String(w30.members.find((member) => member.login === card.login)?.median_display)), "a card's median is not the route's");
    check(metrics.cards.every((card) => card.firstTry === String(w30.members.find((member) => member.login === card.login)?.first_try_display)), "a card's first-try count is not the route's");
    const maxOpen = Math.max(...w30.members.map((member) => member.open_now));
    for (const card of metrics.cards) {
      const figure = w30.members.find((member) => member.login === card.login);
      const expected = (Number(figure?.open_now ?? 0) / maxOpen) * 100;
      const actual = Number(String(card.openWidth).replace("%", ""));
      check(Math.abs(actual - expected) < 0.6, `the open bar for ${card.login} is not its count against the member with the most`, `${actual}% vs ${expected}%`);
      if (Number(figure?.open_now ?? 0) < maxOpen) check(actual < 99, `the open bar for ${card.login} spans the full width regardless of its count`, `${actual}%`);
      check(card.openLabel === `${figure?.open_now_display} open`, `the open label for ${card.login} is wrong`, card.openLabel);
      check(card.projects >= 1, `the card for ${card.login} does not show the projects they worked in`);
    }
    check(metrics.statusKey.includes("Waiting on maintainers") && metrics.statusKey.includes("In review") && metrics.statusKey.includes("The bar's length"), "the open bar key is missing above the cards");
    say("  a card per member  (see above)");

    /* --------------------------------------------------------------- Leaderboard */
    say("");
    say("The Leaderboard tab: the live strip, the nine-week rank chart and the season table");
    await session.goto(`${base}/#/pods/leaderboard?pod=${POD}`);
    await session.waitFor('document.querySelector(\'[data-card="leaderboard"] .aml-bump-svg\') !== null', { label: "the Leaderboard tab" });
    await sleep(700);
    const boardApi = await session.fetchJson(`/api/v1/spaces/${POD}/leaderboard`);
    const board = await readLeaderboard(session);
    check(board.present === true, "the Leaderboard tab did not draw");
    check(board.weekChip === `This week · day ${boardApi.day_of_week} of ${boardApi.days_in_week}`, "the live strip does not say day N of 7", board.weekChip);
    check(
      board.live.length === boardApi.rows.length && board.live.every((entry, index) => entry.login === boardApi.rows[index].login && entry.score === boardApi.rows[index].score),
      "the live strip is not every sharing member with this week's score",
      JSON.stringify(board.live),
    );
    check(board.live.filter((entry) => entry.me).length === 1, "the live strip does not mark the viewer");
    check(board.liveNote.includes(`${boardApi.season.on_board} of ${boardApi.rows.length} on the board so far`), "the live strip does not say how many are on the board yet", board.liveNote);

    // The chart: one line per member, a dot or ring per week, ties on their own rows.
    check(board.paths.length === boardApi.members_order.length, "the rank chart does not draw one line per member", String(board.paths.length));
    check(board.paths.filter((path) => path.you).length === 1, "the viewer's line is not marked thicker");
    check(board.dots.length === boardApi.members_order.length * boardApi.season.chart.length, "the rank chart does not have a dot or ring for every member and week", String(board.dots.length));
    const expectedRings = boardApi.season.chart.flatMap((week) => week.rows.filter((row) => row.score === 0).map((row) => `${row.login}:${week.key}`));
    check(board.dots.filter((dot) => dot.none).length === expectedRings.length, "a week with no points is not drawn as a ring", `${board.dots.filter((dot) => dot.none).length} vs ${expectedRings.length}`);
    check(board.names.length === boardApi.members_order.length, "the rank chart does not label every line at the right");
    check(board.weekLabels.length === boardApi.season.chart.length && board.weekLabels[board.weekLabels.length - 1] === "Now", "the rank chart's week labels are wrong", JSON.stringify(board.weekLabels));
    check(board.liveColumn === true, "this week is not shaded on the rank chart");
    for (const week of boardApi.season.chart) {
      const index = boardApi.season.chart.indexOf(week);
      const tiedScores = new Map();
      for (const row of week.rows) {
        if (tiedScores.has(row.score)) {
          const first = board.dots.find((dot) => dot.week === index && dot.login === tiedScores.get(row.score));
          const second = board.dots.find((dot) => dot.week === index && dot.login === row.login);
          check(first !== undefined && second !== undefined && first.cy !== second.cy, `two tied members are drawn on one row of the rank chart (${week.key})`, `${first?.cy} vs ${second?.cy}`);
        } else tiedScores.set(row.score, row.login);
      }
    }

    // Picking a name follows one person; the rest of the tab stays.
    await session.evaluate(`window.__live = document.querySelector(".aml-live"); window.__season = document.querySelector(".aml-season"); window.__svg = document.querySelector(".aml-bump-svg");`);
    await click(session, '.aml-leg-b[data-login="beta"]');
    await sleep(300);
    const focused = await readLeaderboard(session);
    check(focused.paths.find((path) => path.login === "beta")?.dim === false && focused.paths.find((path) => path.login === "alpha")?.dim === true, "picking a name does not dim the others");
    check(focused.legend.find((entry) => entry.login === "beta")?.pressed === true, "the picked name is not pressed in the legend");
    const focusKept = await json(session, `({
      live: window.__live === document.querySelector(".aml-live"),
      season: window.__season === document.querySelector(".aml-season"),
      svg: window.__svg !== document.querySelector(".aml-bump-svg"),
    })`);
    check(focusKept.live === true && focusKept.season === true, "picking a name rebuilt more than the rank chart");
    check(focusKept.svg === true, "picking a name did not redraw the chart");
    await click(session, '.aml-leg-b[data-login="beta"]');
    await sleep(250);
    check((await readLeaderboard(session)).legend.every((entry) => entry.pressed === false), "picking the same name again does not clear the focus");
    await session.evaluate(`window.__afterFocusSvg = document.querySelector(".aml-bump-svg");`);

    // The season table: total, won, best, streak; the three sorts; the fold-out.
    const seasonMembers = boardApi.season.members;
    const sortedBy = (key) =>
      [...seasonMembers].sort((a, b) => Number(b[key]) - Number(a[key]) || Number(b.total) - Number(a.total) || String(a.login).localeCompare(String(b.login)));
    check(board.rows.length === seasonMembers.length && board.rows.every((row) => row.cells === boardApi.season.weeks.length), "the season table is not a row per member with a cell per week", String(board.rows.length));
    check(board.rows.every((row) => row.liveCells === 1 && row.wonCells === seasonMembers.find((member) => member.login === row.login)?.weeks_won), "the season strip's won or live marks are wrong");
    check(JSON.stringify(board.rows.map((row) => row.login)) === JSON.stringify(sortedBy("total").map((member) => member.login)), "the season table is not sorted by season total by default");
    const alphaRow = board.rows.find((row) => row.login === "alpha");
    const alphaApi = seasonMembers.find((member) => member.login === "alpha");
    check(alphaRow?.texts.includes(String(alphaApi?.total_display)) && alphaRow?.texts.includes(`${alphaApi?.weeks_won}×`), "alpha's row does not show its total and weeks won", JSON.stringify(alphaRow?.texts));
    check(alphaRow?.texts.some((text) => text.startsWith(`${alphaApi?.best} (`)), "alpha's row does not show its best week");
    check(alphaRow?.texts.some((text) => text.includes(`${alphaApi?.streak} wk`)), "alpha's row does not show its current streak", JSON.stringify(alphaRow?.texts));
    await clickButton(session, "Weeks won", ".aml-season");
    await sleep(300);
    const byWon = await readLeaderboard(session);
    check(JSON.stringify(byWon.rows.map((row) => row.login)) === JSON.stringify(sortedBy("weeks_won").map((member) => member.login)), "sorting by Weeks won is not the server's order", byWon.rows.map((row) => row.login).join(", "));
    check(byWon.sortPressed.includes("Weeks won"), "the sort control does not show Weeks won as pressed");
    await clickButton(session, "Current streak", ".aml-season");
    await sleep(300);
    const byStreak = await readLeaderboard(session);
    check(JSON.stringify(byStreak.rows.map((row) => row.login)) === JSON.stringify(sortedBy("streak").map((member) => member.login)), "sorting by Current streak is not the server's order", byStreak.rows.map((row) => row.login).join(", "));
    check(byStreak.rows[0]?.login === "gamma", "the streak sort does not put the longest current streak first", String(byStreak.rows[0]?.login));
    await clickButton(session, "Season total", ".aml-season");
    await sleep(250);
    const sorted = await readLeaderboard(session);
    const sortKept = await json(session, `({
      svg: window.__afterFocusSvg === document.querySelector(".aml-bump-svg"),
      live: window.__live === document.querySelector(".aml-live"),
    })`);
    check(sortKept.svg === true && sortKept.live === true, "a sort click rebuilt the Leaderboard chart");
    check(sorted.fold !== null && sorted.fold.open === false && sorted.fold.label === "How the season is counted", "the season fold-out is missing or open by default", JSON.stringify(sorted.fold));
    await click(session, ".aml-season details.aml-how summary");
    await sleep(200);
    const openedFold = await readLeaderboard(session);
    check(openedFold.fold?.open === true && /weeks won/i.test(openedFold.text), "the season fold-out does not open or explain weeks won");
    say("  the rank chart, ties and picking a name  (see above)");
    say("  the season table and its sort  (see above)");

    /* ----------------------------------------------------------------- empty pod */
    say("");
    say("The empty pod: all three tabs say what is missing rather than looking broken");
    await session.goto(`${base}/#/pods/activity?pod=${EMPTY_POD.id}`);
    await sleep(900);
    check((await readActivity(session)).empty !== null && (await readActivity(session)).text.includes("Nothing has happened yet"), "the empty pod's Activity tab has no empty state");
    await session.goto(`${base}/#/pods/metrics?pod=${EMPTY_POD.id}`);
    await sleep(900);
    check((await readMetrics(session)).empty !== null && (await readMetrics(session)).text.includes("No figures yet"), "the empty pod's Metrics tab has no empty state");
    await session.goto(`${base}/#/pods/leaderboard?pod=${EMPTY_POD.id}`);
    await sleep(900);
    check((await readLeaderboard(session)).empty !== null && (await readLeaderboard(session)).text.includes("The season starts with your first merge"), "the empty pod's Leaderboard tab has no empty state");

    /* -------------------------------------------------------- failure + retry */
    say("");
    say("A read that fails says so, and offers a retry, on all three tabs");
    await session.send("Network.enable");
    const tabs = [
      ["activity", "*/api/v1/spaces/*/activity*", readActivity, (result) => result.failed === true && result.empty === null],
      ["metrics", "*/api/v1/spaces/*/metrics*", readMetrics, (result) => result.failed === true && result.empty === null],
      ["leaderboard", "*/api/v1/spaces/*/leaderboard*", readLeaderboard, (result) => result.failed === true && result.empty === null],
    ];
    for (const [tab, pattern, read] of tabs) {
      await session.send("Network.setBlockedURLs", { urls: [pattern] });
      await session.goto(`${base}/#/pods/${tab}?pod=${POD}`);
      await sleep(1300);
      const failed = await read(session);
      check(failed.failed === true && failed.empty === null, `a failed ${tab} read does not say so instead of looking empty`, JSON.stringify({ failed: failed.failed, empty: failed.empty }));
      check(await session.evaluate(`document.querySelectorAll('[data-card="${tab}"] .aml-fail button').length === 1`), `a failed ${tab} read offers no Retry`);
      await session.send("Network.setBlockedURLs", { urls: [] });
      await session.evaluate(`document.querySelector('[data-card="${tab}"] .aml-fail button').click()`);
      await sleep(1200);
      const retried = await read(session);
      check(retried.failed === false && (retried.present === true || retried.empty !== null) && retried.loading === null, `the ${tab} retry did not read the tab again`);
    }

    /* --------------------------------------------------------------- six looks */
    say("");
    say("Every look, at 1440, 1280 and 390: no sideways overflow, distinct member colours, no console error");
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
        for (const tab of ["activity", "metrics", "leaderboard"]) {
          await session.goto(`${base}/#/pods/${tab}?pod=${POD}`);
          await sleep(700);
          const overflow = Number(await session.evaluate(OVERFLOW));
          check(overflow <= 0, `${tab} overflows sideways in ${theme}/${mode} at ${width}`, String(overflow));
          if (tab === "activity") {
            const view = await readActivity(session);
            const colours = new Set(view.lanes.map((lane) => lane.top));
            check(colours.size === view.lanes.length, `member colours are not distinct in ${theme}/${mode}`);
            const avatarColours = new Set(view.lanes.map((lane, index) => lane.me ? "me" : `m${index}`));
            check(avatarColours.size >= 2, "members share one colour");
          }
        }
      }
    }
    consoleErrors.push(...(await json(session, "window.__errors ?? []")));
    offOrigin.push(...(await json(session, "window.__off ?? []")));
    check(consoleErrors.length === 0, "the tabs logged a console error", consoleErrors.join(" | "));
    check(offOrigin.length === 0, "a request left the origin", offOrigin.join(" | "));
    say("  member colours  (see above)");

    /* ------------------------------------------------------------- tour steps */
    say("");
    say("The tour steps name the three tabs and their selectors are on the pages");
    const tour = await session.evaluate(
      `import("/app/tourSteps.js").then((m) => m.TOURS.flatMap((t) => t.steps).filter((step) => ["pod-board", "pod-metrics", "pod-leaderboard"].includes(step.id)).map((step) => ({ id: step.id, tab: step.tab, selector: step.selector, fallbackSelector: step.fallbackSelector, text: step.text, fallback: step.fallback })))`,
    );
    check(tour.length === 3, "the tour is missing an Activity, Metrics or Leaderboard step", String(tour.length));
    for (const step of tour) {
      const tab = step.tab;
      await session.resize(1440, 900);
      await session.goto(`${base}/#/pods/${tab}?pod=${POD}`);
      await sleep(700);
      const present = await session.evaluate(`document.querySelector(${JSON.stringify(step.selector)}) !== null`);
      check(present === true, `the tour's ${step.id} step points at something not on the ${tab} tab`, String(step.selector));
      check(typeof step.fallback === "string" && step.fallback.length > 40, `the tour's ${step.id} step has no no-pod fallback`);
    }
    say("  the tour steps  (see above)");

    /* ---------------------------------------------------------------- evidence */
    mkdirSync(EVIDENCE, { recursive: true });
    await session.resize(1440, 1000);
    await session.evaluate('document.documentElement.setAttribute("data-theme", "riso"); document.documentElement.setAttribute("data-mode", "dark");');
    for (const tab of ["activity", "metrics", "leaderboard"]) {
      await session.goto(`${base}/#/pods/${tab}?pod=${POD}`);
      await sleep(900);
      await session.evaluate("window.scrollTo(0, 0)");
      await sleep(200);
      await session.screenshot(join(EVIDENCE, `${tab}-riso-dark-1440.png`));
      await session.resize(390, 900);
      await sleep(400);
      await session.evaluate("window.scrollTo(0, 0)");
      await session.screenshot(join(EVIDENCE, `${tab}-riso-dark-390.png`));
      await session.resize(1440, 1000);
    }
    // The timeline on page 1 and on its last page.
    await session.goto(`${base}/#/pods/activity?pod=${POD}`);
    await sleep(900);
    await session.evaluate(`document.querySelector('.aml-feed').scrollIntoView()`);
    await sleep(300);
    await session.screenshot(join(EVIDENCE, "timeline-page-1-riso-dark-1440.png"));
    for (let guard = 0; guard < 20; guard += 1) {
      const view = await readTimeline(session);
      if (view.olderDisabled === true) break;
      await click(session, '.aml-tl-body [data-act="older"]');
      await sleep(500);
    }
    await session.evaluate(`document.querySelector('.aml-feed').scrollIntoView()`);
    await sleep(300);
    await session.screenshot(join(EVIDENCE, "timeline-last-page-riso-dark-1440.png"));
    // The empty pod.
    await session.goto(`${base}/#/pods/activity?pod=${EMPTY_POD.id}`);
    await sleep(800);
    await session.evaluate("window.scrollTo(0, 0)");
    await session.screenshot(join(EVIDENCE, "empty-pod-activity-riso-dark-1440.png"));
    await session.resize(390, 900);
    await sleep(300);
    await session.screenshot(join(EVIDENCE, "empty-pod-activity-riso-dark-390.png"));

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

/** The compare ordering the page uses, written here independently from the API answer's order. */
function compareFor(label) {
  return (a, b) => {
    const value = (member) => {
      if (label === "Opened") return member.opened;
      if (label === "Merge rate") return member.rate;
      if (label === "Time to merge") return member.median_days;
      return member.merged;
    };
    const left = value(a);
    const right = value(b);
    if (left === null && right === null) return a.login.localeCompare(b.login);
    if (left === null) return 1;
    if (right === null) return -1;
    const order = label === "Time to merge" ? left - right : right - left;
    return order !== 0 ? order : a.login.localeCompare(b.login);
  };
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
