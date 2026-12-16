#!/usr/bin/env node
/**
 * FEAT-HOW browser run: the side panel's footer and switch, the four themed tours (with and
 * without a pod), the A1 How it works reader, and the T2 deterministic spotlight cases.
 *
 * Real Worker and local D1; a local stand-in GitHub; six looks at 1440, 1280 and 390 for the
 * layout checks; every tour walked step by step on both seeds.
 *
 *   node scripts/feathow_e2e.mjs
 *   node scripts/feathow_e2e.mjs --keep
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { FEATHOW_MEMBER, FEATHOW_NEWCOMER, feathowFirstTimeSeedSql, feathowSeedSql } from "../fixtures/feathow-seed.mjs";
import { TOURS } from "../public/app/tourSteps.js";
import { HOW_GROUPS, HOW_ORDER } from "../public/app/howFacts.js";
import { MCP_TOOL_LINES } from "../public/app/mcpTools.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-HOW");
const KEEP = process.argv.includes("--keep");
const APP_PORT = Number(process.env.FEATHOW_PORT ?? 8970);
const NEW_PORT = Number(process.env.FEATHOW_NEW_PORT ?? 8971);
const CDP_PORT = Number(process.env.FEATHOW_CDP_PORT ?? 9570);
const LOOKS = [
  ["riso", "light"],
  ["riso", "dark"],
  ["ember", "light"],
  ["ember", "dark"],
  ["tide", "light"],
  ["tide", "dark"],
];
const WIDTHS = [1440, 1280, 390];

const lines = [];
const failures = [];
const say = (line = "") => {
  console.log(line);
  lines.push(line);
};
const check = (ok, label, detail) => {
  const line = `${ok ? "PASS" : "FAIL"}  ${label}${detail === undefined ? "" : `  [${detail}]`}`;
  console.log(line);
  lines.push(line);
  if (!ok) failures.push(label);
};
/** @type {any} */
let session;

async function startApp(port, seedText, identity) {
  const github = await standInGitHub({ identity, token: `gho_how_${port}` });
  await assertPortFree(port);
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-how-db-", seedText });
  const worker = await startWorker({
    root: ROOT,
    port,
    persistTo: persist,
    vars: [
      "ENVIRONMENT:development",
      `GITHUB_API_BASE:${github.url}`,
      `GITHUB_OAUTH_BASE:${github.url}`,
      "OAUTH_CLIENT_ID:local-test-client",
      "OAUTH_CLIENT_SECRET:local-test-secret",
      `INSTANCE_URL:http://127.0.0.1:${port}`,
      `TOKEN_KEY_1:${freshTokenKey()}`,
      `OWNER_GITHUB_ID:${identity.githubId}`,
    ],
  });
  return { port, url: `http://127.0.0.1:${port}`, worker, persist, github };
}

async function signIn(base) {
  await session.goto(`${base}/`);
  await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "the dashboard after sign-in" });
}

const TOUR_PROBE = `JSON.stringify((() => {
  const box = document.querySelector("#tour .tour-box");
  const spot = document.querySelector("#tour .tour-spot");
  if (box === null || spot === null) return { open: false };
  const b = box.getBoundingClientRect(); const s = spot.getBoundingClientRect();
  const sel = box.getAttribute("data-tour-target");
  const target = sel ? document.querySelector(sel) : null;
  const t = target ? target.getBoundingClientRect() : null;
  const overlaps = (a, c) => a.left < c.right - 0.5 && a.right > c.left + 0.5 && a.top < c.bottom - 0.5 && a.bottom > c.top + 0.5;
  return {
    open: true, id: box.getAttribute("data-tour-id"), step: Number(box.getAttribute("data-tour-step")),
    page: box.getAttribute("data-tour-page"), selector: sel, fallback: box.getAttribute("data-tour-fallback") === "true",
    count: box.querySelector(".tour-count")?.textContent ?? null, text: box.querySelector(".tour-text")?.textContent ?? null,
    progress: box.querySelector(".tour-bar")?.getAttribute("aria-valuenow") ?? null,
    role: box.getAttribute("role"), modal: box.getAttribute("aria-modal"), label: box.getAttribute("aria-label"),
    buttons: [...box.querySelectorAll("button")].map((n) => n.textContent.trim()),
    backDisabled: box.querySelector(".tour-back")?.disabled === true,
    link: box.querySelector(".tour-go")?.hidden === false ? box.querySelector(".tour-go").textContent : null,
    linkHref: box.querySelector(".tour-go")?.hidden === false ? box.querySelector(".tour-go").getAttribute("data-tour-link") : null,
    box: { left: b.left, top: b.top, right: b.right, bottom: b.bottom },
    spot: { left: s.left, top: s.top, right: s.right, bottom: s.bottom },
    target: t ? { left: t.left, top: t.top, right: t.right, bottom: t.bottom } : null,
    inside: t !== null && s.left >= t.left - 9 && s.right <= t.right + 9 && s.top >= t.top - 9 && s.bottom <= t.bottom + 9,
    covers: overlaps(b, s), bottomGap: window.innerHeight - b.bottom,
    focused: box.contains(document.activeElement), hash: location.hash,
    dataPage: document.getElementById("main")?.dataset.page ?? null,
  };
})())`;
const probe = async () => JSON.parse(String(await session.evaluate(TOUR_PROBE)));

async function stepWait(tourId, index) {
  await session.waitFor(`document.querySelector('#tour .tour-box')?.getAttribute('data-tour-id') === ${JSON.stringify(tourId)} && document.querySelector('#tour .tour-box')?.getAttribute('data-tour-step') === '${index}'`, { label: `${tourId} step ${index + 1} arriving`, timeout: 15_000 });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await session
      .waitFor(
        `(() => { const box = document.querySelector("#tour .tour-box"); const spot = document.querySelector("#tour .tour-spot"); if (!box || !spot) return false; const target = document.querySelector(box.getAttribute("data-tour-target")); if (!target) return false; const s = spot.getBoundingClientRect(); const t = target.getBoundingClientRect(); return s.left >= t.left - 9 && s.right <= t.right + 9 && s.top >= t.top - 9 && s.bottom <= t.bottom + 9; })()`,
        { label: `${tourId} step ${index + 1} spotlight settling`, timeout: 3000 },
      )
      .catch(() => undefined);
    await sleep(140);
    if ((await probe()).inside === true) return;
  }
}

async function closeAnyTour() {
  const open = await session.evaluate('document.querySelector("#tour .tour-box") !== null');
  if (open) {
    await session.evaluate('document.querySelector(".tour-skip")?.click()');
    await session.waitFor('document.querySelector("#tour") === null', { label: "closing the open tour" });
  }
}

async function startFromPicker(id, base) {
  await closeAnyTour();
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector("[data-tour-picker]") !== null', { label: "the tour picker" });
  await session.evaluate(`document.querySelector('[data-tour-start="${id}"]').click()`);
  await session.waitFor(`document.querySelector('#tour .tour-box')?.getAttribute('data-tour-id') === ${JSON.stringify(id)}`, { label: `the ${id} tour starting from the picker`, timeout: 15_000 });
}

async function walkTour(tour, base, { withPod, width, shot }) {
  const label = `${tour.id} tour (${withPod ? "in a pod" : "no pod"}, ${width})`;
  if (tour.id === "start" && !withPod) {
    // The newcomer's first landing auto-offers Getting started (checked before the walk).
  } else {
    await startFromPicker(tour.id, base);
  }
  const first = await probe();
  check(first.open === true && first.id === tour.id, `${label}: the tour is open with its own id`, String(first.id));
  check(first.role === "dialog" && first.modal === "true" && first.label === "Guided tour", `${label}: the box is a modal dialog`);
  check(first.focused === true, `${label}: focus is inside the tour`);
  if (shot) {
    mkdirSync(EVIDENCE, { recursive: true });
    await session.screenshot(join(EVIDENCE, `tour-${tour.id}-first-step-riso-dark-${width}.png`));
  }
  for (let i = 0; i < tour.steps.length; i += 1) {
    await stepWait(tour.id, i);
    const state = await probe();
    const step = tour.steps[i];
    const where = `${label}, step ${i + 1} (${step.id})`;
    check(state.count === `Step ${i + 1} of ${tour.steps.length}`, `${where}: counter`, String(state.count));
    check(state.progress === String(Math.round(((i + 1) / tour.steps.length) * 100)), `${where}: progress`, String(state.progress));
    check(state.buttons.includes("Skip tour") && state.buttons.includes("Back"), `${where}: Skip and Back are there`, state.buttons.join(" / "));
    check(state.backDisabled === (i === 0), `${where}: Back is disabled exactly at the first step`);
    check(state.buttons.includes(i === tour.steps.length - 1 ? "Finish" : "Next") || state.link !== null, `${where}: Next/Finish`, state.buttons.join(" / "));
    check(state.target !== null, `${where}: target exists`, state.selector);
    const expected = state.fallback ? step.fallback : step.text;
    check(state.text === expected, `${where}: says the step's own words`, String(state.text).slice(0, 60));
    if (withPod) check(state.fallback === false, `${where}: points at its real element`, `${state.selector} fallback=${state.fallback}`);
    else if (step.page === "pods") check(state.fallback === true, `${where}: a no-pod member gets the fallback`, `${state.selector}`);
    check(state.inside === true, `${where}: spotlight on the target`, `${JSON.stringify(state.spot)} vs ${JSON.stringify(state.target)}`);
    check(state.covers === false, `${where}: box does not cover the spotlight`);
    if (width === 390) check(state.bottomGap <= 26, `${where}: box at the bottom at 390`, String(Math.round(state.bottomGap)));
    if (i < tour.steps.length - 1) await session.evaluate('document.querySelector(".tour-next").click()');
  }
  const last = await probe();
  check(last.link !== null && last.linkHref === "#/how", `${label}: the last step links to How it works`, String(last.linkHref));
  await session.evaluate('document.querySelector(".tour-next").click()');
  await session.waitFor('document.querySelector("#tour") === null', { label: `${label}: closing on Finish`, timeout: 5000 });
  const done = String(await session.evaluate(`localStorage.getItem(${JSON.stringify(`ossledger.tour.${tour.id}`)})`));
  check(done === "done", `${label}: remembers it was finished`, done);
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector("[data-tour-picker]") !== null', { label: "picker after finishing" });
  const marked = String(await session.evaluate(`document.querySelector('[data-tour-start="${tour.id}"]')?.getAttribute("data-finished")`));
  check(marked === "true", `${label}: the picker marks it finished`);
}

const SIDEBAR_PROBE = `JSON.stringify((() => {
  const side = document.querySelector(".side"); const ctl = side.querySelector(".fx-ctl");
  const foot = side.querySelector(".side-foot"); const how = side.querySelector(".side-how"); const sw = side.querySelector(".mode-switch");
  const nav = document.getElementById("nav");
  const b = (n) => n ? n.getBoundingClientRect() : null;
  const items = foot ? [...foot.children].map((c) => b(c)) : [];
  return {
    ctlChildren: ctl ? ctl.children.length : -1, ctlText: ctl ? ctl.textContent.trim() : "",
    topLinks: ctl ? ctl.querySelectorAll("button, a").length : -1,
    foot: b(foot), howHref: how?.getAttribute("href") ?? null, howCurrent: how?.getAttribute("aria-current") ?? null,
    sw: sw ? { role: sw.getAttribute("role"), checked: sw.getAttribute("aria-checked"), label: sw.textContent.trim(), aria: sw.getAttribute("aria-label") } : null,
    nav: b(nav), navMarker: nav ? nav.querySelector(":scope > .fx-ind") !== null : false,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    items: items.map((r) => r ? { top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width) } : null),
    side: b(side),
  };
})())`;
const sidebarState = async () => JSON.parse(String(await session.evaluate(SIDEBAR_PROBE)));

async function setAppearance(variant, mode) {
  const status = String(await session.evaluate(`fetch("/api/v1/me/appearance", { method: "PUT", headers: { "content-type": "application/json", origin: location.origin }, body: JSON.stringify({ variant: "${variant}", mode: "${mode}" }), credentials: "same-origin" }).then((r) => r.status)`));
  return status;
}

async function sidebarChecks(base) {
  say("");
  say("The side panel: no top cluster; How it works and the mode switch at the foot");
  for (const [variant, mode] of LOOKS) {
    await setAppearance(variant, mode);
    for (const width of WIDTHS) {
      await session.resize(width, 900);
      await session.goto(`${base}/#/overview`);
      await sleep(250);
      const s = await sidebarState();
      const where = `${variant}/${mode} at ${width}`;
      check(s.ctlChildren === 0 && s.ctlText === "" && s.topLinks === 0, `${where}: no Light, Themes or Tour at the top`, `${s.ctlChildren}/${s.topLinks} ${s.ctlText}`);
      check(s.howHref === "#/how" && s.sw !== null, `${where}: footer has How it works and the switch`);
      check(s.sw && s.sw.role === "switch" && (s.sw.checked === "true" || s.sw.checked === "false"), `${where}: the switch announces its state`, JSON.stringify(s.sw));
      const expectedLab = mode === "dark" ? "Dark" : "Light";
      check(s.sw && s.sw.label === expectedLab, `${where}: the switch says ${expectedLab}`, s.sw?.label);
      check(s.overflow <= 1, `${where}: no sideways overflow`, String(s.overflow));
      if (width > 760) {
        check(s.foot !== null && s.side !== null && Math.abs(s.side.bottom - s.foot.bottom) < 60, `${where}: the footer sits at the bottom of the panel`, s.foot && s.side ? `${Math.round(s.side.bottom - s.foot.bottom)}` : "none");
      } else {
        const afterNav = s.foot !== null && s.nav !== null && s.foot.top >= s.nav.bottom - 2;
        check(afterNav, `${where}: on a phone the footer sits after the page links`, s.foot && s.nav ? `${Math.round(s.foot.top)} / ${Math.round(s.nav.bottom)}` : "none");
        const tops = s.items.map((r) => r.top);
        check(Math.max(...tops) - Math.min(...tops) <= 12, `${where}: the two footer items sit together`, tops.join(","));
      }
      if (variant === "riso" && mode === "dark") {
        mkdirSync(EVIDENCE, { recursive: true });
        await session.screenshot(join(EVIDENCE, `sidebar-riso-dark-${width}.png`));
      }
    }
  }
  // The How it works page marks its own footer entry and leaves no marker in the list.
  await setAppearance("riso", "dark");
  await session.resize(1440, 900);
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector(".hw-reader") !== null', { label: "How it works" });
  const s = await sidebarState();
  check(s.howCurrent === "page", "How it works marks itself in the footer", String(s.howCurrent));
  check(s.navMarker === false, "the sliding marker is not left in the list when the page is in the footer");
  for (const variant of ["riso", "ember", "tide"]) {
    await setAppearance(variant, "dark");
    await session.goto(`${base}/#/overview`);
    const before = await session.evaluate('document.documentElement.getAttribute("data-theme")');
    await session.evaluate('document.querySelector(".mode-switch").click()');
    await sleep(200);
    const sw = JSON.parse(String(await session.evaluate('JSON.stringify({ aria: document.querySelector(".side-foot .mode-switch")?.getAttribute("aria-checked"), lab: document.querySelector(".side-foot .mode-lab")?.textContent, theme: document.documentElement.getAttribute("data-theme") })')));
    check(before === "dark" && sw.theme === "light", `${variant}: the switch flips the mode`);
    check(sw.aria === "false" && sw.lab === "Light", `${variant}: the switch says Light and announces unchecked`, JSON.stringify(sw));
    await sleep(300);
    await session.goto(`${base}/#/overview`);
    await sleep(200);
    const theme = await session.evaluate('document.documentElement.getAttribute("data-theme")');
    check(theme === "light", `${variant}: the chosen mode persists after a reload`, String(theme));
    await session.evaluate('document.querySelector(".mode-switch").click()');
    await sleep(250);
  }
  // Themes stay in Settings, and Settings opens the same picker on How it works.
  await session.goto(`${base}/#/settings`);
  await session.waitFor('document.querySelector("[data-theme-pick]") !== null', { label: "Settings appearance" });
  const settings = JSON.parse(String(await session.evaluate('JSON.stringify({ themes: document.querySelectorAll("[data-theme-pick]").length, picker: document.querySelector("[data-open-tour-picker]") !== null })')));
  check(settings.themes === 3, "themes stay in Settings", String(settings.themes));
  check(settings.picker === true, "Settings keeps a Tour entry");
  await session.evaluate('document.querySelector("[data-open-tour-picker]").click()');
  await session.waitFor('document.querySelector("[data-tour-picker]") !== null && location.hash === "#/how"', { label: "Settings opening the picker", timeout: 5000 });
  check(true, "Settings opens the same picker on How it works");
}

async function readerChecks(base) {
  say("");
  say("How it works: the A1 reader");
  await setAppearance("riso", "dark");
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector(".hw-reader") !== null', { label: "the reader" });
  const top = JSON.parse(String(await session.evaluate(`JSON.stringify({
    picker: document.querySelectorAll("[data-tour-start]").length,
    cards: [...document.querySelectorAll("[data-tour-start]")].map((b) => ({ id: b.getAttribute("data-tour-start"), text: b.textContent })),
    groups: [...document.querySelectorAll(".hw-index-g")].map((g) => g.textContent),
    topics: [...document.querySelectorAll(".hw-index-b")].map((b) => b.getAttribute("data-id")),
  })`)));
  check(top.picker === 4, "the picker has four tour cards", String(top.picker));
  check(top.cards.map((c) => c.id).join(",") === TOURS.map((t) => t.id).join(","), "the cards are the four tours in order");
  check(top.groups.join("|") === HOW_GROUPS.map((g) => g.title).join("|"), "the index groups match the mock's four", top.groups.join("|"));
  check(top.topics.join(",") === HOW_ORDER.join(","), "the index lists all fifteen topics in order");
  const parts = `JSON.stringify((() => {
    const card = document.querySelector('[data-part="reader"]');
    const order = [".hw-read-top", ".hw-read-h", ".hw-lead", ".hw-block .hw-facts", ".hw-steps", ".hw-example", ".hw-q"];
    const idx = order.map((s) => { const n = card?.querySelector(s); return n ? [...card.querySelectorAll("*")].indexOf(n) : -1; });
    const headings = [...(card?.querySelectorAll(".hw-sub") ?? [])].map((h) => h.textContent);
    const exLast = card?.querySelector(".hw-ex-lines li:last-child");
    return {
      topic: card?.getAttribute("data-topic"), eyebrow: card?.querySelector(".hw-eyebrow")?.textContent ?? "",
      topicNo: card?.querySelector(".hw-read-top .hint")?.textContent ?? "", title: card?.querySelector(".hw-read-h")?.textContent ?? "",
      go: card?.querySelector(".hw-go")?.getAttribute("href") ?? null, goText: card?.querySelector(".hw-go")?.textContent ?? "",
      has: { lead: !!card?.querySelector(".hw-lead"), facts: (card?.querySelectorAll(".hw-facts li") ?? []).length, steps: (card?.querySelectorAll(".hw-steps li") ?? []).length, example: !!card?.querySelector(".hw-example"), know: (card?.querySelectorAll(".hw-block") ?? []).length, faq: (card?.querySelectorAll(".hw-q") ?? []).length },
      headings, idx, exLastWeight: exLast ? getComputedStyle(exLast).fontWeight : null,
      guide: !!card?.querySelector("[data-agent-guide]"), tools: (card?.querySelectorAll(".guide-tool-list li") ?? []).length,
      prev: card?.querySelector(".hw-prev")?.disabled, next: card?.querySelector(".hw-next")?.disabled,
      hash: location.hash,
    };
  })())`;
  // Walk every topic through the index and check all seven parts.
  for (const id of HOW_ORDER) {
    await session.evaluate(`document.querySelector('.hw-index-b[data-id="${id}"]').click()`);
    await sleep(80);
    const p = JSON.parse(String(await session.evaluate(parts)));
    const where = `topic ${id}`;
    check(p.topic === id, `${where}: is the one shown`, String(p.topic));
    check(new RegExp(`^Topic \\d+ of 15$`).test(p.topicNo), `${where}: says Topic n of 15`, p.topicNo);
    check(p.eyebrow.length > 2, `${where}: has its group eyebrow`);
    check(p.title.length > 3, `${where}: has its title`);
    check(p.has.lead === true && p.has.facts >= 1 && p.has.steps >= 3 && p.has.example === true && p.has.know >= 2 && p.has.faq >= 1, `${where}: renders all seven parts`, JSON.stringify(p.has));
    check(p.headings.includes("Key numbers") && p.headings.includes("How it works") && p.headings.includes("Good to know") && p.headings.includes("Questions people ask"), `${where}: the part headings`, p.headings.join(" / "));
    const sorted = p.idx.every((x, i) => x >= 0 && (i === 0 || x >= p.idx[i - 1]));
    check(sorted, `${where}: the parts are in the owner's order`, p.idx.join(","));
    check(Number(p.exLastWeight) >= 600, `${where}: the example's result line is emphasised`, String(p.exLastWeight));
    check(p.go !== null && p.go.startsWith("#/"), `${where}: Go to link names a page`, String(p.go));
    check(p.hash === `#/how/${id}`, `${where}: the hash deep-links it`, p.hash);
    if (id === "agent") {
      check(p.guide === true && p.tools === MCP_TOOL_LINES.length, `${where}: keeps the connection guide with every tool`, `${p.tools}/${MCP_TOOL_LINES.length}`);
    }
  }
  // Previous / Next walk the whole order, disabling at the ends.
  await session.evaluate(`history.replaceState(null, "", "#/how"); document.querySelector('.hw-index-b[data-id="prs"]').click()`);
  await sleep(100);
  let p0 = JSON.parse(String(await session.evaluate(parts)));
  check(p0.prev === true && p0.next === false, "the first topic disables Previous and enables Next");
  for (let i = 1; i < HOW_ORDER.length; i += 1) {
    await session.evaluate('document.querySelector(".hw-next").click()');
    await sleep(60);
    const cur = JSON.parse(String(await session.evaluate(parts)));
    check(cur.topic === HOW_ORDER[i], `Next moves to ${HOW_ORDER[i]}`, String(cur.topic));
  }
  const lastP = JSON.parse(String(await session.evaluate(parts)));
  check(lastP.next === true, "the last topic disables Next");
  await session.evaluate('document.querySelector(".hw-prev").click()');
  await sleep(60);
  const backP = JSON.parse(String(await session.evaluate(parts)));
  check(backP.topic === HOW_ORDER[HOW_ORDER.length - 2], "Previous goes back one topic", String(backP.topic));
  // Search filters, and says so when nothing matches.
  await session.evaluate(`(() => { const s = document.querySelector(".hw-index input"); s.value = "claim"; s.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await sleep(80);
  const filtered = Number(await session.evaluate('document.querySelectorAll(".hw-index-b").length'));
  check(filtered >= 1 && filtered < HOW_ORDER.length, "search narrows the index", String(filtered));
  await session.evaluate(`(() => { const s = document.querySelector(".hw-index input"); s.value = "zzzznothing"; s.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await sleep(80);
  const none = await session.evaluate('document.querySelector(".hw-index .hint")?.textContent ?? ""');
  check(none.includes("Nothing matches"), "a search with no match says so", String(none).slice(0, 60));
  await session.evaluate('(() => { const s = document.querySelector(".hw-index input"); s.value = ""; s.dispatchEvent(new Event("input", { bubbles: true })); })()');
  await sleep(60);
  // Keyboard: arrow keys move through the index.
  await session.evaluate('(() => { document.querySelector(".hw-index-b").focus(); })()');
  const firstId = await session.evaluate('document.activeElement?.getAttribute("data-id")');
  await session.press("ArrowDown");
  const nextId = await session.evaluate('document.activeElement?.getAttribute("data-id")');
  check(firstId !== null && nextId !== null && nextId !== firstId, "arrow keys move through the index", `${firstId} -> ${nextId}`);
  // Deep links.
  for (const [id, needle] of [["credits", "Credits"], ["agent", "/mcp"]]) {
    await session.goto(`${base}/#/how/${id}`);
    await session.waitFor(`document.querySelector('[data-part="reader"]') !== null && document.querySelector('[data-part="reader"]').getAttribute("data-topic") === "${id}"`, { label: `deep link ${id}` });
    const p = JSON.parse(String(await session.evaluate(parts)));
    check(p.topic === id && p.hash === `#/how/${id}`, `#/how/${id} opens that topic`);
    check(p.title.includes(needle) || (await session.evaluate(`document.querySelector('[data-part="reader"]').textContent.includes(${JSON.stringify(needle)})`)) === true, `deep link ${id} shows its content`);
    if (id === "credits" || id === "agent") {
      mkdirSync(EVIDENCE, { recursive: true });
      for (const width of [1440, 390]) {
        await session.resize(width, 900);
        await sleep(1400);
        await session.screenshot(join(EVIDENCE, `how-${id}-riso-dark-${width}.png`));
      }
      await session.resize(1440, 900);
    }
  }
}

async function layoutChecks(base) {
  say("");
  say("How it works: no sideways overflow, no long empty band (six looks at 1440/1280/390)");
  for (const [variant, mode] of LOOKS) {
    await setAppearance(variant, mode);
    for (const width of WIDTHS) {
      await session.resize(width, 900);
      await session.goto(`${base}/#/how/credits`);
      await session.waitFor('document.querySelector(\'[data-part="reader"]\') !== null', { label: "reader" });
      await sleep(200);
      const m = JSON.parse(String(await session.evaluate(`JSON.stringify((() => {
        const card = document.querySelector('[data-part="reader"]'); const cr = card.getBoundingClientRect();
        const last = card.querySelector(".hw-read-foot")?.getBoundingClientRect() ?? card.lastElementChild.getBoundingClientRect();
        return { overflow: document.documentElement.scrollWidth - window.innerWidth, tail: Math.round(cr.bottom - last.bottom), cardW: Math.round(cr.width), vw: window.innerWidth };
      })())`)));
      check(m.overflow <= 1, `${variant}/${mode} @${width}: no sideways overflow`, String(m.overflow));
      check(m.tail >= -2 && m.tail <= 70, `${variant}/${mode} @${width}: no long empty band under the topic`, String(m.tail));
    }
  }
  await setAppearance("riso", "dark");
  await session.resize(1440, 900);
  // Reduced motion: switching topic draws no swap animation.
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector(".hw-reader") !== null', { label: "reader" });
  await session.reducedMotion(true);
  await session.evaluate('document.querySelector(\'.hw-index-b[data-id="metrics"]\').click()');
  await sleep(80);
  const swap = await session.evaluate('document.querySelector(\'[data-part="reader"]\').classList.contains("hw-swap")');
  await session.reducedMotion(false);
  check(swap === false, "reduced motion: switching topic adds no swap animation");
}

async function spotlightFollowChecks(base) {
  say("");
  say("T2: the spotlight follows a moved, grown and replaced target, and a slow read");
  await closeAnyTour();
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector("[data-tour-picker]") !== null', { label: "picker" });
  await session.evaluate('document.querySelector(\'[data-tour-start="start"]\').click()');
  await stepWait("start", 0);
  // 1. Content inserted above the target after the step is drawn.
  await session.evaluate('(() => { const b = document.createElement("div"); b.id = "how-probe-banner"; b.style.height = "44px"; b.style.background = "var(--accent)"; document.getElementById("main").prepend(b); })()');
  let ok = false;
  for (let i = 0; i < 20 && !ok; i += 1) {
    await sleep(80);
    const s = await probe();
    ok = s.inside === true && s.covers === false;
  }
  let s = await probe();
  check(ok, "T2 moved: the spotlight follows content inserted above it", JSON.stringify(s.spot));
  check(s.covers === false, "T2 moved: the box does not cover the moved target");
  // 2. The target is replaced by a redraw and moves: the tour re-finds the new element.
  await session.evaluate('document.getElementById("how-probe-banner")?.remove()');
  await sleep(350);
  const beforeTop = (await probe()).target?.top ?? 0;
  await session.evaluate('(() => { const t = document.querySelector("#main .ph"); const c = t.cloneNode(true); c.style.marginTop = "70px"; t.replaceWith(c); })()');
  ok = false;
  for (let i = 0; i < 15 && !ok; i += 1) {
    await sleep(80);
    const st = await probe();
    ok = st.inside === true && st.target !== null && st.target.top - beforeTop > 40;
  }
  s = await probe();
  check(ok, "T2 replace: the spotlight re-finds a redrawn target that moved", `${JSON.stringify(s.spot)} vs ${JSON.stringify(s.target)}`);
  // 3. The target grows taller than the room above the box: shown from its top.
  await session.evaluate('(() => { const t = document.querySelector("#main .ph"); const b = document.createElement("div"); b.style.height = "900px"; t.appendChild(b); })()');
  await sleep(500);
  s = await probe();
  check(s.target !== null && s.target.top >= 4, "T2 grow: a target taller than the room is shown from its top", s.target ? String(Math.round(s.target.top)) : "none");
  check(s.inside === true, "T2 grow: the spotlight stays on the grown target", `${JSON.stringify(s.spot)} vs ${JSON.stringify(s.target)}`);
  check(s.covers === false, "T2 grow: the box never covers the spotlight");
  // 4. Phone width.
  await session.resize(390, 900);
  await sleep(300);
  await session.evaluate('(() => { const b = document.createElement("div"); b.id = "how-probe-banner"; b.style.height = "24px"; b.style.background = "var(--accent)"; document.getElementById("main").prepend(b); })()');
  await sleep(400);
  s = await probe();
  check(s.inside === true && s.covers === false, "T2 phone: the spotlight stays on the target at 390", String(s.selector));
  check(s.bottomGap <= 26, "T2 phone: the box sits at the bottom at 390", String(Math.round(s.bottomGap)));
  await session.resize(1440, 900);
  await closeAnyTour();
  // 5. Slow read: the rotation read is delayed; the step waits for the real element.
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector("[data-tour-picker]") !== null', { label: "picker" });
  await session.evaluate(`(() => { const real = window.fetch.bind(window); window.fetch = (input, init) => { const url = String(input?.url ?? input); if (url.includes("/rotation")) return new Promise((res, rej) => { window.reviewDelayStarted = performance.now(); setTimeout(() => { window.reviewDelayElapsed = performance.now() - window.reviewDelayStarted; real(input, init).then(res, rej); }, 900); }); return real(input, init); }; })()`);
  await session.evaluate('document.querySelector(\'[data-tour-start="turns"]\').click()');
  await stepWait("turns", 0);
  const delay = await session.evaluate('window.reviewDelayElapsed ?? 0');
  check(delay >= 895, "Reviewer: the slow rotation request was actually delayed", String(delay));
  s = await probe();
  check(s.fallback === false && s.selector === '[data-card="rotation"] .rt-next', "T2 slow read: the step waits for the real element", `${s.selector} fallback=${s.fallback}`);
  check(s.inside === true, "T2 slow read: the spotlight is on the element when it arrives");
  await closeAnyTour();
  await session.goto(`${base}/#/overview`);
}

async function main() {
  const rich = await startApp(APP_PORT, feathowSeedSql(new Date().toISOString()), FEATHOW_MEMBER);
  const newcomer = await startApp(NEW_PORT, feathowFirstTimeSeedSql(new Date().toISOString()), FEATHOW_NEWCOMER);
  let chrome = null;
  try {
    chrome = await launch({ port: CDP_PORT });
    session = chrome.session;
    await session.resize(1440, 900);
    await signIn(rich.url);
    // A first visit offers Getting started by itself.
    await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "the first-visit tour", timeout: 12_000 });
    const auto = await probe();
    check(auto.id === "start" && auto.step === 0, "a first visit to Overview offers Getting started", String(auto.id));
    await closeAnyTour();
    const skipped = String(await session.evaluate('localStorage.getItem("ossledger.tour.start")'));
    check(skipped === "skipped", "skipping records the tour as seen", skipped);

    await sidebarChecks(rich.url);
    await readerChecks(rich.url);
    await layoutChecks(rich.url);
    await spotlightFollowChecks(rich.url);

    say("");
    say("The four tours in a pod (riso dark, 1440)");
    await setAppearance("riso", "dark");
    await session.resize(1440, 900);
    for (const tour of TOURS) await walkTour(tour, rich.url, { withPod: true, width: 1440, shot: true });
    // The last step's own link opens How it works.
    await session.goto(`${rich.url}/#/how`);
    await session.resize(1440, 900);
    await session.waitFor('document.querySelector("[data-tour-picker]") !== null', { label: "picker" });
    await session.evaluate('document.querySelector(\'[data-tour-start="tools"]\').click()');
    await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "tools tour" });
    const toolsLength = TOURS.find((t) => t.id === "tools").steps.length;
    for (let i = 0; i < toolsLength - 1; i += 1) {
      await stepWait("tools", i);
      await session.evaluate('document.querySelector(".tour-next").click()');
    }
    await stepWait("tools", toolsLength - 1);
    await session.evaluate('document.querySelector(".tour-go").click()');
    await session.waitFor('location.hash === "#/how" && document.querySelector("#tour") === null', { label: "the tour link opening How it works", timeout: 5000 });
    check(true, "a tour's last step opens How it works");
    say("");
    say("The four tours for a member with no pod (390)");
    await signIn(newcomer.url);
    await session.resize(390, 900);
    await session.waitFor('document.querySelector("#tour .tour-box") !== null', { label: "the newcomer's first-visit tour", timeout: 12_000 });
    const newAuto = await probe();
    check(newAuto.id === "start", "a newcomer's first visit offers Getting started");
    for (const tour of TOURS) await walkTour(tour, newcomer.url, { withPod: false, width: 390, shot: true });
    say("");
    say(`${failures.length === 0 ? "All browser checks passed." : `${failures.length} check(s) failed.`}`);
    mkdirSync(EVIDENCE, { recursive: true });
    writeFileSync(join(EVIDENCE, "browser-run.txt"), `${lines.join("\n")}\n`);
  } finally {
    if (chrome !== null) await chrome.close().catch(() => undefined);
    killWorker(rich.worker.child);
    killWorker(newcomer.worker.child);
    await rich.github.close();
    await newcomer.github.close();
    if (!KEEP) {
      rmSync(rich.persist, { recursive: true, force: true });
      rmSync(newcomer.persist, { recursive: true, force: true });
    }
  }
  process.exit(failures.length === 0 ? 0 : 1);
}

void main();
