#!/usr/bin/env node
/**
 * The round-T browser run: the theme picker in every look, and the guided tour.
 *
 * Two real browsers' worth of proof over a real Worker and a real local D1:
 *
 *   - the theme picker, in Riso, Ember and Tide, light and dark, at 1440, 1280 and 390: each
 *     choice sits inside the Appearance card, its swatch, name and description sit inside it with
 *     clearance, a choice is never drawn as a pill (its radius is the theme's own), nothing
 *     overflows, and the three choices share equal widths and equal gaps;
 *   - the guided tour, in the same eighteen looks: it starts by itself on Overview, walks every
 *     step, moves to each step's page and highlights a real element there, never lets its box
 *     cover what it is pointing at, finishes and does not start again, restarts from Settings and
 *     from the side menu, goes back, skips on Esc and on the Skip button, and gives focus back;
 *   - a member with nothing seeded but their own account: every step's fallback is said, the
 *     page header is highlighted instead, and nothing breaks.
 *
 *   node scripts/featt_e2e.mjs                  # the whole run
 *   node scripts/featt_e2e.mjs --keep           # keep the local databases behind for a look
 *   FEATT_ONLY=picker node scripts/featt_e2e.mjs    # the picker checks only (used by the plant)
 *   FEATT_ONLY=focus  node scripts/featt_e2e.mjs    # the focus check only (used by the plant)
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
// The tour's own list, so the journey below walks whatever the tour actually has (round T2
// extended it from eight steps to seventeen) rather than a number typed here.
import { TOURS } from "../public/app/tourSteps.js";
import { assertSeedValid } from "../fixtures/seed-check.mjs";

const TOUR = TOURS.find((tour) => tour.id === "start");

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-T");
const KEEP = process.argv.includes("--keep");
const ONLY = process.env.FEATT_ONLY ?? "";

// This round's own port block, clear of every other run (8790 verify, 8850-8869 / 8860 lane B
// and FEAT-2, 8900-8919 lane C).
const APP_PORT = Number(process.env.FEATT_PORT ?? 8872);
const SECOND_PORT = Number(process.env.FEATT_SECOND_PORT ?? 8873);
const CDP_PORT = Number(process.env.FEATT_CDP_PORT ?? 9472);

const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

const LOOKS = [
  { variant: "riso", mode: "light" },
  { variant: "riso", mode: "dark" },
  { variant: "ember", mode: "light" },
  { variant: "ember", mode: "dark" },
  { variant: "tide", mode: "light" },
  { variant: "tide", mode: "dark" },
];
const WIDTHS = [1440, 1280, 390];

// A narrower run for one look or width, used while working on a single defect and by the
// planted-failure proofs (which need one look, not eighteen).
const LOOK_FILTER = (process.env.FEATT_LOOKS ?? "").trim();
const WIDTH_FILTER = (process.env.FEATT_WIDTHS ?? "").trim();
const RUN_LOOKS =
  LOOK_FILTER === "" ? LOOKS : LOOKS.filter((look) => LOOK_FILTER.split(",").includes(`${look.variant}:${look.mode}`));
const RUN_WIDTHS = WIDTH_FILTER === "" ? WIDTHS : WIDTHS.filter((width) => WIDTH_FILTER.split(",").includes(String(width)));

/* --------------------------------------------------------------------------- */
/* Boot                                                                        */
/* --------------------------------------------------------------------------- */

/**
 * @param {{ port: number, seedText: string, githubBase: string, identity: { githubId: string, login: string } }} options
 */
async function startApp(options) {
  await assertPortFree(options.port);
  const instanceUrl = `http://127.0.0.1:${options.port}`;
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-featt-db-", seedText: options.seedText });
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
 * @param {string} variant
 * @param {string} mode
 */
async function setAppearance(session, variant, mode) {
  return String(
    await session.evaluate(`fetch("/api/v1/me/appearance", {
      method: "PUT",
      headers: { "content-type": "application/json", origin: location.origin },
      body: JSON.stringify({ variant: ${JSON.stringify(variant)}, mode: ${JSON.stringify(mode)} }),
      credentials: "same-origin",
    }).then((r) => r.status)`),
  );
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

/** Forget that this device has seen any tour, without touching the theme choice. */
async function forgetTour(session) {
  await session.evaluate('localStorage.removeItem("ossledger.tour"); for (const id of ["start", "pod", "turns", "tools"]) localStorage.removeItem(`ossledger.tour.${id}`)');
}

/** @param {any} session @returns {Promise<string | null>} */
async function tourValue(session) {
  return String(await session.evaluate('localStorage.getItem("ossledger.tour")'));
}

/* --------------------------------------------------------------------------- */
/* Probes                                                                      */
/* --------------------------------------------------------------------------- */

const PICKER_PROBE = `JSON.stringify((() => {
  const card = document.querySelector('[data-tour="appearance"]');
  const tray = card === null ? null : card.querySelector(".themes");
  const tiles = tray === null ? [] : [...tray.querySelectorAll("button.theme")];
  const rect = (node) => {
    const r = node.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const rootStyle = getComputedStyle(document.documentElement);
  const tokenR = parseFloat(rootStyle.getPropertyValue("--r")) || 0;
  const content = tiles.map((tile) => {
    const t = rect(tile);
    const kids = [tile.querySelector(".sw"), tile.querySelector("b"), tile.querySelector("span:last-child")]
      .filter((node) => node !== null)
      .map((node) => {
        const k = rect(node);
        return {
          tag: node.tagName.toLowerCase(),
          gapLeft: k.left - t.left,
          gapRight: t.right - k.right,
          gapTop: k.top - t.top,
          gapBottom: t.bottom - k.bottom,
          inside: k.left >= t.left - 1 && k.right <= t.right + 1 && k.top >= t.top - 1 && k.bottom <= t.bottom + 1,
        };
      });
    const style = getComputedStyle(tile);
    return {
      rect: t,
      kids,
      radius: parseFloat(style.borderTopLeftRadius) || 0,
      overflowX: tile.scrollWidth - tile.clientWidth,
      overflowY: tile.scrollHeight - tile.clientHeight,
    };
  });
  return {
    tiles: tiles.length,
    tokenR,
    content,
    tray: tray === null ? null : rect(tray),
    trayOverflowX: tray === null ? 0 : tray.scrollWidth - tray.clientWidth,
    trayOverflowY: tray === null ? 0 : tray.scrollHeight - tray.clientHeight,
    card: card === null ? null : rect(card),
    cardOverflowX: card === null ? 0 : card.scrollWidth - card.clientWidth,
    cardOverflowY: card === null ? 0 : card.scrollHeight - card.clientHeight,
    pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
    pressed: tiles.filter((tile) => tile.getAttribute("aria-pressed") === "true").length,
    variant: document.documentElement.getAttribute("data-variant"),
    mode: document.documentElement.getAttribute("data-theme"),
  };
})())`;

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
  return {
    open: true,
    step: Number(box.getAttribute("data-tour-step")),
    page: box.getAttribute("data-tour-page"),
    selector,
    fallback: box.getAttribute("data-tour-fallback") === "true",
    count: box.querySelector(".tour-count") === null ? null : box.querySelector(".tour-count").textContent,
    text: box.querySelector(".tour-text") === null ? null : box.querySelector(".tour-text").textContent,
    tryText: box.querySelector(".tour-try") === null || box.querySelector(".tour-try").hidden ? null : box.querySelector(".tour-try").textContent,
    tryControl: box.querySelector(".tour-try") === null || box.querySelector(".tour-try").hidden ? null : (box.querySelector(".tour-try").getAttribute("data-tour-try") ?? null),
    tryControlState: (() => {
      const line = box.querySelector(".tour-try");
      if (line === null || line.hidden) return null;
      const control = document.querySelector(line.getAttribute("data-tour-try") ?? "__none__");
      if (control === null) return "absent";
      return control.disabled === true ? "disabled" : "live";
    })(),
    progress: box.querySelector(".tour-bar") === null ? null : box.querySelector(".tour-bar").getAttribute("aria-valuenow"),
    role: box.getAttribute("role"),
    modal: box.getAttribute("aria-modal"),
    label: box.getAttribute("aria-label"),
    box: { left: b.left, top: b.top, right: b.right, bottom: b.bottom },
    spot: { left: s.left, top: s.top, right: s.right, bottom: s.bottom },
    target: t === null ? null : { left: t.left, top: t.top, right: t.right, bottom: t.bottom },
    hash: location.hash,
    dataPage: document.getElementById("main") === null ? null : document.getElementById("main").dataset.page ?? null,
    buttons: [...box.querySelectorAll("button")].map((node) => node.textContent.trim()),
    backDisabled: box.querySelector(".tour-back") !== null && box.querySelector(".tour-back").disabled,
    boxCoversSpot: overlaps(b, s),
    spotInsideTarget:
      t !== null && s.left >= t.left - 9 && s.right <= t.right + 9 && s.top >= t.top - 9 && s.bottom <= t.bottom + 9,
    bottomGap: window.innerHeight - b.bottom,
    focusedInside: box.contains(document.activeElement),
  };
})())`;

/**
 * @param {any} session
 * @returns {Promise<any>}
 */
async function tourState(session) {
  return JSON.parse(String(await session.evaluate(TOUR_PROBE)));
}

/* --------------------------------------------------------------------------- */
/* 1. The theme picker (T1)                                                    */
/* --------------------------------------------------------------------------- */

/**
 * @param {any} session
 * @param {string} base
 */
async function pickerJourney(session, base) {
  say("");
  say("The theme picker: every look, every width");

  for (const look of RUN_LOOKS) {
    const label = `${look.variant}/${look.mode}`;
    const status = await setAppearance(session, look.variant, look.mode);
    check(status === "200", `${label}: the appearance route accepts the choice`, status);

    for (const width of RUN_WIDTHS) {
      await session.resize(width, 900);
      await session.goto(`${base}/#/settings`);
      await session.waitFor('document.querySelectorAll(".themes button.theme").length === 3', {
        label: `${label} at ${width}: the three choices`,
      });
      await sleep(160);
      const state = JSON.parse(String(await session.evaluate(PICKER_PROBE)));
      const where = `${label} at ${width}`;

      check(state.variant === look.variant && state.mode === look.mode, `${where}: the look is the one chosen`);
      check(state.tiles === 3, `${where}: three choices`, String(state.tiles));
      if (state.tiles !== 3) continue;
      if (state.card === null) {
        check(false, `${where}: the Appearance card was not found`);
        continue;
      }

      // Every choice lies inside the card and inside the tray the theme may draw around them.
      const insideCard = state.content.every(
        (tile) => tile.rect.left >= state.card.left - 1 && tile.rect.right <= state.card.right + 1 &&
          tile.rect.top >= state.card.top - 1 && tile.rect.bottom <= state.card.bottom + 1,
      );
      check(insideCard, `${where}: every choice lies inside the Appearance card`);
      if (state.tray !== null) {
        const insideTray = state.content.every(
          (tile) => tile.rect.left >= state.tray.left - 1 && tile.rect.right <= state.tray.right + 1 &&
            tile.rect.top >= state.tray.top - 1 && tile.rect.bottom <= state.tray.bottom + 1,
        );
        check(insideTray, `${where}: every choice lies inside the picker's tray`);
      }

      // The cause of the Tide bug: a choice drawn as a pill. Its radius is the theme's own.
      const pill = state.content.find((tile) => tile.radius > state.tokenR + 0.5);
      check(
        pill === undefined,
        `${where}: no choice is drawn as a pill (radius ${state.content.map((tile) => Math.round(tile.radius)).join("/")} vs --r ${state.tokenR})`,
      );

      // Nothing overflows: not a choice, not the tray, not the card, not the page.
      const overflows = state.content.filter(
        (tile) => tile.overflowX > 1 || tile.overflowY > 1 || tile.kids.some((kid) => kid.inside === false),
      );
      check(overflows.length === 0, `${where}: no choice overflows, and every part of one is inside it`);
      check(
        state.trayOverflowX <= 1 && state.trayOverflowY <= 1 && state.cardOverflowX <= 1 && state.cardOverflowY <= 1,
        `${where}: the picker and its card do not overflow`,
        `tray ${state.trayOverflowX}/${state.trayOverflowY} card ${state.cardOverflowX}/${state.cardOverflowY}`,
      );
      check(state.pageOverflowX <= 1, `${where}: the page does not scroll sideways`, String(state.pageOverflowX));

      // The contents fit with room around them, which is what the owner reported as missing.
      const cramped = [];
      for (const tile of state.content) {
        for (const kid of tile.kids) {
          if (kid.gapLeft < 6 || kid.gapRight < 6 || kid.gapTop < 6 || kid.gapBottom < 6) {
            cramped.push(`${kid.tag}:${Math.round(kid.gapLeft)}/${Math.round(kid.gapTop)}/${Math.round(kid.gapRight)}/${Math.round(kid.gapBottom)}`);
          }
        }
      }
      check(cramped.length === 0, `${where}: the swatch, name and description sit inside each choice with room`, cramped.join(" "));

      // Even spacing: three equal widths, one row above 760 and one column at 390.
      const widths = state.content.map((tile) => tile.rect.width);
      const spread = Math.max(...widths) - Math.min(...widths);
      check(spread <= 1, `${where}: the three choices are the same width`, widths.map((w) => w.toFixed(1)).join(" / "));

      if (width > 760) {
        const tops = state.content.map((tile) => tile.rect.top);
        check(Math.max(...tops) - Math.min(...tops) <= 1, `${where}: the three choices sit on one row`);
        const gaps = [
          state.content[1].rect.left - state.content[0].rect.right,
          state.content[2].rect.left - state.content[1].rect.right,
        ];
        check(Math.abs(gaps[0] - gaps[1]) <= 1, `${where}: the gaps between the choices are equal`, gaps.map((g) => g.toFixed(1)).join(" / "));
      } else {
        const lefts = state.content.map((tile) => tile.rect.left);
        check(Math.max(...lefts) - Math.min(...lefts) <= 1, `${where}: the three choices form one column`);
        const gaps = [
          state.content[1].rect.top - state.content[0].rect.bottom,
          state.content[2].rect.top - state.content[1].rect.bottom,
        ];
        check(Math.abs(gaps[0] - gaps[1]) <= 1, `${where}: the gaps between the choices are equal`, gaps.map((g) => g.toFixed(1)).join(" / "));
      }

      check(state.pressed === 1, `${where}: the chosen theme is the one marked`, String(state.pressed));

      if (look.variant === "tide") {
        mkdirSync(EVIDENCE, { recursive: true });
        await session.screenshot(join(EVIDENCE, `picker-tide-${look.mode}-${width}.png`));
      }
    }
  }
  await session.resize(1440, 900);
}

/* --------------------------------------------------------------------------- */
/* 2. The guided tour (T2)                                                     */
/* --------------------------------------------------------------------------- */

/**
 * The whole tour journey, in one look at one width: auto-start, every step, finish, no restart,
 * restart from Settings, Back, Esc, the menu entry, focus return, and Skip on step 1.
 * @param {any} session
 * @param {string} base
 * @param {{ label: string, width: number }} options
 */
async function tourJourney(session, base, options) {
  const { label, width } = options;

  await forgetTour(session);
  await session.goto(`${base}/#/overview`);
  await session.waitFor('document.querySelector("#tour .tour-box") !== null', {
    label: `${label}: the tour starting by itself`,
    timeout: 30_000,
  });
  const opening = await tourState(session);
  check(opening.open === true, `${label}: the tour starts by itself on Overview after signing in`);
  check(opening.step === 0, `${label}: it starts at the first step`, String(opening.step));
  check(opening.role === "dialog" && opening.modal === "true" && opening.label === "Guided tour", `${label}: the box is a modal dialog with a label`);
  check(opening.focusedInside === true, `${label}: focus is inside the tour when it opens`);

  for (let index = 0; index < TOUR.steps.length; index += 1) {
    await session.waitFor(`document.querySelector('#tour .tour-box')?.getAttribute('data-tour-step') === '${index}'`, {
      label: `${label}: step ${index + 1}`,
      timeout: 30_000,
    });
    const where = `${label}, step ${index + 1}`;

    // The spotlight is re-measured after the page settles (arrival, fonts, late rows), so the
    // check waits for it to come to rest on the element rather than reading one early frame. A
    // late shift (the side panel's nav redraw, a font) can land just after the first settle, so
    // it reads again until the spotlight is on the element, or four tries.
    let settled = false;
    let state = await tourState(session);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      settled = await session
        .waitFor(
          `(() => {
            const box = document.querySelector("#tour .tour-box");
            const spot = document.querySelector("#tour .tour-spot");
            if (box === null || spot === null) return false;
            const target = document.querySelector(box.getAttribute("data-tour-target"));
            if (target === null) return false;
            const s = spot.getBoundingClientRect();
            const t = target.getBoundingClientRect();
            return s.left >= t.left - 9 && s.right <= t.right + 9 && s.top >= t.top - 9 && s.bottom <= t.bottom + 9;
          })()`,
          { label: `${where}: the spotlight settling`, timeout: 2500 },
        )
        .catch(() => false);
      await sleep(140);
      state = await tourState(session);
      if (settled !== false && state.spotInsideTarget === true) break;
    }
    void settled;
    check(
      state.count === `Step ${index + 1} of ${TOUR.steps.length}`,
      `${where}: the counter says where the reader is`,
      String(state.count),
    );
    check(
      state.progress === String(Math.round(((index + 1) / TOUR.steps.length) * 100)),
      `${where}: the progress bar matches the step`,
      String(state.progress),
    );
    check(
      state.buttons.some((text) => text === "Back") &&
        state.buttons.some((text) => text === "Next" || text === "Finish") &&
        state.buttons.some((text) => text === "Skip tour"),
      `${where}: Back, Next and Skip tour are all there`,
      state.buttons.join(" / "),
    );
    check(state.backDisabled === (index === 0), `${where}: Back is available exactly when there is a step behind`);
    check(typeof state.text === "string" && state.text.length > 20, `${where}: the step says something`);
    if (index === 0) {
      // The welcome stays on the page the reader opened the tour from and points at its header.
      check(state.selector === "#main .ph", `${where}: the welcome points at the page it found`, String(state.selector));
    } else {
      check(state.hash.startsWith(`#/${state.page}`), `${where}: the reader is on the step's own page (${state.page})`, state.hash);
      check(state.dataPage === state.page, `${where}: the page drawn is the step's page`, String(state.dataPage));
    }
    check(state.fallback === false, `${where}: the step points at its real element`, `${state.selector} fallback=${state.fallback}`);
    check(state.target !== null, `${where}: the highlighted element is on the page`);
    if (state.target !== null) {
      check(state.spotInsideTarget === true, `${where}: the spotlight is on the element`);
    }
    check(
      state.boxCoversSpot === false,
      `${where}: the box never covers what it points at`,
      `box ${Math.round(state.box.top)}-${Math.round(state.box.bottom)} spot ${Math.round(state.spot.top)}-${Math.round(state.spot.bottom)} target ${state.target === null ? "none" : `${Math.round(state.target.top)}-${Math.round(state.target.bottom)}`}`,
    );
    if (width === 390) {
      check(state.bottomGap <= 26, `${where}: at 390 the box sits at the bottom of the screen`, String(Math.round(state.bottomGap)));
    }

    // HG-1: the layer is click-through so a "try it" works, which means focus can be moved to
    // the page behind it; Tab must pull it back into the dialog rather than walk the app.
    await session.evaluate("document.activeElement.blur()");
    await session.press("Tab");
    check(
      Boolean(await session.evaluate('document.querySelector("#tour .tour-box").contains(document.activeElement)')),
      `${where}: Tab from outside the dialog is pulled back into it`,
    );

    // HG-4: a drawer opened from inside the tour (the try-it) owns Esc, and the tour survives it.
    if (index === 2) {
      await click(session, "#main tbody button.pr");
      await session.waitFor('document.getElementById("panel") !== null && document.getElementById("panel").hidden === false', {
        label: `${where}: the drawer the try-it opens`,
      });
      await session.press("Escape");
      await session.waitFor('document.getElementById("panel").hidden === true', { label: `${where}: the drawer closing on Esc` });
      check((await tourState(session)).open === true, `${where}: Esc closes the drawer the tour opened, and leaves the tour open`);
    }

    if (index === 0 && width === 390 && label.startsWith("tide/dark")) {
      mkdirSync(EVIDENCE, { recursive: true });
      await session.screenshot(join(EVIDENCE, "tour-tide-dark-390.png"));
    }

    if (index < TOUR.steps.length - 1) {
      await click(session, ".tour-next");
    }
  }

  // Finish: the tour closes, records "done", and does not start again.
  check((await click(session, ".tour-next")) === true, `${label}: the last step offers Finish`);
  await session.waitFor('document.querySelector("#tour") === null', { label: `${label}: the tour closing` });
  check((await tourValue(session)) === "done", `${label}: finishing records that this device has seen it`, String(await tourValue(session)));

  await session.goto(`${base}/#/overview`);
  await sleep(260);
  check((await tourState(session)).open === false, `${label}: it does not start again on a fresh visit`);

  // Back, from Settings: the Tour entry opens the picker on How it works, and the card starts it.
  await session.goto(`${base}/#/settings`);
  await session.waitFor('document.querySelector("[data-open-tour-picker]") !== null', { label: `${label}: the Settings entry point` });
  check((await click(session, "#main [data-open-tour-picker]")) === true, `${label}: Settings keeps a Tour entry`);
  await session.waitFor('document.querySelector(\'[data-tour-start="start"]\') !== null && location.hash === "#/how"', { label: `${label}: the picker from Settings` });
  await click(session, '[data-tour-start="start"]');
  await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: `${label}: the tour restarting from the picker` });
  check((await tourState(session)).step === 0, `${label}: the restart begins at the first step`);

  await click(session, ".tour-next");
  await session.waitFor('document.querySelector(\'#tour .tour-box\')?.getAttribute("data-tour-step") === "1"', {
    label: `${label}: step 2 after Next`,
  });
  check((await tourState(session)).step === 1, `${label}: Next moves forward`);
  await click(session, ".tour-back");
  await session.waitFor('document.querySelector(\'#tour .tour-box\')?.getAttribute("data-tour-step") === "0"', {
    label: `${label}: back to the first step`,
  });
  check((await tourState(session)).step === 0, `${label}: Back moves back`);
  await click(session, ".tour-skip");
  await session.waitFor('document.querySelector("#tour") === null', { label: `${label}: closing before the focus check` });

  // Esc skips, records "skipped", and gives focus back to the control that opened it (the
  // picker's card on How it works).
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector(\'[data-tour-start="start"]\') !== null', { label: `${label}: How it works for the focus check` });
  await session.evaluate('document.querySelector(\'[data-tour-start="start"]\').setAttribute("data-focus-probe", "1")');
  await session.evaluate('document.querySelector(\'[data-tour-start="start"]\').focus()');
  check((await click(session, '[data-tour-start="start"]')) === true, `${label}: the focused control opens the tour`);
  await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: `${label}: the tour from the focused control` });
  await session.press("Escape");
  await session.waitFor('document.querySelector("#tour") === null', { label: `${label}: Esc closing the tour` });
  check((await tourValue(session)) === "skipped", `${label}: Esc counts as skipping`, String(await tourValue(session)));
  check(
    Boolean(await session.evaluate('document.activeElement?.id === "main"')),
    `${label}: focus returns to the page when the tour closes`,
  );

  // The side panel has no Tour, Themes or Light button any more (D27, S1).
  check(
    (await session.evaluate('document.querySelectorAll(".side [data-tour-start], .side .fx-ctl button, .side .fx-ctl a").length === 0')) === true,
    `${label}: the side panel has no Tour, Themes or Light button`,
  );

  // Skip on step 1, then a fresh visit: no restart.
  await session.goto(`${base}/#/overview`);
  await sleep(280);
  check((await tourState(session)).open === false, `${label}: a skipped tour does not start again on a fresh visit`);
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector(\'[data-tour-start="start"]\') !== null', { label: `${label}: How it works again` });
  await click(session, '[data-tour-start="start"]');
  await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: `${label}: a deliberate restart after skipping` });
  check((await tourState(session)).step === 0, `${label}: a deliberate restart works after a skip`);
  await click(session, ".tour-next");
  await session.waitFor('document.querySelector(\'#tour .tour-box\')?.getAttribute("data-tour-step") === "1"', {
    label: `${label}: step 2 before skipping`,
  });
  await click(session, ".tour-skip");
  await session.waitFor('document.querySelector("#tour") === null', { label: `${label}: Skip on step 2` });
  await session.goto(`${base}/#/overview`);
  await sleep(280);
  check((await tourState(session)).open === false, `${label}: skipping on step 2 still stops the automatic start`);
}

/* --------------------------------------------------------------------------- */
/* 3. A member with nothing seeded                                              */
/* --------------------------------------------------------------------------- */

/**
 * A member with nothing: every step must still point at something real, read its own fallback
 * where its element is missing, and never invite a click that cannot act. This is the owner's own
 * situation, and the path whose step 6 was glitchy (T2-R6).
 * @param {any} session
 * @param {string} base
 */
async function firstTimeJourney(session, base) {
  say("");
  say("A first-time member: nothing but their own account");

  await forgetTour(session);
  await session.goto(`${base}/#/overview`);
  await session.waitFor('document.querySelector("#tour .tour-box") !== null', {
    label: "the first-time tour starting by itself",
    timeout: 30_000,
  });
  check(true, "a member with no pods and no pull requests is still offered the tour");

  for (let index = 0; index < TOUR.steps.length; index += 1) {
    const step = TOUR.steps[index];
    await session.waitFor(`document.querySelector('#tour .tour-box')?.getAttribute('data-tour-step') === '${index}'`, {
      label: `first-time step ${index + 1}`,
      timeout: 30_000,
    });
    const state = await tourState(session);
    const where = `first-time step ${index + 1} (${step?.id ?? "?"})`;
    check(state.target !== null, `${where}: something is always highlighted`);
    check(state.boxCoversSpot === false, `${where}: the box does not cover it`);

    // The wording is the step's own: its fallback when its element is missing, its text when not.
    const expected = state.fallback ? step?.fallback : step?.text;
    check(state.text === expected, `${where}: the box says the step's own words`, String(state.text));

    // Where a step names a fallback element (the pod explainer cards), that is what is lit.
    if (state.fallback === true && step?.fallbackSelector !== undefined) {
      check(
        state.selector === step.fallbackSelector,
        `${where}: the spotlight is on the explainer card, not the page header`,
        String(state.selector),
      );
    }

    // The step-6 rule: a try-it shown here names a control that is on the page and can act.
    if (state.tryText !== null) {
      check(state.tryControlState === "live", `${where}: the try-it names a control that can act`, String(state.tryControlState));
    }
    if (state.fallback === true) {
      check(state.tryText === null, `${where}: no try-it is offered for something that is not there`);
    }

    if (index < TOUR.steps.length - 1) await click(session, ".tour-next");
  }
  await click(session, ".tour-next");
  await session.waitFor('document.querySelector("#tour") === null', { label: "the first-time tour finishing" });
  check((await tourValue(session)) === "done", "the first-time tour records that it is done");
}

/* --------------------------------------------------------------------------- */
/* 4. Reduced motion                                                           */
/* --------------------------------------------------------------------------- */

/**
 * @param {any} session
 * @param {string} base
 */
async function reducedMotionJourney(session, base) {
  say("");
  say("Reduced motion");
  await forgetTour(session);
  await session.reducedMotion(true);
  await setAppearance(session, "tide", "dark");
  await session.goto(`${base}/#/overview`);
  await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "the tour under reduced motion" });
  const style = JSON.parse(
    String(
      await session.evaluate(`JSON.stringify((() => {
        const spot = document.querySelector("#tour .tour-spot");
        const box = document.querySelector("#tour .tour-box");
        return {
          spotTransition: getComputedStyle(spot).transitionDuration,
          boxAnimation: getComputedStyle(box).animationDuration,
          spotVisible: spot.getBoundingClientRect().height > 4,
        };
      })())`),
    ),
  );
  check(/^0s(, 0s)*$/.test(style.spotTransition), "reduced motion: the spotlight does not slide", style.spotTransition);
  check(/^0s(, 0s)*$/.test(style.boxAnimation), "reduced motion: the box does not animate in", style.boxAnimation);
  check(style.spotVisible === true, "reduced motion: the highlight is still drawn");
  await click(session, ".tour-skip");
  await session.waitFor('document.querySelector("#tour") === null', { label: "the tour closing under reduced motion" });
  await session.reducedMotion(false);
  await session.goto(`${base}/#/settings`);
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
  const github = await standInGitHub({ identity: FEATT_FIXTURE, token: "gho_featt_local" });
  const newcomerGitHub = await standInGitHub({ identity: FEATT_NEWCOMER, token: "gho_featt_new" });

  const seededAt = new Date().toISOString();
  const richSeed = feattSeedSql(seededAt);
  const newcomerSeed = feattFirstTimeSeedSql(seededAt);
  assertSeedValid(richSeed, "round T", { now: seededAt });
  assertSeedValid(newcomerSeed, "round T first-time", { now: seededAt });

  try {
    await withApp(
      { port: APP_PORT, seedText: richSeed, identity: FEATT_FIXTURE, githubBase: github.url, label: "The round-T member" },
      async (session, base) => {
        // The tour starts by itself right after sign-in; it is skipped here so the picker checks
        // are not measured under a spotlight.
        await session.waitFor('document.querySelector("#tour .tour-box") !== null', {
          label: "the tour after sign-in",
          timeout: 30_000,
        });
        check(true, "the tour starts by itself the first time a member lands on Overview");
        await click(session, ".tour-skip");
        await session.waitFor('document.querySelector("#tour") === null', { label: "the tour being skipped" });

        if (ONLY !== "focus") await pickerJourney(session, base);

        if (ONLY === "") {
          for (const look of RUN_LOOKS) {
            await setAppearance(session, look.variant, look.mode);
            for (const width of RUN_WIDTHS) {
              const label = `${look.variant}/${look.mode} at ${width}`;
              say("");
              say(`The guided tour: ${label}`);
              await session.resize(width, 900);
              await tourJourney(session, base, { label, width });
            }
          }
          await session.resize(1440, 900);
          await reducedMotionJourney(session, base);
        }

        if (ONLY === "focus") {
          await session.resize(1440, 900);
          await setAppearance(session, "tide", "dark");
          await session.goto(`${base}/#/how`);
          await session.waitFor('document.querySelector(\'[data-tour-start="start"]\') !== null', { label: "How it works for the focus check" });
          await forgetTour(session);
          await session.evaluate('document.querySelector(\'[data-tour-start="start"]\').setAttribute("data-focus-probe", "1")');
          await session.evaluate('document.querySelector(\'[data-tour-start="start"]\').focus()');
          await click(session, '[data-tour-start="start"]');
          await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "the tour for the focus check" });
          await session.press("Escape");
          await session.waitFor('document.querySelector("#tour") === null', { label: "the tour closing" });
          check(
            Boolean(await session.evaluate('document.activeElement?.id === "main"')),
            "focus returns to the page when the tour closes",
          );
        }
      },
    );

    if (ONLY === "" || ONLY === "first-time") {
      await withApp(
        {
          port: SECOND_PORT,
          seedText: newcomerSeed,
          identity: FEATT_NEWCOMER,
          githubBase: newcomerGitHub.url,
          label: "A first-time member",
        },
        firstTimeJourney,
      );
    }
  } finally {
    github.close();
    newcomerGitHub.close();
  }

  mkdirSync(EVIDENCE, { recursive: true });
  const summary = [
    "The round-T browser run: the theme picker in every look, and the guided tour.",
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
