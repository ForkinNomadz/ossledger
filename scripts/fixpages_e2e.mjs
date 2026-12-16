#!/usr/bin/env node
/**
 * The FIX-PAGES browser run: the six fixes from the 14 Dec page audit, measured in a real Chrome
 * against a real Worker and a real local D1.
 *
 * What it proves that the node suite cannot:
 *   - FP-1: at 390, in all six looks, every data table on Overview, the five Pull requests tabs,
 *     Alerts, the pod's Metrics tab, Find work and Stats is stacked, no column is narrower than
 *     60px, no row is taller than 320px, and every action button is inside the viewport;
 *   - FP-2: in all six looks, at 390 and 1440, the current tab's text meets 4.5:1 against what is
 *     actually drawn behind it (the marker is hidden at a phone width, so the tab carries it);
 *   - FP-3: Find work's rows show each task's points, where they came from, its done-when line,
 *     and the list sorts by points, matching the API's own numbers;
 *   - FP-4: Overview's "Your pod" strip shows the review count, the offered rotation turn with
 *     its days left and the credit balance, each linking to its tab;
 *   - FP-5: Show more walks 450 alerts once each, in order, under a filter too, and "Mark all
 *     450 as read" names the count and asks once before marking every one of them;
 *   - FP-6: Lessons prints "Nothing is waiting for a decision." once.
 *
 *   node scripts/fixpages_e2e.mjs              # run, print a summary, exit non-zero on failure
 *   node scripts/fixpages_e2e.mjs --keep       # keep the local databases behind for a look
 *   node scripts/fixpages_e2e.mjs --shots [dir]  # only the four report screenshots, into dir
 *
 * Nothing here touches the owner's GitHub account: there is no real GitHub in the loop.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, journal, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { fixpagesSeedSql, FIXTURE, FIXTURE_POD, ALERT_TOTAL } from "../fixtures/fixpages-seed.mjs";
import { assertSeedValid } from "../fixtures/seed-check.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FIX-PAGES");
const KEEP = process.argv.includes("--keep");
const SHOTS_INDEX = process.argv.indexOf("--shots");
const SHOTS_ONLY = SHOTS_INDEX !== -1;
const SHOTS_DIR = SHOTS_ONLY ? (process.argv[SHOTS_INDEX + 1] ?? EVIDENCE) : EVIDENCE;

// FIX-PAGES reads these; the defaults sit outside every other run's block (m2u 8810-8834, lane B
// 8850-8869, the reviewer 8793-8809), so two runs can never answer each other's requests.
const APP_PORT = Number(process.env.FIXPAGES_PORT ?? 8880);
const CDP_PORT = Number(process.env.FIXPAGES_CDP_PORT ?? 9480);

const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

const THEMES = ["riso", "ember", "tide"];
const MODES = ["light", "dark"];

/* --------------------------------------------------------------------------- */
/* Boot                                                                         */
/* --------------------------------------------------------------------------- */

function fakeGitHub() {
  return standInGitHub({ identity: FIXTURE, answer: () => false });
}

async function startApp(githubBase) {
  await assertPortFree(APP_PORT);
  const instanceUrl = `http://127.0.0.1:${APP_PORT}`;
  const seededAt = new Date().toISOString();
  const seedText = fixpagesSeedSql(seededAt);
  // A14: a fixture that breaks the schema's or the API's own rules stops the run here, before a
  // browser opens, instead of being repeated faithfully by every page.
  assertSeedValid(seedText, "FIX-PAGES", { now: seededAt });
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-fixpages-db-", seedText });

  const worker = await startWorker({
    root: ROOT,
    port: APP_PORT,
    persistTo: persist,
    vars: [
      "ENVIRONMENT:development",
      `GITHUB_API_BASE:${githubBase}`,
      `GITHUB_OAUTH_BASE:${githubBase}`,
      "OAUTH_CLIENT_ID:local-test-client",
      "OAUTH_CLIENT_SECRET:local-test-secret",
      `INSTANCE_URL:${instanceUrl}`,
      `TOKEN_KEY_1:${TOKEN_KEY}`,
      `OWNER_GITHUB_ID:${FIXTURE.githubId}`,
    ],
  });
  return { child: worker.child, persist, childLog: worker.log };
}

/* --------------------------------------------------------------------------- */
/* Colour maths, for FP-2                                                       */
/* --------------------------------------------------------------------------- */

/**
 * @param {string} value
 * @returns {{ r: number, g: number, b: number, a: number } | null}
 */
function parseColour(value) {
  const match = /rgba?\(([^)]+)\)/.exec(value);
  if (match === null) return null;
  const parts = (match[1] ?? "").split(",").map((part) => Number.parseFloat(part.trim()));
  if (parts.length < 3 || parts.some((part) => !Number.isFinite(part))) return null;
  return { r: parts[0] ?? 0, g: parts[1] ?? 0, b: parts[2] ?? 0, a: parts[3] ?? 1 };
}

/** @param {{ r: number, g: number, b: number }} colour */
function luminance(colour) {
  const channel = (/** @type {number} */ value) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(colour.r) + 0.7152 * channel(colour.g) + 0.0722 * channel(colour.b);
}

/**
 * @param {{ r: number, g: number, b: number }} foreground
 * @param {{ r: number, g: number, b: number }} background
 */
function contrastRatio(foreground, background) {
  const a = luminance(foreground);
  const b = luminance(background);
  const [light, dark] = a >= b ? [a, b] : [b, a];
  return (light + 0.05) / (dark + 0.05);
}

/**
 * @param {{ r: number, g: number, b: number, a: number }} over
 * @param {{ r: number, g: number, b: number }} under
 */
function composite(over, under) {
  const mix = (/** @type {number} */ top, /** @type {number} */ bottom) => top * over.a + bottom * (1 - over.a);
  return { r: mix(over.r, under.r), g: mix(over.g, under.g), b: mix(over.b, under.b) };
}

/**
 * What is actually drawn behind an element: its own background and every ancestor's, composited
 * up from the first opaque one. A translucent token (Tide's nav fill, an rgba hover) is mixed over
 * what is beneath it rather than read as a solid colour.
 * @param {string[]} chain  computed background colours, the element first
 * @returns {{ r: number, g: number, b: number }}
 */
function surfaceBehind(chain) {
  let surface = { r: 255, g: 255, b: 255 };
  let first = chain.length;
  for (let index = 0; index < chain.length; index += 1) {
    const colour = parseColour(chain[index] ?? "");
    if (colour !== null && colour.a >= 0.999) {
      surface = { r: colour.r, g: colour.g, b: colour.b };
      first = index;
      break;
    }
  }
  for (let index = first - 1; index >= 0; index -= 1) {
    const colour = parseColour(chain[index] ?? "");
    if (colour !== null && colour.a > 0) surface = composite(colour, surface);
  }
  return surface;
}

/* --------------------------------------------------------------------------- */
/* Page helpers                                                                 */
/* --------------------------------------------------------------------------- */

/** @param {import("./cdp.mjs").Session} session */
async function setLook(session, theme, mode) {
  await session.evaluate(
    `fetch("/api/v1/me/appearance", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ variant: ${JSON.stringify(theme)}, mode: ${JSON.stringify(mode)} }) }).then((r) => r.status)`,
  );
  await sleep(80);
}

/** @param {import("./cdp.mjs").Session} session */
async function settle(session) {
  await sleep(120);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const busy = await session.evaluate('document.querySelector("#main")?.classList.contains("enter") === true');
    if (busy !== true) break;
    await sleep(60);
  }
  await sleep(80);
}

/** @param {import("./cdp.mjs").Session} session @param {string} base @param {string} hash */
async function open(session, base, hash) {
  await session.goto(`${base}/${hash}`);
  await session.waitFor('document.querySelector("#main") !== null && document.querySelector(".ph h1") !== null', {
    label: `the page ${hash}`,
  });
  await settle(session);
}

/* --------------------------------------------------------------------------- */
/* FP-5: Show more and mark-all                                                  */
/* --------------------------------------------------------------------------- */

/** Walk the history through the API with the cursor, exactly as the page does. @param {import("./cdp.mjs").Session} session */
async function walkAlerts(session, kind) {
  /** @type {any[]} */
  const rows = [];
  let cursor = null;
  for (let guard = 0; guard < 20; guard += 1) {
    const query = `/api/v1/alerts/history?limit=200${kind === "" ? "" : `&kind=${encodeURIComponent(kind)}`}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
    const page = await session.fetchJson(query);
    rows.push(...page.rows);
    if (page.has_more !== true) break;
    cursor = page.next_cursor;
  }
  return rows;
}

/** @param {import("./cdp.mjs").Session} session @param {string} base */
async function alertsPaging(session, base) {
  say("");
  say("FP-5: Alerts reach every row, and mark-all names what it marks");
  await open(session, base, "#/alerts");
  await session.waitFor('document.querySelectorAll("#main tbody tr").length === 200', { label: "the first page of alerts" });

  const firstNote = await session.evaluate('document.querySelector("#main .tools .hint")?.textContent ?? ""');
  check(firstNote === `Showing 200 of ${ALERT_TOTAL}.`, "the first page says 200 of 450", firstNote);

  const walked = await walkAlerts(session, "");
  check(walked.length === ALERT_TOTAL, "the API's cursor walk reaches all 450 alerts", String(walked.length));
  check(new Set(walked.map((row) => row.id)).size === ALERT_TOTAL, "the API's cursor walk reaches each one once");

  /** Read the row texts and the note from the page. */
  const drawn = async () =>
    JSON.parse(
      String(
        await session.evaluate(`JSON.stringify({
          rows: [...document.querySelectorAll("#main tbody tr td:first-child")].map((td) => td.textContent),
          note: document.querySelector("#main .tools .hint")?.textContent ?? "",
          more: document.querySelector("[data-alert-more]") !== null,
        })`),
      ),
    );

  /** The text one alert row's first cell draws. @param {any} row */
  const rowText = (row) => `${row.kind_label} ${row.text}${row.seen ? " · read" : " · new"}`;

  let view = await drawn();
  check(view.rows.length === 200, "the page draws the first 200 alerts", String(view.rows.length));
  check(view.more === true, "the page offers Show more while there are more");

  await session.click("[data-alert-more]");
  await session.waitFor('document.querySelectorAll("#main tbody tr").length !== 200', { label: "the second page of alerts" });
  view = await drawn();
  check(view.rows.length === 400, "Show more appends the second page, keeping the first", String(view.rows.length));
  check(view.note === `Showing 400 of ${ALERT_TOTAL}.`, "the count follows the rows shown", view.note);
  check(
    view.rows.every((text, index) => text === rowText(walked[index])),
    "the 400 rows are the API's first 400, in its order",
    view.rows[7],
  );

  const beforeThird = view.rows.length;
  await session.click("[data-alert-more]");
  await session.waitFor(`document.querySelectorAll("#main tbody tr").length !== ${beforeThird}`, { label: "the third page of alerts" });
  view = await drawn();
  check(view.rows.length === 450, "Show more appends the third page: every alert", String(view.rows.length));
  check(view.more === false, "Show more is gone when every alert is on the page");
  check(
    view.rows.every((text, index) => text === rowText(walked[index])),
    "the 450 rows are the API's 450, in its order",
    view.rows[447],
  );
  check(view.note === `Showing 450 of ${ALERT_TOTAL}.`, "the count ends at 450 of 450", view.note);

  // The filter keeps its own paging: review is 250, so two pages.
  await open(session, base, "#/alerts?kind=review");
  await session.waitFor('document.querySelectorAll("#main tbody tr").length === 200', { label: "the filtered first page" });
  const filteredFirst = await drawn();
  check(filteredFirst.note === "Showing 200 of 250, filtered to Review.", "the filtered page says 200 of 250 Review", filteredFirst.note);
  await session.click("[data-alert-more]");
  await session.waitFor('document.querySelectorAll("#main tbody tr").length !== 200', { label: "the filtered second page" });
  const filteredWalk = await walkAlerts(session, "review");
  const filteredView = await drawn();
  check(
    filteredView.rows.length === 250 && filteredView.rows.every((text, index) => text === rowText(filteredWalk[index])),
    "Show more under a filter walks that filter's 250 in order",
    String(filteredView.rows.length),
  );
  check((await session.evaluate('document.querySelector("[data-alert-more]") !== null')) === false, "no Show more under the filter at the end");

  // Mark all: names all 450 (not the 200 on screen) and asks once.
  await open(session, base, "#/alerts");
  await session.waitFor('document.querySelectorAll("#main tbody tr").length === 200', { label: "back to the unfiltered page" });
  const label = await session.evaluate('document.querySelector("[data-readall]")?.textContent ?? ""');
  check(label === `Mark all ${ALERT_TOTAL} as read`, "the mark-all button names all 450, not the page", String(label));
  await session.click("[data-readall]");
  await session.waitFor('document.querySelector("#main .confirm") !== null', { label: "the mark-all question" });
  const question = await session.evaluate('document.querySelector("#main .confirm span")?.textContent ?? ""');
  check(/Mark all 450 unseen alerts as read\?/.test(question), "the question names all 450", question);
  const marked = await session.evaluate(`(() => {
    const button = [...document.querySelectorAll("#main .confirm button")].find((entry) => entry.textContent.trim() === "Mark all 450 as read");
    if (button === undefined) return false;
    button.click();
    return true;
  })()`);
  check(marked === true, "the question offers the same count as its confirm");
  // 450 marks are 450 small requests in sequence, then a reload: give it room.
  await session.waitFor('document.querySelector("#main .ch .hint")?.textContent === "0 new"', {
    label: "zero unread after mark-all",
    timeout: 90_000,
  });
  const afterRead = await session.fetchJson("/api/v1/alerts");
  check(afterRead.unread_total === 0, "mark-all marked all 450, not just the 200 shown", String(afterRead.unread_total));
  const historyAfter = await session.fetchJson("/api/v1/alerts/history");
  check(historyAfter.total === ALERT_TOTAL, "marking read does not delete any alert", String(historyAfter.total));
}

/* --------------------------------------------------------------------------- */
/* FP-6, FP-3, FP-4: the pages' own state                                        */
/* --------------------------------------------------------------------------- */

/** @param {import("./cdp.mjs").Session} session @param {string} base */
async function lessonsOnce(session, base) {
  say("");
  say("FP-6: Lessons says it once");
  await open(session, base, "#/lessons");
  const text = await session.evaluate('document.querySelector("#main")?.textContent ?? ""');
  const occurrences = String(text).split("Nothing is waiting for a decision.").length - 1;
  check(occurrences === 1, "the empty sentence appears once", String(occurrences));
}

/** @param {import("./cdp.mjs").Session} session @param {string} base */
async function findWorkPoints(session, base) {
  say("");
  say("FP-3: Find work shows points, their source, the done-when line and sorts by points");
  await open(session, base, "#/work");
  await session.waitFor('document.querySelector("#main [data-card=issues] tbody tr") !== null', { label: "the issues table" });

  const tasks = (await session.fetchJson(`/api/v1/spaces/${FIXTURE_POD.id}/tasks`)).tasks;
  /** @type {Record<number, any>} */
  const byNumber = {};
  for (const task of tasks) byNumber[task.issue_number] = task;

  const read = async () =>
    JSON.parse(
      String(
        await session.evaluate(`JSON.stringify([...document.querySelectorAll("#main [data-card=issues] tbody tr")].map((tr) => ({
          issue: tr.children[0]?.textContent ?? "",
          points: tr.children[2]?.textContent ?? "",
        })))`),
      ),
    );

  let rows = await read();
  check(rows.length === 4, "the pod's four open issues are listed", String(rows.length));

  /** @param {number} number */
  const rowFor = (number) => rows.find((row) => row.issue.includes(`#${number}`));
  const labelled = rowFor(201);
  const owned = rowFor(202);
  const none = rowFor(203);
  const claimed = rowFor(204);

  check(labelled?.points.includes(byNumber[201].points_display), "the labelled task shows the server's points", String(labelled?.points));
  check(/from a points label/.test(labelled?.points ?? ""), "the labelled task says its points come from a label", String(labelled?.points));
  check(/Done when: The retry loop stops after three attempts/.test(labelled?.issue ?? ""), "the labelled task shows its done-when line", String(labelled?.issue));
  check(owned?.points.includes(byNumber[202].points_display) && /set by the pod owner/.test(owned?.points ?? ""), "the owner-set task shows the owner's number and says so", String(owned?.points));
  check(/No points/.test(none?.points ?? ""), "a task with no points says so plainly", String(none?.points));
  check(claimed?.points.includes(byNumber[204].points_display) && /agreed when it was claimed/.test(claimed?.points ?? ""), "the claimed task shows the points frozen on the claim", String(claimed?.points));

  // Sort by points: 7, 5, 4, none.
  await session.evaluate(`(() => {
    const select = document.querySelector("[data-work-sort]");
    select.value = "points";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  rows = await read();
  const order = rows.map((row) => row.issue.match(/#(2\d\d)/)?.[1] ?? "?");
  check(order.join(",") === "201,202,204,203", "sorting by points puts 7, 5, 4 and none in order", order.join(","));
}

/** @param {import("./cdp.mjs").Session} session @param {string} base */
async function yourPod(session, base) {
  say("");
  say("FP-4: Overview's Your pod strip shows the real state");
  await open(session, base, "#/overview");
  const payload = await session.fetchJson("/api/v1/overview");
  const cardText = String(await session.evaluate('document.querySelector(\'[data-tour="overview-pod"]\')?.textContent ?? ""'));
  const links = JSON.parse(
    String(
      await session.evaluate(
        'JSON.stringify([...document.querySelectorAll(\'[data-tour="overview-pod"] a\')].map((a) => a.getAttribute("href")))',
      ),
    ),
  );

  check(payload.pod !== null && payload.pod !== undefined, "the overview read carries the pod's state");
  check(cardText.includes(String(payload.pod.rotation.display)), "the rotation line is the API's own sentence", cardText.slice(0, 120));
  check(payload.pod.rotation.display === "Offered on acme/docs, 5 days left", "the offered turn names the repository and the days left", payload.pod.rotation.display);
  check(cardText.includes(String(payload.pod.credits.balance)), "the credit line is the API's own balance", String(payload.pod.credits.balance));
  check(/Reviews requested from you\s*1(?!\d)/.test(cardText.replace(/\s+/g, " ")), "the review line shows the count", cardText.replace(/\s+/g, " ").slice(0, 160));
  check(!/Take it, pass it, or skip the repository/.test(cardText), "the strip no longer shows the old fixed label");
  check(!/And every entry behind it/.test(cardText), "the credits line no longer shows the old fixed label");
  const podParam = `?pod=${FIXTURE_POD.id}`;
  check(links.filter((href) => href.endsWith(podParam)).length === 3, "each of the three lines links to its tab in that pod", links.join(" "));
}

/* --------------------------------------------------------------------------- */
/* FP-2: the current tab is readable                                             */
/* --------------------------------------------------------------------------- */

const TAB_PAGES = [
  { hash: "#/prs/needs", label: "Pull requests" },
  { hash: "#/pods/activity", label: "a pod tab" },
  { hash: "#/work", label: "Find work" },
];

/** @param {import("./cdp.mjs").Session} session @param {string} base */
async function measureTab(session) {
  return JSON.parse(
    String(
      await session.evaluate(`(() => {
        const tab = document.querySelector('.tabs a[aria-current="page"]');
        if (tab === null) return JSON.stringify({ error: "no current tab" });
        const chain = [];
        let node = tab;
        while (node !== null) {
          chain.push(getComputedStyle(node).backgroundColor);
          node = node.parentElement;
        }
        const marker = document.querySelector(".tabs .fx-ind");
        const rect = (element) => {
          const r = element.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        };
        const markerStyle = marker === null ? null : getComputedStyle(marker);
        return JSON.stringify({
          text: getComputedStyle(tab).color,
          chain,
          tabRect: rect(tab),
          marker: marker === null ? "absent" : markerStyle.display,
          markerRect: marker === null ? null : rect(marker),
          markerColour: marker === null ? "" : markerStyle.backgroundColor,
          markerImage: marker === null ? "" : markerStyle.backgroundImage,
          label: tab.textContent.trim(),
        });
      })()`),
    ),
  );
}

/**
 * What is actually painted behind the tab: the ancestor surface, and - where the sliding marker
 * is drawn - the marker's own fill over that surface. A gradient marker yields one candidate per
 * colour it names, and the worst of them has to pass: a label cannot rely on the lucky end.
 * @param {any} sample
 * @returns {{ r: number, g: number, b: number }[]}
 */
function surfacesBehindTab(sample) {
  const base = surfaceBehind(sample.chain);
  if (sample.marker === "none" || sample.marker === "absent" || sample.markerRect === null) return [base];
  const tab = sample.tabRect;
  const marker = sample.markerRect;
  const overlapWidth = Math.min(tab.right, marker.right) - Math.max(tab.left, marker.left);
  const overlapHeight = Math.min(tab.bottom, marker.bottom) - Math.max(tab.top, marker.top);
  const tabArea = Math.max(1, (tab.right - tab.left) * (tab.bottom - tab.top));
  // The marker covers the tab, so it - not the bare card - is what the label is painted on.
  if (overlapWidth <= 0 || overlapHeight <= 0 || (overlapWidth * overlapHeight) / tabArea < 0.5) return [base];
  const candidates = [];
  /** @param {{ r: number, g: number, b: number, a: number }} colour */
  const over = (colour) => composite(colour, base);
  const solid = parseColour(sample.markerColour);
  if (solid !== null && solid.a > 0) candidates.push(over(solid));
  for (const match of String(sample.markerImage).matchAll(/rgba?\([^)]+\)/g)) {
    const colour = parseColour(match[0]);
    if (colour !== null && colour.a > 0) candidates.push(over(colour));
  }
  return candidates.length === 0 ? [base] : candidates;
}

/** @param {import("./cdp.mjs").Session} session @param {string} base */
async function tabReadability(session, base) {
  say("");
  say("FP-2: the current tab's label is readable at 390 and 1440, in all six looks");
  let worst = 99;
  for (const theme of THEMES) {
    for (const mode of MODES) {
      await setLook(session, theme, mode);
      for (const page of TAB_PAGES) {
        for (const width of [1440, 390]) {
          await session.resize(width, 900);
          await open(session, base, page.hash);
          const sample = await measureTab(session);
          if (sample.error !== undefined) {
            check(false, `${theme}/${mode} ${page.label} @${width}: a current tab is marked`, String(sample.error));
            continue;
          }
          const ink = parseColour(sample.text);
          const surfaces = surfacesBehindTab(sample);
          let ratio = 99;
          for (const surface of surfaces) {
            ratio = ink === null ? 0 : Math.min(ratio, contrastRatio(composite(ink, surface), surface));
          }
          worst = Math.min(worst, ratio);
          const drawn = surfaces
            .map((surface) => `rgb(${Math.round(surface.r)}, ${Math.round(surface.g)}, ${Math.round(surface.b)})`)
            .join(" / ");
          check(
            ratio >= 4.5,
            `${theme}/${mode} ${page.label} @${width}: the current tab's label meets AA`,
            `${ratio.toFixed(2)}:1 ${sample.text} on ${drawn}`,
          );
          if (width === 390) {
            check(
              sample.marker === "none" || sample.marker === "absent",
              `${theme}/${mode} ${page.label} @390: the marker is hidden so the tab carries the look`,
              `marker ${sample.marker}`,
            );
          }
        }
      }
    }
  }
  say(`      worst current-tab contrast across every look and width: ${worst.toFixed(2)}:1`);
}

/* --------------------------------------------------------------------------- */
/* FP-1: tables stack at 390                                                     */
/* --------------------------------------------------------------------------- */

const TABLE_PAGES = [
  { hash: "#/overview", label: "Overview" },
  { hash: "#/prs/needs", label: "Pull requests - Needs you" },
  { hash: "#/prs/waiting", label: "Pull requests - Waiting on maintainers" },
  { hash: "#/prs/own", label: "Pull requests - In your own repos" },
  { hash: "#/prs/finished", label: "Pull requests - Finished" },
  { hash: "#/prs/hidden", label: "Pull requests - Hidden" },
  { hash: "#/alerts", label: "Alerts" },
  // pod Metrics was rebuilt in FEAT-AML as cards (no table): the table rule no longer applies to
  // it, and its 390 layout is checked for sideways scroll and actions inside the viewport instead.
  { hash: "#/pods/metrics", label: "pod Metrics", cards: true },
  { hash: "#/work", label: "Find work" },
  { hash: "#/stats", label: "Stats" },
];

/** Measure every table on the page at the current width. @param {import("./cdp.mjs").Session} session */
async function measureTables(session) {
  return JSON.parse(
    String(
      await session.evaluate(`(() => {
        const main = document.querySelector("#main");
        const out = { stacked: 0, unstacked: 0, tables: 0, minColumn: 999, maxRow: 0, wideActions: [], sideways: 0 };
        out.sideways = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
        for (const table of main.querySelectorAll("table")) {
          const rows = [...table.querySelectorAll("tbody tr")];
          if (rows.length === 0) continue;
          out.tables += 1;
          const isStacked = getComputedStyle(rows[0]).display === "block";
          if (!isStacked) { out.unstacked += 1; continue; }
          out.stacked += 1;
          for (const tr of rows) {
            out.maxRow = Math.max(out.maxRow, tr.getBoundingClientRect().height);
            for (const td of [...tr.children]) {
              if (td.tagName !== "TD") continue;
              if (td.textContent.trim() === "" && td.querySelector("button") === null) continue;
              const style = getComputedStyle(td);
              const rect = td.getBoundingClientRect();
              const before = getComputedStyle(td, "::before");
              let label = 0;
              if (before.content !== "none" && before.content !== "normal" && before.content !== '""') {
                label = parseFloat(before.width) || 0;
              }
              const gap = label > 0 ? parseFloat(style.columnGap || style.gap) || 0 : 0;
              const content = rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - label - gap;
              out.minColumn = Math.min(out.minColumn, content);
            }
          }
        }
        for (const button of main.querySelectorAll("button, a.btn")) {
          const rect = button.getBoundingClientRect();
          if (rect.width < 2 || rect.height < 2) continue;
          if (rect.left < -0.5 || rect.right > window.innerWidth + 0.5) {
            out.wideActions.push((button.textContent || "").trim().slice(0, 30) + " " + Math.round(rect.left) + ".." + Math.round(rect.right));
          }
        }
        return JSON.stringify(out);
      })()`),
    ),
  );
}

/** @param {import("./cdp.mjs").Session} session @param {string} base */
async function tablesAt390(session, base) {
  say("");
  say("FP-1: tables stack at 390, in all six looks");
  await session.resize(390, 900);
  let lowest = 999;
  let tallest = 0;
  for (const theme of THEMES) {
    for (const mode of MODES) {
      await setLook(session, theme, mode);
      for (const page of TABLE_PAGES) {
        await open(session, base, page.hash);
        const measured = await measureTables(session);
        lowest = Math.min(lowest, measured.minColumn);
        tallest = Math.max(tallest, measured.maxRow);
        const label = `${theme}/${mode} ${page.label} @390`;
        if (page.cards === true) {
          // The rebuilt pod Metrics tab has cards, not a table (FEAT-AML): the table rule's own
          // purpose on this page - nothing squeezed or pushed out of the viewport - still holds.
          check(measured.wideActions.length === 0, `${label}: every action button is inside the viewport`, measured.wideActions.join(", "));
          check(measured.sideways === 0, `${label}: no sideways scroll`, `${measured.sideways}px`);
          continue;
        }
        check(measured.tables > 0, `${label}: the page has a table to measure`, String(measured.tables));
        check(measured.unstacked === 0, `${label}: every table is stacked`, `${measured.unstacked} not stacked`);
        check(measured.minColumn >= 60, `${label}: no column narrower than 60px`, `${measured.minColumn.toFixed(0)}px`);
        check(measured.maxRow <= 320, `${label}: no row taller than 320px`, `${measured.maxRow.toFixed(0)}px`);
        check(measured.wideActions.length === 0, `${label}: every action button is inside the viewport`, measured.wideActions.join(", "));
        check(measured.sideways === 0, `${label}: no sideways scroll`, `${measured.sideways}px`);
      }
    }
  }
  say(`      narrowest column across every look and page: ${lowest.toFixed(0)}px; tallest row: ${tallest.toFixed(0)}px`);
}

/* --------------------------------------------------------------------------- */
/* Screenshots for the report                                                    */
/* --------------------------------------------------------------------------- */

const SHOT_PAGES = [
  { hash: "#/prs/needs", label: "pull-requests" },
  { hash: "#/overview", label: "overview" },
  { hash: "#/work", label: "find-work" },
  { hash: "#/alerts", label: "alerts" },
];

/**
 * A taller capture than the viewport, clipped to the page's own width and capped so a 200-row
 * Alerts page is not a 30,000px PNG. `captureBeyondViewport` paints what is below the fold.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} path
 * @param {number} cap
 */
async function tallScreenshot(session, path, cap) {
  const metrics = await session.send("Page.getLayoutMetrics", {});
  const width = Math.ceil(metrics.cssContentSize?.width ?? 390);
  const height = Math.min(cap, Math.ceil(metrics.cssContentSize?.height ?? cap));
  const result = await session.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  writeFileSync(path, Buffer.from(result.data, "base64"));
}

/** @param {import("./cdp.mjs").Session} session @param {string} base @param {string} dir */
async function reportShots(session, base, dir) {
  mkdirSync(dir, { recursive: true });
  await setLook(session, "riso", "dark");
  for (const width of [1440, 390]) {
    await session.resize(width, 900);
    for (const page of SHOT_PAGES) {
      await open(session, base, page.hash);
      await tallScreenshot(session, join(dir, `${page.label}-riso-dark-${width}.png`), width === 390 ? 1800 : 1100);
    }
  }
  await session.resize(1440, 900);
  say(`      screenshots written to ${dir}`);
}

/* --------------------------------------------------------------------------- */
/* The run                                                                       */
/* --------------------------------------------------------------------------- */

async function main() {
  const github = await fakeGitHub();
  let app = null;
  let chrome = null;
  try {
    say(`Stand-in GitHub on ${github.url}`);
    app = await startApp(github.url);
    say(`Worker on http://127.0.0.1:${APP_PORT} (wrangler dev, local D1)`);

    chrome = await launch({ port: CDP_PORT });
    say(`Chrome ${chrome.version}`);
    const session = chrome.session;
    const base = `http://127.0.0.1:${APP_PORT}`;

    await session.goto(`${base}/`);
    await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
    // The guided tour opens by itself on a device's first Overview visit; these journeys are not
    // about it (its own journey is scripts/featt_e2e.mjs), so this device has already seen it.
    await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
    const signedIn = await session.evaluate('document.querySelector(".signin") === null');
    check(signedIn, "signing in through the real OAuth route lands on the dashboard");
    session.resetAudit();

    if (SHOTS_ONLY) {
      await reportShots(session, base, SHOTS_DIR);
    } else {
      const onlyArg = process.argv.find((arg) => arg.startsWith("--only="));
      const only = onlyArg === undefined ? undefined : onlyArg.slice("--only=".length);
      const wants = (/** @type {string} */ name) => only === undefined || only === name;
      if (wants("alerts")) await alertsPaging(session, base);
      if (wants("lessons")) await lessonsOnce(session, base);
      if (wants("work")) await findWorkPoints(session, base);
      if (wants("pod")) await yourPod(session, base);
      if (wants("tabs")) await tabReadability(session, base);
      if (wants("tables")) await tablesAt390(session, base);
      await reportShots(session, base, EVIDENCE);

      say("");
      say("Console and network");
      const audit = session.audit();
      check(audit.console.length === 0, "no console errors", audit.console.map((entry) => entry.text).slice(0, 3).join(" | "));
      check(audit.offOrigin.length === 0, "no request left the origin", audit.offOrigin.map((entry) => entry.url).slice(0, 3).join(" | "));
      check(audit.failed.length === 0, "no failed request", audit.failed.map((entry) => `${entry.status} ${entry.url}`).slice(0, 3).join(" | "));
    }
  } finally {
    if (chrome !== null) await chrome.close();
    if (app !== null) {
      killWorker(app.child);
      if (!KEEP) rmSync(app.persist, { recursive: true, force: true });
    }
    github.close();
  }

  if (SHOTS_ONLY) {
    if (failures.length > 0) {
      console.error(`\n${failures.length} check(s) failed:`);
      for (const failure of failures) console.error(`  - ${failure}`);
      process.exitCode = 1;
    }
    return;
  }

  mkdirSync(EVIDENCE, { recursive: true });
  const summary = [
    "The FIX-PAGES browser run (the six fixes from the 14 Dec page audit).",
    `Chrome headless, a real Worker under wrangler dev, a real local D1, a stand-in GitHub over a socket.`,
    "Nothing left this machine.",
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
