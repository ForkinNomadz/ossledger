#!/usr/bin/env node
/**
 * The feature-lane-R browser run: the rebuilt Reviews tab and the nested side menu, in a real
 * Chrome, against a real Worker and a real local D1.
 *
 * What this run proves that the node suite cannot:
 *
 *   - **the two surfaces**, the four parts of "At a glance", the four sections and the rows, with
 *     every figure compared with the API the page read (so a page that invents a number fails);
 *   - **the owner's bug does not come back**: a filter, a sort, a group, a search, an opened row and
 *     a folded section all leave the card's own nodes in place and start no animation;
 *   - **the whole journey**: ask (and the two refusals), take, finish (refused without a sentence,
 *     then accepted with the credits rising), let go, take back, and asking again after a lapse;
 *   - **the controls**: every dropdown by mouse and by keyboard, the search box, group by project,
 *     the chart's own filters, and no sideways overflow with a dropdown open at 390;
 *   - **the nested side menu**: the indent, the fold, the list surviving a menu redraw, two pods,
 *     and the fold on a phone;
 *
 *   - **the states**: the not-sharing banner with its switch, the loading line, and a failed read
 *     that says so and offers a retry instead of drawing an empty list;
 *   - **remembered view**, the pod switcher, and a pull request that opens here or on GitHub;
 *   - **the markers** on their own items, in all six looks, and reduced motion.
 *
 *   node scripts/featr_e2e.mjs            # run, print a summary, exit non-zero on failure
 *   node scripts/featr_e2e.mjs --keep     # keep the local database behind for a look
 *
 * Nothing here touches the owner's GitHub account: the OAuth stand-in is a local server.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, journal, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { featrSeedSql, EMPTY_POD, FIXTURE, POD, OTHER_POD } from "../fixtures/featr-seed.mjs";
import { assertSeedValid } from "../fixtures/seed-check.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-R");
const KEEP = process.argv.includes("--keep");

const APP_PORT = Number(process.env.FEATR_PORT ?? 8892);
const CDP_PORT = Number(process.env.FEATR_CDP_PORT ?? 9492);

const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

const ME = FIXTURE.login;

/* --------------------------------------------------------------------------- */
/* Boot                                                                         */
/* --------------------------------------------------------------------------- */

async function startApp(options) {
  await assertPortFree(APP_PORT);
  const instanceUrl = `http://127.0.0.1:${APP_PORT}`;
  const seededAt = new Date().toISOString();
  const seedText = featrSeedSql(seededAt);
  assertSeedValid(seedText, "feature lane R", { now: seededAt });
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-featr-db-", seedText });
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

/* --------------------------------------------------------------------------- */
/* Page helpers                                                                 */
/* --------------------------------------------------------------------------- */

/**
 * Click the first button whose own text is exactly `label`, inside `within`.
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

/** @param {any} session @param {string} selector @param {string} value */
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

/** @param {any} session @param {string} selector */
async function clickSelector(session, selector) {
  return Boolean(
    await session.evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return false;
      node.click();
      return true;
    })()`),
  );
}

/** @param {any} session @param {string} selector */
async function focus(session, selector) {
  return Boolean(await session.evaluate(`(() => { const n = document.querySelector(${JSON.stringify(selector)}); if (!n) return false; n.focus(); return true; })()`));
}

/** @param {any} session @param {string} expression */
async function json(session, expression) {
  return JSON.parse(String(await session.evaluate(`JSON.stringify(${expression})`)));
}

const has = (text) => `document.body.textContent.includes(${JSON.stringify(text)})`;

/**
 * The animations running on At a glance's own marks: a rebuilt card puts its chart back, and a
 * fill that replays shows up here. The waiting badge's pulse is meant to run for ever, so it is
 * not counted - the question is whether a *click* started something.
 */
const RUNNING = `(() => {
  const card = document.querySelector(".rev-glance");
  if (!card) return -1;
  let running = 0;
  for (const node of card.querySelectorAll(".rev-fill, .bar-v, .rev-bar-you, .stackbar i, .spark i")) {
    running += node.getAnimations().filter((entry) => entry.playState === "running").length;
  }
  return running;
})()`;

/** The tab's own state, as the DOM and the API show it. */
async function readTab(session) {
  return json(
    session,
    `(() => {
      const tab = document.querySelector('[data-card="reviews"]');
      if (!tab) return { present: false };
      const glance = tab.querySelector(".rev-glance");
      const rows = [...tab.querySelectorAll(".rev-row")];
      const sections = [...tab.querySelectorAll(".rev-section")].map((node) => ({
        title: node.querySelector(".rev-section-title")?.textContent ?? node.querySelector(".rev-proj span")?.textContent ?? "",
        count: node.querySelector(".rev-count")?.textContent ?? "",
        folded: node.querySelector(".rev-section-head")?.getAttribute("aria-expanded") === "false",
        rows: node.querySelectorAll(".rev-row").length,
      }));
      return {
        present: true,
        cards: tab.querySelectorAll("section.card").length,
        glance: glance !== null,
        waiting: glance?.querySelector('[data-figure="waiting"]')?.textContent ?? null,
        credits: glance?.querySelector('[data-figure="review-credits"]')?.textContent ?? null,
        parts: [...(glance?.querySelectorAll(".rev-glance-grid > .rev-g") ?? [])].map((node) => node.querySelector("h3")?.textContent ?? ""),
        facts: [...(glance?.querySelectorAll(".rev-facts dd") ?? [])].map((node) => node.textContent),
        finished: glance?.querySelector('[data-figure="finished"]')?.textContent ?? null,
        onDesk: glance?.querySelector('[data-figure="on-desk"]')?.textContent ?? null,
        weeks: [...(glance?.querySelectorAll(".rev-chart .col") ?? [])].map((node) => node.querySelector(".num")?.textContent ?? ""),
        weekLabels: [...(glance?.querySelectorAll(".rev-chart .lab") ?? [])].map((node) => node.textContent),
        projects: [...(glance?.querySelectorAll(".rev-projectbar") ?? [])].map((node) => ({
          name: node.querySelector(".rev-proj span")?.textContent ?? "",
          count: node.querySelector("b")?.textContent ?? "",
          zero: node.classList.contains("zero"),
        })),
        sections,
        rows: rows.map((node) => ({
          id: node.dataset.key,
          title: node.querySelector(".rev-title")?.textContent ?? "",
          repo: node.querySelector(".rev-proj span")?.textContent ?? "",
          status: node.querySelector(".rev-badge")?.textContent ?? "",
          time: node.querySelector(".rev-time")?.textContent ?? "",
          open: node.classList.contains("open"),
          edge: getComputedStyle(node).borderLeftColor,
        })),
        chips: [...tab.querySelectorAll(".rev-clear")].map((node) => node.textContent),
        text: tab.textContent,
      };
    })()`,
  );
}

/* --------------------------------------------------------------------------- */
/* The run                                                                      */
/* --------------------------------------------------------------------------- */

async function main() {
  const github = await standInGitHub({ identity: FIXTURE, token: "gho_local_featr_token" });
  const githubBase = github.url;

  /** @type {any} */
  let app = null;
  /** @type {any} */
  let chrome = null;
  try {
    say(`Stand-in GitHub on ${githubBase}`);
    app = await startApp({ githubBase });
    say(`Worker on http://127.0.0.1:${APP_PORT} (wrangler dev, local D1)`);

    chrome = await launch({ port: CDP_PORT });
    const session = chrome.session;
    const base = `http://127.0.0.1:${APP_PORT}`;
    const tab = `#/pods/reviews?pod=${POD.id}`;

    await session.goto(`${base}/`);
    await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
    await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
    check(await session.evaluate('document.querySelector(".signin") === null'), "signing in through the real OAuth route lands on the dashboard");

    /** The tab's data as the API tells it, for comparison with what the page drew. */
    const api = () => session.fetchJson(`/api/v1/spaces/${POD.id}/reviews`);

    await session.goto(`${base}/${tab}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "the Reviews tab", timeout: 15_000 });
    await sleep(300);
    session.resetAudit();

    /* ---- two surfaces, four parts ---------------------------------------- */
    const first = await readTab(session);
    check(first.cards === 2, "the tab is two cards and nothing else", String(first.cards));
    check(first.parts.length === 4, "At a glance has four parts", String(first.parts.length));
    check(
      first.parts.join("|") === "Right now|Reviews finished per week|Open requests by project|You",
      "the four parts are not the four the design draws",
      first.parts.join("|"),
    );

    const data = await api();
    check(Number(first.waiting) === Number(data.counts.waiting), "the waiting count is the server's own", `${first.waiting} vs ${data.counts.waiting}`);
    check(first.weeks.length === 7, "the week chart draws seven weeks", String(first.weeks.length));
    check(first.weekLabels[first.weekLabels.length - 1] === "Now", "the chart's last column is not the current week");
    check(
      first.projects.map((project) => project.name).join("|") === data.projects.map((project) => project.repo).join("|"),
      "the project rows are not the pod's repositories, in the pod's order",
    );
    check(first.projects.length === 3, "the project chart does not draw one row per repository", String(first.projects.length));
    check(first.finished === String(data.your_finished.total), "reviews finished is not the server's own", `${first.finished} vs ${data.your_finished.total}`);
    check(Number(first.onDesk) === 1, "on your desk now is not the one request the viewer is holding", first.onDesk);

    const sections = first.sections.map((section) => section.title);
    check(sections.includes("Needs you") && sections.includes("Your requests"), "the list's sections are not the four the design asks for", sections.join("|"));
    const past = first.sections.find((section) => section.title === "Finished and closed");
    check(past !== undefined && past.folded === true, "Finished and closed is not folded when the tab opens");
    check(
      first.sections.find((section) => section.title === "Needs you")?.rows === 3,
      "Needs you does not hold the two up for grabs and the one the viewer is finishing",
      String(first.sections.find((section) => section.title === "Needs you")?.rows),
    );

    /* ---- the evidence: the tab as it opens, before anything is clicked ---- */
    mkdirSync(EVIDENCE, { recursive: true });
    await session.resize(1440, 1000);
    await sleep(400);
    await session.screenshot(join(EVIDENCE, "reviews-riso-dark-1440.png"));
    await session.screenshot(join(EVIDENCE, "menu-riso-dark-1440.png"));
    await session.resize(390, 1000);
    await sleep(300);
    await session.screenshot(join(EVIDENCE, "reviews-riso-dark-390.png"));
    await session.screenshot(join(EVIDENCE, "menu-riso-dark-390.png"));
    await session.resize(1440, 1000);
    await session.goto(`${base}/#/pods/reviews?pod=${EMPTY_POD.id}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-empty") !== null', { label: "a pod with no reviews" });
    await sleep(500);
    await session.screenshot(join(EVIDENCE, "reviews-empty-1440.png"));
    // ...and the tab the run carries on with
    await session.goto(`${base}/${tab}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "the tab again" });
    await sleep(400);
    session.resetAudit();
    say("      screenshots: docs/evidence/FEAT-R/reviews-{riso-dark-1440,riso-dark-390,empty-1440}.png and menu-riso-dark-*.png");

    /* ---- one colour per project, everywhere ------------------------------ */
    const colours = await json(
      session,
      `(() => {
        const chart = {};
        for (const row of document.querySelectorAll(".rev-projectbar")) {
          chart[row.querySelector(".rev-proj span").textContent] = getComputedStyle(row.querySelector(".rev-fill")).backgroundColor;
        }
        const rows = [...document.querySelectorAll(".rev-row")].map((node) => ({
          repo: node.querySelector(".rev-proj span").textContent,
          edge: getComputedStyle(node).borderLeftColor,
        }));
        const off = rows.filter((row) => chart[row.repo] !== row.edge).map((row) => row.repo + " " + row.edge + " vs " + chart[row.repo]);
        return { chart, rows: rows.length, off };
      })()`,
    );
    check(colours.rows > 0, "no row was measured for its project colour");
    check(colours.off.length === 0, "a row's edge is not its project's colour", colours.off.join(" | "));

    /* ---- the owner's bug: nothing replays on a click --------------------- */
    const marked = await session.evaluate(`(() => {
      const card = document.querySelector(".rev-glance");
      const bar = document.querySelector(".rev-projectbar .rev-fill");
      if (!card || !bar) return false;
      card.dataset.keep = "1";
      bar.dataset.keep = "1";
      return true;
    })()`);
    check(marked === true, "the card's own nodes could not be marked before the clicks");
    await sleep(1800); // let the arrival animation finish, so a running one is the click's fault
    check(Number(await session.evaluate(RUNNING)) === 0, "the card is still animating before any click");

    for (const [what, selector] of [
      ["a section fold", '[data-section="mine"]'],
      ["a row opening", ".rev-row .rev-line"],
    ]) {
      await clickSelector(session, selector);
      await sleep(250);
      await clickSelector(session, selector);
    }
    await clickSelector(session, ".rev-projectbar");
    await sleep(250);
    const kept = await session.evaluate(`(() => {
      const card = document.querySelector(".rev-glance");
      const bar = document.querySelector(".rev-projectbar .rev-fill");
      return card?.dataset.keep === "1" && bar?.dataset.keep === "1" && card.isConnected;
    })()`);
    check(kept === true, "a click rebuilt the At a glance card");
    await sleep(900);
    check(Number(await session.evaluate(RUNNING)) === 0, "a click restarted an animation on the card");

    // ...and clearing that project filter leaves the same nodes in place.
    await clickSelector(session, ".rev-clear");
    await sleep(250);
    check(
      (await session.evaluate('document.querySelector(".rev-glance")?.dataset.keep === "1"')) === true,
      "clearing a filter rebuilt the card",
    );

    /* ---- the chart's own filters ----------------------------------------- */
    await clickSelector(session, ".rev-projectbar");
    await sleep(200);
    const byProject = await readTab(session);
    check(byProject.chips.length === 1, "clicking a project did not leave a removable chip", String(byProject.chips.length));
    check(
      byProject.rows.every((row) => row.repo === byProject.projects[0].name) || byProject.rows.length === 0,
      "the project filter left rows from another project",
    );
    await clickSelector(session, ".rev-clear");
    await sleep(200);

    await clickButton(session, "Waiting", ".rev-legend");
    await sleep(250);
    const grabs = await readTab(session);
    check(grabs.text.includes("Up for grabs") || grabs.chips.some((chip) => chip.includes("Up for grabs")), "the legend did not set the Show filter");
    await clickSelector(session, ".rev-clear");
    await sleep(200);

    /* ---- every dropdown, with the mouse and the keyboard ----------------- */
    say("");
    say("The controls");
    for (const [label, option] of [
      ["Show", "My requests"],
      ["Group by", "Project"],
      ["Sort", "Newest"],
      ["Project", null],
    ]) {
      const opened = await session.evaluate(`(() => {
        const wrap = [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === ${JSON.stringify(label)});
        const button = wrap?.querySelector(".rev-dd-btn");
        if (!button) return false;
        button.click();
        return wrap.querySelector(".rev-dd-list")?.hidden === false;
      })()`);
      check(opened === true, `${label}: the mouse does not open the dropdown`);
      await session.press("Escape");
      await sleep(80);
      check(
        (await session.evaluate(`(() => [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === ${JSON.stringify(label)})?.querySelector(".rev-dd-list")?.hidden === true)()`)) === true,
        `${label}: Escape does not close the dropdown`,
      );
      check(
        (await session.evaluate(`document.activeElement?.classList.contains("rev-dd-btn") === true`)) === true,
        `${label}: Escape does not give the focus back to the dropdown's own button`,
      );
      // ...and by keyboard alone: ArrowDown opens, ArrowDown moves, Enter picks.
      await session.press("ArrowDown");
      await sleep(80);
      check(
        (await session.evaluate(`(() => [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === ${JSON.stringify(label)})?.querySelector(".rev-dd-list")?.hidden === false)()`)) === true,
        `${label}: ArrowDown does not open the dropdown`,
      );
      await session.press("ArrowDown");
      await sleep(60);
      const moved = await session.evaluate(`document.activeElement?.getAttribute("role") === "option"`);
      check(moved === true, `${label}: the arrow keys do not move inside the dropdown`);
      if (option !== null) {
        await session.evaluate(`(() => {
          const focus = document.activeElement;
          const list = focus?.closest(".rev-dd-list");
          const wanted = [...(list?.children ?? [])].find((item) => item.textContent.includes(${JSON.stringify(option)}));
          if (wanted) wanted.focus();
          return true;
        })()`);
        await session.press("Enter");
        await sleep(250);
        const after = await readTab(session);
        check(
          after.text.includes(option) || after.chips.some((chip) => chip.includes(option)),
          `${label}: Enter did not pick ${option}`,
        );
        // put it back, so the rest of the run starts from Everything / Status / Most urgent
        await clickSelector(session, ".rev-clear").catch(() => false);
      }
      await session.press("Escape");
      await sleep(80);
    }
    // The three filters are back to where they started.
    await session.evaluate(`(() => {
      for (const [label, index] of [["Show", 0], ["Group by", 0], ["Sort", 0], ["Project", 0]]) {
        const wrap = [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === label);
        const options = wrap?.querySelectorAll(".rev-dd-opt");
        if (options && options[index]) options[index].click();
      }
      return true;
    })()`);
    await sleep(300);

    /* ---- search ---------------------------------------------------------- */
    await focus(session, ".rev-search input");
    check(await setValue(session, ".rev-search input", "flaky"), "the search box could not be typed into");
    await sleep(350);
    const searched = await readTab(session);
    check(searched.rows.length === 1, "the search did not narrow the list to the one matching row", String(searched.rows.length));
    check(searched.chips.some((chip) => chip.includes("flaky")), "the search left no removable chip");
    check(
      (await session.evaluate('document.activeElement === document.querySelector(".rev-search input")')) === true,
      "typing in the search box lost the field",
    );
    await setValue(session, ".rev-search input", "");
    await sleep(350);

    /* ---- group by project ------------------------------------------------ */
    await session.evaluate(`(() => {
      const wrap = [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === "Group by");
      const options = wrap?.querySelectorAll(".rev-dd-opt");
      if (options && options[1]) options[1].click();
      return true;
    })()`);
    await sleep(300);
    const grouped = await readTab(session);
    check(
      grouped.sections.every((section) => ["acme/rocket", "lumen/docs", "nimbus/cli", "Other repositories"].includes(section.title)),
      "group by project did not give one section per repository",
      grouped.sections.map((section) => section.title).join("|"),
    );
    check(
      (await session.evaluate('document.querySelectorAll(".rev-row .rev-proj").length')) === 0,
      "a row still repeats its project's name inside a project's own section",
    );
    await session.evaluate(`(() => {
      const wrap = [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === "Group by");
      const options = wrap?.querySelectorAll(".rev-dd-opt");
      if (options && options[0]) options[0].click();
      return true;
    })()`);
    await sleep(250);

    /* ---- the journey ----------------------------------------------------- */
    say("");
    say("The review journey");

    // take
    check((await clickButton(session, "Take it", "#main")) === true, "the up-for-grabs row offers Take it");
    await sleep(400);
    let seen = await api();
    check(
      seen.asked_of_you.rows.some((row) => row.taken_by_you === true),
      "the API did not record the take",
    );
    let afterTake = await readTab(session);
    check(
      afterTake.sections.find((section) => section.title === "Needs you")?.rows === 3,
      "the taken request did not stay in Needs you",
      String(afterTake.sections.find((section) => section.title === "Needs you")?.rows),
    );

    // finish, refused without a sentence, then accepted
    check((await clickButton(session, "Finish", "#main")) === true, "the row the viewer holds offers Finish");
    await session.waitFor('document.querySelector("textarea[data-field=outcome]") !== null', { label: "the finish form" });
    check((await clickButton(session, "Mark as reviewed · +3 credits", "#main")) === true, "the finish form has no save button");
    await sleep(200);
    const refused = await session.evaluate('document.querySelector(".rev-err")?.textContent ?? ""');
    check(String(refused).includes("one sentence"), "finishing without a sentence was not refused", String(refused));
    check((await api()).asked_of_you.rows.some((row) => row.state === "taken"), "a refused finish changed the request anyway");

    const creditsBefore = Number((await readTab(session)).credits);
    await setValue(session, "textarea[data-field=outcome]", "One blocking comment on the retry path; addressed.");
    check((await clickButton(session, "Mark as reviewed · +3 credits", "#main")) === true, "the finish form could not be saved");
    await session.waitFor(`fetch("/api/v1/spaces/${POD.id}/reviews").then((r) => r.json()).then((b) => b.your_finished.credits > 0)`, {
      label: "the finished review",
      timeout: 12_000,
    });
    // The figure counts up rather than jumping, so the run waits for it to land - which is also the
    // check that it lands on the right number (FR-R14's count-up and FR-R15's constant together).
    await session.waitFor(`Number(document.querySelector('[data-figure="review-credits"]')?.textContent ?? "0") === ${creditsBefore + 3}`, {
      label: "the review credits counting up to their new figure",
      timeout: 8000,
    });
    const creditsAfter = Number((await readTab(session)).credits);
    check(creditsAfter === creditsBefore + 3, "finishing a review did not add its credits to the figure", `${creditsBefore} -> ${creditsAfter}`);

    // let go: take the other up-for-grabs request, then let it go
    await clickButton(session, "Take it", "#main");
    await sleep(500);
    await session.evaluate(`(() => {
      const open = [...document.querySelectorAll(".rev-row")].find((node) => node.classList.contains("open"));
      if (!open) document.querySelector(".rev-row .rev-line")?.click();
      return true;
    })()`);
    await sleep(250);
    check((await clickButton(session, "Let go", "#main")) === true, "a taken request cannot be let go");
    await sleep(400);
    const afterLetGo = await api();
    check(
      afterLetGo.asked_of_you.rows.some((row) => row.state === "open"),
      "letting go did not put the request back in the pool",
    );

    // take back: the viewer's own untaken request
    const own = (await api()).you_asked.rows.find((row) => row.state === "open");
    check(own !== undefined, "the fixture has no untaken request of the viewer's own");
    await session.evaluate(`(() => {
      const row = [...document.querySelectorAll(".rev-row")].find((node) => node.dataset.key === ${JSON.stringify(own?.id ?? "")});
      row?.querySelector(".rev-line")?.click();
      return true;
    })()`);
    await sleep(200);
    check((await clickButton(session, "Take it back", "#main")) === true, "the requester cannot take their own request back");
    await sleep(400);
    check(
      (await api()).you_asked.rows.some((row) => row.id === own?.id && row.state === "withdrawn"),
      "the API did not record the withdrawal",
    );

    // ask again after a lapse
    const lapsed = (await api()).you_asked.rows.find((row) => row.state === "lapsed");
    check(lapsed !== undefined, "the fixture has no lapsed request to ask again about");
    await session.evaluate(`(() => {
      const fold = [...document.querySelectorAll(".rev-section-head")].find((node) => node.dataset.section === "past");
      if (fold?.getAttribute("aria-expanded") === "false") fold.click();
      return true;
    })()`);
    await sleep(250);
    await session.evaluate(`(() => {
      const row = [...document.querySelectorAll(".rev-row")].find((node) => node.dataset.key === ${JSON.stringify(lapsed?.id ?? "")});
      row?.querySelector(".rev-line")?.click();
      return true;
    })()`);
    await sleep(200);
    check((await clickButton(session, "Ask again", "#main")) === true, "a lapsed request cannot be asked again");
    await sleep(500);
    const reasked = await api();
    check(
      reasked.you_asked.rows.some((row) => row.state === "open" && row.pr.number === lapsed?.pr?.number),
      "asking again did not make a new live request",
    );

    /* ---- the Ask form: both refusals, then a real ask -------------------- */
    check((await clickButton(session, "Ask for a review", "#main")) === true, "the toolbar has no Ask for a review button");
    await session.waitFor('document.querySelector("#review-pr") !== null', { label: "the ask form" });
    check((await clickButton(session, "Ask the pod", 'aside[role="dialog"]')) === true, "the ask form has no submit button");
    await sleep(150);
    const askedNothing = await session.evaluate('document.querySelector(".rev-err")?.textContent ?? ""');
    check(String(askedNothing).includes("Choose a pull request"), "asking with nothing picked was not refused", String(askedNothing));
    const disabled = await session.evaluate('[...document.querySelectorAll("#review-pr option")].filter((option) => option.disabled).length');
    check(Number(disabled) >= 1, "a pull request that already has a live request is still on offer", String(disabled));
    await setValue(session, "#review-pr", "pr-alpha-11");
    await setValue(session, "textarea[data-field=note]", "Please check the retry maths.");
    check((await clickButton(session, "Ask the pod", 'aside[role="dialog"]')) === true, "the ask form could not be submitted");
    await sleep(600);
    const asked = await api();
    check(
      asked.you_asked.rows.some((row) => row.state === "open" && row.pr.number === 11),
      "the new request is not in the viewer's own list",
    );

    /* ---- remember my view ------------------------------------------------ */
    await session.evaluate(`(() => {
      const wrap = [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === "Group by");
      const options = wrap?.querySelectorAll(".rev-dd-opt");
      if (options && options[1]) options[1].click();
      return true;
    })()`);
    await sleep(200);
    await session.goto(`${base}/${tab}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "the tab again" });
    await sleep(300);
    const remembered = await json(session, `(() => {
      const wrap = [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === "Group by");
      const value = wrap?.querySelector(".rev-dd-val")?.textContent ?? "";
      return { group: value, search: document.querySelector(".rev-search input")?.value ?? "" };
    })()`);
    check(String(remembered.group).includes("Project"), "the view did not come back", String(remembered.group));
    check(String(remembered.search) === "", "the search box was remembered");
    await session.evaluate(`(() => {
      const wrap = [...document.querySelectorAll(".rev-dd")].find((node) => node.querySelector(".rev-dd-lab")?.textContent === "Group by");
      const options = wrap?.querySelectorAll(".rev-dd-opt");
      if (options && options[0]) options[0].click();
      return true;
    })()`);
    await sleep(200);

    /* ---- opening a pull request ------------------------------------------ */
    const mine = (await api()).you_asked.rows.find((row) => row.state === "open" && row.pr.id !== undefined);
    check(mine !== undefined, "the fixture has no request of the viewer's own to open");
    await session.evaluate(`(() => {
      const row = [...document.querySelectorAll(".rev-row")].find((node) => node.dataset.key === ${JSON.stringify(mine?.id ?? "")});
      row?.querySelector(".rev-line")?.click();
      return true;
    })()`);
    await sleep(250);
    check((await clickSelector(session, ".rev-detail .rev-pr-link")) === true, "the viewer's own pull request is not offered in place");
    await session.waitFor('document.querySelector("aside[role=dialog]") !== null', { label: "the drawer" });
    check(true, "the viewer's own pull request opens in this app's drawer");
    await session.press("Escape");
    await sleep(200);
    const linkToGitHub = await session.evaluate(`(() => {
      const row = [...document.querySelectorAll(".rev-row")].find((node) => !node.classList.contains("open") && node.querySelector(".rev-badge")?.textContent === "Waiting");
      row?.querySelector(".rev-line")?.click();
      return true;
    })()`);
    await sleep(250);
    check(
      (await session.evaluate('document.querySelector(".rev-row.open .rev-d-side a[href^=\'https://github.com/\']") !== null')) === true,
      "another member's pull request does not link to GitHub",
    );
    check(linkToGitHub === true, "another member's pull request does not link to GitHub");
    await session.evaluate("document.querySelector('.rev-row.open .rev-line')?.click()");

    /* ---- the pod switcher ------------------------------------------------ */
    const switcher = await json(session, `(() => {
      const select = document.querySelector(".rev-switch select");
      return { present: select !== null, options: [...(select?.options ?? [])].map((option) => option.textContent) };
    })()`);
    check(switcher.present === true, "a member in two pods is not offered a pod switcher");
    check(switcher.options.length === 3, "the pod switcher does not list every pod the member is in", String(switcher.options.length));
    await session.evaluate(`(() => {
      const select = document.querySelector(".rev-switch select");
      if (!select) return false;
      select.value = ${JSON.stringify(OTHER_POD.id)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    await session.waitFor('document.body.textContent.includes("Tidy the release notes")', {
      label: "the other pod's reviews",
      timeout: 15_000,
    });
    const otherPod = await readTab(session);
    check(otherPod.text.includes("Tidy the release notes"), "switching pods did not change the list");
    await session.goto(`${base}/${tab}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "back on the first pod" });
    await sleep(300);

    /* ---- not sharing ------------------------------------------------------ */
    say("");
    say("The states");
    await session.evaluate(`fetch("/api/v1/spaces/${POD.id}/sharing", { method: "PUT", headers: { "content-type": "application/json", origin: location.origin }, body: JSON.stringify({ share: false }), credentials: "same-origin" }).then((r) => r.status)`);
    await session.goto(`${base}/${tab}`);
    // Either the banner or the card: the check below is what decides, so a tab that draws the card
    // to a member who does not share fails here by name rather than by a timeout.
    await session.waitFor('document.querySelector("[data-card=reviews] .banner, [data-card=reviews] .rev-glance") !== null', {
      label: "the tab for a member who does not share",
      timeout: 15_000,
    });
    const off = await readTab(session);
    check(off.text.includes("Reviews need sharing"), "the not-sharing banner does not say reviews need sharing");
    check(off.glance === false, "the tab still offers the card to a member who does not share");
    check(off.rows.length === 0, "the tab still offers rows to a member who does not share");
    check((await clickButton(session, "Turn sharing on", "#main")) === true, "the banner has no switch");
    check((await clickButton(session, "Yes, share", "#main")) === true, "the switch asks nothing to confirm it");
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "the tab after sharing is on", timeout: 12_000 });
    check((await api()).sharing === true, "sharing was not turned on through the existing route");

    /* ---- loading, then a failure with a retry ---------------------------- */
    const slow = await session.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const original = window.fetch;
        window.fetch = (...args) => {
          const url = String(args[0]);
          if (url.includes("/reviews")) return new Promise((resolve) => setTimeout(() => resolve(original(...args)), 1200));
          return original(...args);
        };
      })();`,
    });
    await session.goto(`${base}/${tab}`);
    const loading = await session.evaluate('document.querySelector(".rev-loading") !== null');
    check(loading === true, "the tab shows no loading state while it reads");
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "the tab after its slow read", timeout: 15_000 });
    await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: slow.identifier });

    // ...and a read that fails once: the retry is tried from the same page, so the second read is
    // allowed through, which is exactly what a member does when they press it.
    const broken = await session.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const original = window.fetch;
        let failedOnce = false;
        window.fetch = (...args) => {
          const url = String(args[0]);
          if (url.includes("/reviews") && !failedOnce) {
            failedOnce = true;
            return Promise.reject(new TypeError("Failed to fetch"));
          }
          return original(...args);
        };
      })();`,
    });
    await session.goto(`${base}/${tab}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .banner.bad, [data-card=reviews] .rev-glance, [data-card=reviews] .rev-empty") !== null', {
      label: "the tab after a read that fails",
      timeout: 15_000,
    });
    const failed = await readTab(session);
    check(failed.text.includes("could not be read"), "a failed read does not say so");
    check(failed.text.includes("Nothing has been lost"), "a failed read does not say nothing was lost");
    check(failed.glance === false && failed.rows.length === 0, "a failed read is drawn as an empty list");
    check(failed.text.includes("Try again"), "a failed read offers no way to try again");
    await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: broken.identifier });
    check((await clickButton(session, "Try again", "#main")) === true, "the retry button does nothing");
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "the tab after the retry", timeout: 15_000 });
    check(true, "a retry after a failed read brings the tab back");

    /* ---- the nested side menu -------------------------------------------- */
    say("");
    say("The nested menu");
    const menu = await json(
      session,
      `(() => {
        const nav = document.getElementById("nav");
        const pods = [...nav.querySelectorAll(":scope > .nav-pair > a")].find((a) => a.textContent.includes("Pods"));
        const foldButton = pods?.parentElement?.querySelector(".nav-fold");
        const list = document.getElementById("nav-pods-list");
        const groups = [...(list?.querySelectorAll(".subnav-pod") ?? [])].map((group) => ({
          name: group.querySelector(".subnav-head span")?.textContent ?? "",
          open: group.querySelector(".subnav-head")?.getAttribute("aria-expanded") === "true",
          pages: [...group.querySelectorAll(".subnav-pages a")].map((a) => ({
            label: a.textContent,
            current: a.getAttribute("aria-current") === "true",
            indent: a.getBoundingClientRect().left - nav.getBoundingClientRect().left,
          })),
          hidden: group.querySelector(".subnav-pages")?.hidden === true,
        }));
        return {
          fold: foldButton !== undefined && foldButton !== null,
          expanded: foldButton?.getAttribute("aria-expanded"),
          podsEntryIndent: pods ? pods.getBoundingClientRect().left - nav.getBoundingClientRect().left : null,
          groups,
          prs: [...(document.getElementById("nav-prs-list")?.querySelectorAll("a") ?? [])].map((a) => a.textContent),
        };
      })()`,
    );
    check(menu.fold === true, "Pods has no control that folds its list");
    check(menu.groups.length === 3, "the nested list does not hold every one of the member's pods", String(menu.groups.length));
    const current = menu.groups.find((group) => group.open === true);
    check(current !== undefined, "no pod is open in the nested list");
    check(current?.pages.length === 7, "the open pod does not list all of its pages", String(current?.pages.length));
    check(current?.pages.filter((page) => page.current).length === 1, "the current page is not marked once in the nested list");
    check(
      current?.pages.every((page) => page.indent > menu.podsEntryIndent),
      "the pages are not indented under the Pods entry",
    );
    check(menu.prs.length === 5, "Pull requests does not open into its five groups", String(menu.prs.length));

    // fold and unfold
    await clickSelector(session, '[data-fold="pods"]');
    await sleep(150);
    check((await session.evaluate('document.getElementById("nav-pods-list").hidden === true')) === true, "the fold control does not fold the list");
    await clickSelector(session, '[data-fold="pods"]');
    await sleep(150);
    check((await session.evaluate('document.getElementById("nav-pods-list").hidden === false')) === true, "the fold control does not unfold the list");

    // a menu redraw: the Light button
    await clickSelector(session, "#fx-theme");
    await sleep(300);
    const afterRedraw = await json(session, `(() => ({
      list: document.getElementById("nav-pods-list") !== null,
      groups: document.querySelectorAll("#nav-pods-list .subnav-pod").length,
      open: [...document.querySelectorAll("#nav-pods-list .subnav-head")].filter((node) => node.getAttribute("aria-expanded") === "true").length,
      current: document.querySelectorAll("#nav-pods-list a[aria-current=true]").length,
    }))()`);
    check(afterRedraw.list === true, "the nested list is lost when the menu is redrawn");
    check(afterRedraw.groups === 3 && afterRedraw.current === 1, "the redrawn nested list lost its pods or its current page", JSON.stringify(afterRedraw));
    await clickSelector(session, "#fx-theme");
    await sleep(300);

    // Owner, 2026-12-14: "if I select Pods, I should see an indented nested list". Away from the
    // pod pages the lists stay folded, so the menu is not seven entries longer on every page;
    // arriving on a pod page opens its list again, as Pull requests already does for its own.
    await session.goto(`${base}/#/overview`);
    await session.waitFor('document.querySelector("#main .tiles") !== null', { label: "Overview" });
    await sleep(300);
    const away = await json(session, `(() => ({
      pods: document.getElementById("nav-pods-list")?.hidden === true,
      prs: document.getElementById("nav-prs-list")?.hidden === true,
      shown: [...document.querySelectorAll("#nav a")].filter((a) => a.getClientRects().length > 0).length,
    }))()`);
    check(away.pods === true && away.prs === true, "on Overview a nested list is open although its section is not selected", JSON.stringify(away));
    check(away.shown === 8, "on Overview the menu shows more than its eight entries", String(away.shown));
    await session.goto(`${base}/#/pods/reviews?pod=${POD.id}`);
    await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: "the Reviews tab again" });
    await sleep(300);
    check((await session.evaluate('document.getElementById("nav-pods-list").hidden === false')) === true, "selecting a pod page does not open the Pods list");

    // a phone folds it away
    await session.resize(390, 900);
    await sleep(200);
    const phone = await json(session, `(() => ({
      list: getComputedStyle(document.getElementById("nav-pods-list")).display,
      fold: getComputedStyle(document.querySelector('[data-fold="pods"]')).display,
    }))()`);
    check(phone.list === "none" && phone.fold === "none", "on a phone the nested list is still on screen", JSON.stringify(phone));
    await session.resize(1440, 900);
    await sleep(200);

    /* ---- the marker follows its item's size (FR-R13) --------------------- */
    // The theme's fonts arrive after the first paint and change the item's size; this is that
    // change, made on purpose, so the rule can be seen working rather than waited for.
    await session.evaluate(`(() => {
      const style = document.createElement("style");
      style.id = "featr-marker-probe";
      style.textContent = ".tabs a { font-size: 19px; padding-left: 14px; padding-right: 14px; } #nav a { min-height: 52px; }";
      document.head.appendChild(style);
      return true;
    })()`);
    await sleep(350);
    const resized = await json(session, `(() => {
      const out = {};
      for (const [name, box] of [["nav", document.getElementById("nav")], ["tabs", document.querySelector(".tabs")]]) {
        if (!box) continue;
        const marker = box.querySelector(":scope > .fx-ind");
        const item = box.querySelector("[aria-current]:not(.subnav a)");
        if (!marker || !item) { out[name] = null; continue; }
        const m = marker.getBoundingClientRect();
        const i = item.getBoundingClientRect();
        out[name] = { dx: Math.round(m.left - i.left), dw: Math.round(m.width - i.width), dh: Math.round(m.height - i.height) };
      }
      return out;
    })()`);
    for (const [name, box] of Object.entries(resized)) {
      if (box === null) continue;
      check(
        Math.abs(box.dx) <= 2 && Math.abs(box.dw) <= 2 && Math.abs(box.dh) <= 2,
        `the ${name} marker did not follow its item when the item changed size`,
        JSON.stringify(box),
      );
    }
    await session.evaluate('document.getElementById("featr-marker-probe")?.remove()');
    await sleep(200);

    /* ---- the tour's peer-review step ------------------------------------- */
    await session.goto(`${base}/#/how`);
    await session.waitFor('document.querySelector(\'[data-tour-start="turns"]\') !== null', { label: "the tour picker" });
    await clickSelector(session, '[data-tour-start="turns"]');
    await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "the tour" });
    // Walk the tour to the peer-review step and read what it chose: the step's own selector, not the
    // page's header, and a spotlight that is on the card.
    let pointed = false;
    const tourTrail = [];
    for (let step = 0; step < 40 && !pointed; step += 1) {
      const state = await json(session, `(() => {
        const box = document.querySelector("#tour .tour-box");
        const hole = document.querySelector("#tour .tour-spot");
        const card = document.querySelector('[data-card="reviews"] .rev-tools');
        const rect = (node) => { if (!node) return null; const r = node.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
        const a = card?.getBoundingClientRect();
        const b = hole?.getBoundingClientRect();
        const overlap = a !== undefined && b !== undefined && b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top;
        return {
          count: box?.querySelector(".tour-count")?.textContent ?? "",
          target: box?.getAttribute("data-tour-target") ?? "",
          fallback: box?.getAttribute("data-tour-fallback") ?? "",
          overlap,
          card: rect(card),
          hole: rect(hole),
        };
      })()`);
      tourTrail.push(`${state.count} ${state.target} fallback=${state.fallback} overlap=${state.overlap} card=${JSON.stringify(state.card)} hole=${JSON.stringify(state.hole)}`);
      if (state.target === '[data-card="reviews"] .rev-tools' && state.fallback === "false") {
        // The step's own element is the new screen. Give the spotlight a beat to be placed on it,
        // then require it to be over the card.
        for (let attempt = 0; attempt < 5 && !pointed; attempt += 1) {
          pointed = Boolean(await session.evaluate(`(() => {
            const card = document.querySelector('[data-card="reviews"] .rev-tools');
            const hole = document.querySelector("#tour .tour-spot");
            if (!card || !hole) return false;
            const a = card.getBoundingClientRect();
            const b = hole.getBoundingClientRect();
            return b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top && a.height > 0;
          })()`));
          if (!pointed) await sleep(300);
        }
        break;
      }
      if (state.fallback === "true" && state.target !== '[data-card="reviews"] .rev-tools' && state.count === "") {
        break;
      }
      const beforeStep = await session.evaluate('document.querySelector("#tour .tour-box")?.getAttribute("data-tour-step") ?? ""');
      const advanced = await clickButton(session, "Next", "#tour");
      if (advanced !== true) break;
      // Wait for the tour to actually move to the next step before reading it: a slow page read
      // under load used to be read as a repeated step and run the loop out of turns.
      await session
        .waitFor(`(document.querySelector("#tour .tour-box")?.getAttribute("data-tour-step") ?? "") !== ${JSON.stringify(beforeStep)}`, {
          label: "the tour moving to the next step",
          timeout: 8000,
        })
        .catch(() => undefined);
      await sleep(200);
    }
    check(pointed === true, "the tour's peer-review step does not point at the new screen", tourTrail.join(" | "));
    await session.press("Escape");
    await sleep(200);

    /* ---- six looks, three widths, markers, reduced motion ---------------- */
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
        await session.goto(`${base}/${tab}`);
        await session.waitFor('document.querySelector("[data-card=reviews] .rev-glance") !== null', { label: `${variant}/${mode}: the Reviews tab` });
        await sleep(900);
        session.resetAudit();
        const look = await json(session, `(() => {
          const html = document.documentElement;
          const small = [...document.querySelectorAll("#main *")].filter((node) => {
            const size = parseFloat(getComputedStyle(node).fontSize);
            return node.textContent.trim() !== "" && node.children.length === 0 && size < 11;
          }).length;
          return { variant: html.getAttribute("data-variant"), mode: html.getAttribute("data-theme"), small };
        })()`);
        check(look.variant === variant && look.mode === mode, `${variant}/${mode}: the theme and mode are the ones chosen`);
        check(look.small === 0, `${variant}/${mode}: a piece of text is under 11px`, String(look.small));

        // the marker on its own item, after the theme's fonts have arrived
        const marker = await json(session, `(() => {
          const out = {};
          for (const box of [document.getElementById("nav"), document.querySelector(".tabs")]) {
            if (!box) continue;
            const marker = box.querySelector(":scope > .fx-ind");
            const item = box.querySelector("[aria-current]:not(.subnav a)");
            if (!marker || !item) { out[box.id || "tabs"] = null; continue; }
            const m = marker.getBoundingClientRect();
            const i = item.getBoundingClientRect();
            out[box.id || "tabs"] = { dx: Math.round(m.left - i.left), dy: Math.round(m.top - i.top), dw: Math.round(m.width - i.width) };
          }
          return out;
        })()`);
        for (const [name, box] of Object.entries(marker)) {
          if (box === null) continue;
          check(
            Math.abs(box.dx) <= 2 && Math.abs(box.dy) <= 2 && Math.abs(box.dw) <= 2,
            `${variant}/${mode}: the ${name} marker is not on its item`,
            JSON.stringify(box),
          );
        }

        for (const width of [1440, 1280, 390]) {
          await session.resize(width, 900);
          await sleep(200);
          // ...with a dropdown open, which is when a menu of options is widest
          if (width === 390) {
            await session.evaluate(`(() => { const b = document.querySelector(".rev-dd-btn"); if (b) b.click(); return true; })()`);
            await sleep(150);
          }
          const fit = await json(session, `(() => ({
            sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
            list: document.querySelector(".rev-dd-list:not([hidden])")?.getBoundingClientRect() ?? null,
          }))()`);
          check(fit.sideways === false, `${variant}/${mode} at ${width}: the page scrolls sideways`);
          if (width === 390 && fit.list !== null) {
            check(fit.list.right <= 390 + 1 && fit.list.left >= -1, `${variant}/${mode} at 390: an open dropdown runs off the screen`, JSON.stringify(fit.list));
            await session.press("Escape");
          }
        }
        await session.resize(1440, 900);

        const audit = session.audit();
        check(audit.console.length === 0, `${variant}/${mode}: a console error`, audit.console.map((entry) => entry.text).join(" | "));
        check(audit.offOrigin.length === 0, `${variant}/${mode}: a request left the origin`, audit.offOrigin.map((entry) => entry.url).join(" | "));
        check(audit.failed.length === 0, `${variant}/${mode}: a request failed`, audit.failed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`).join(" | "));
        session.resetAudit();
      }
    }

    // reduced motion: a click moves nothing by animation
    await session.reducedMotion(true);
    await sleep(200);
    await clickSelector(session, ".rev-section-head");
    await sleep(200);
    const still = await json(session, `(() => ({
      running: document.getAnimations().filter((entry) => entry.playState === "running").length,
      stamp: document.querySelectorAll(".rev-stamp").length,
    }))()`);
    check(still.running === 0, "reduced motion still animates a click", String(still.running));
    await session.reducedMotion(false);

    /* ---- every look's audit ---------------------------------------------- */
    say("");
    say("Console and network");
    const finalAudit = session.audit();
    check(finalAudit.console.length === 0, "no console errors", finalAudit.console.map((entry) => `${entry.level}: ${entry.text}`).join(" | "));
    check(finalAudit.offOrigin.length === 0, "no request left the origin", finalAudit.offOrigin.map((entry) => entry.url).join(" | "));
    check(finalAudit.failed.length === 0, "no failed request", finalAudit.failed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`).join(" | "));

    /* ---- done ------------------------------------------------------------ */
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
    "The feature-lane-R browser run (FEAT-R: the peer-review screen and the nested menu).",
    "Chrome headless, a real Worker under wrangler dev, a real local D1, and a stand-in GitHub over a",
    "socket. Nothing left this machine.",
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
