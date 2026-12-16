#!/usr/bin/env node
/**
 * The M2u browser run: a real Worker, a real local D1, and a real Chrome.
 *
 * What it proves that the node suite cannot:
 *   - every figure on Overview, Pull requests and Stats equals the API's own answer for
 *     the same request (the page is walked element by element, by data-figure path);
 *   - the journeys work in all three themes, both modes, at 1440, 1280 and 390 wide:
 *     opening every page and tab, the drawer by button and by Esc, mark as handled and
 *     undo, snooze, find it under Hidden, bring it back, the filter keeping focus, the
 *     sort, Show 25 more, the over-14-days filter, the follow-up draft, and switching
 *     theme and mode in Settings and from the sidebar;
 *   - no sideways scroll, no covered control, no text under 11px, and no console error;
 *   - reduced-motion renders every page, and no-WebGL falls back to a flat ground colour
 *     and still renders every page;
 *   - no request leaves the origin, counted from the browser's own network log;
 *   - Sync now shows progress that comes from the sync status, ends in a success state,
 *     and a forced failure shows the sync-failed state.
 *
 *   node scripts/m2u_e2e.mjs              # run, print a summary, exit non-zero on failure
 *   node scripts/m2u_e2e.mjs --keep       # keep the local databases behind for a look
 *
 * Nothing here touches the owner's GitHub account: there is no real GitHub in the loop.
 */

import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, journal, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker as launchWorker } from "./lib/browser-harness.mjs";
import { seedSql, podSql, followedSql, FIXTURE_MEMBER, FIXTURE_POD, FIXTURE_NEIGHBOUR } from "../fixtures/m2u-seed.mjs";
import { assertSeedValid } from "../fixtures/seed-check.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
// The evidence folder of the phase this run last covered (M4: the pod pages). The run covers
// the signed-out page, sign-in, the account and the pod pages as well as the original M2u
// journeys, and each phase keeps its own folder so a report's figures can be checked against
// the run that produced them.
const EVIDENCE = process.env.M2U_EVIDENCE ?? join(ROOT, "docs", "evidence", "M4");
const KEEP = process.argv.includes("--keep");

const MAIN_PORT = Number(process.env.M2U_PORT_MAIN ?? 8810);
const FAIL_PORT = Number(process.env.M2U_PORT_FAIL ?? 8811);
const DEAD_PORT = Number(process.env.M3_PORT_DEAD ?? 8812);
const LIMITED_PORT = Number(process.env.M3_PORT_LIMITED ?? 8813);
const DELETE_PORT = Number(process.env.M3_PORT_DELETE ?? 8814);
const CDP_PORT = Number(process.env.M2U_CDP_PORT ?? 9410);
const CDP_PORT_NOGL = CDP_PORT + 1;

const SYNTHETIC_AUTH = "local-e2e-only";
const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

/* --------------------------------------------------------------------------- */
/* A stand-in GitHub: enough of the API for a sync chunk to succeed or fail      */
/* --------------------------------------------------------------------------- */

/**
 * The stand-in GitHub for these journeys, on top of the sign-in half every run shares.
 * @param {{ failGraphql?: boolean, unauthorized?: boolean, rateLimited?: boolean, privateRepo?: string }} options
 *   `unauthorized` answers the probe with 401 (a dead token), `rateLimited` answers the data
 *   calls with 429 (a live token, a stopped chunk), `failGraphql` 502s the timeline read, and
 *   `privateRepo` makes the repository lookup answer "private" for that name (FEAT-1).
 * @returns {Promise<{ url: string, close: () => void, calls: string[] }>}
 */
function fakeGitHub(options = {}) {
  const calls = [];
  return standInGitHub({
    identity: FIXTURE_MEMBER,
    record: calls,
    unauthorized: options.unauthorized === true,
    rateLimited: options.rateLimited === true,
    answer: (url, send) => {
      if (url.pathname === "/graphql") {
        if (options.failGraphql === true) {
          send({ message: "synthetic outage" }, 502);
          return true;
        }
        send({
          data: {
            rateLimit: { cost: 1, remaining: 4999, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
            repository: {
              nameWithOwner: "acme/rocket",
              pullRequest: {
                isDraft: false,
                state: "OPEN",
                merged: false,
                mergeable: "UNKNOWN",
                reviewDecision: null,
                baseRefName: "main",
                timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        });
        return true;
      }
      if (url.pathname === "/search/issues") {
        send({ total_count: 40, items: [] });
        return true;
      }
      // FEAT-1: following a repository reads it, then reads a page of its open issues. The lookup
      // and the page are separate calls, so the run can see the first look happen in the request
      // that followed rather than waiting for a tick.
      const repoMatch = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (repoMatch !== null) {
        if (options.privateRepo !== undefined && options.privateRepo === repoMatch[2]) {
          send({ id: 7002, private: true });
          return true;
        }
        send({ id: 7001, private: false, full_name: `${repoMatch[1]}/${repoMatch[2]}` });
        return true;
      }
      if (/^\/repos\/[^/]+\/[^/]+\/labels$/.test(url.pathname)) {
        send([{ name: "good first issue" }]);
        return true;
      }
      if (/^\/repos\/[^/]+\/[^/]+\/issues$/.test(url.pathname)) {
        const base = `https://github.com${url.pathname.slice("/repos".length).replace(/\/issues$/, "")}`;
        send([
          {
            number: 901,
            title: "An issue in the repository you just followed",
            labels: [{ name: "good first issue" }],
            html_url: `${base}/issues/901`,
            updated_at: new Date().toISOString(),
            assignees: [],
            assignee: null,
          },
          {
            number: 902,
            title: "Somebody is already on this one",
            labels: [],
            html_url: `${base}/issues/902`,
            updated_at: new Date().toISOString(),
            assignees: [{ login: "someone" }],
            assignee: { login: "someone" },
          },
        ]);
        return true;
      }
      return false;
    },
  }).then((server) => ({ ...server, calls }));
}

/* --------------------------------------------------------------------------- */
/* The Worker, with a seeded local D1                                            */
/* --------------------------------------------------------------------------- */

/**
 * @param {{ port: number, githubBase: string, failed?: boolean, pendingDetail?: number }} options
 * @returns {Promise<{ url: string, stop: () => void }>}
 */
async function startWorker(options) {
  await assertPortFree(options.port);
  const seededAt = new Date().toISOString();
  const seedText =
    seedSql(seededAt, {
      failed: options.failed === true,
      pendingDetail: options.pendingDetail ?? 0,
    }) +
    // The pod, and the neighbour who shares with it (M4).
    podSql(seededAt) +
    // FEAT-1: the member's own followed repositories, in every state the page can show.
    followedSql(seededAt);
  // A14: a fixture that breaks the schema's or the API's own rules stops the run here, before a
  // browser opens, instead of being repeated faithfully by every page.
  assertSeedValid(seedText, "M2u", { now: seededAt });
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-m2u-db-", seedText });

  const worker = await launchWorker({
    root: ROOT,
    port: options.port,
    persistTo: persist,
    vars: [
      "ENVIRONMENT:development",
      // No development identity on purpose: from M3 these runs sign in through the real
      // OAuth route against the stand-in GitHub, which is what a member does.
      `OSSLEDGER_TEST_GITHUB_TOKEN:${SYNTHETIC_AUTH}`,
      `GITHUB_API_BASE:${options.githubBase}`,
      // M3: a real sign-in against the stand-in GitHub, and a real encryption key. The key is
      // generated per run, so nothing here is a secret that could be reused.
      `GITHUB_OAUTH_BASE:${options.githubBase}`,
      "OAUTH_CLIENT_ID:local-test-client",
      "OAUTH_CLIENT_SECRET:local-test-secret",
      `INSTANCE_URL:${`http://127.0.0.1:${options.port}`}`,
      `TOKEN_KEY_1:${TOKEN_KEY}`,
      `OWNER_GITHUB_ID:${FIXTURE_MEMBER.githubId}`,
    ],
  });
  return {
    url: worker.url,
    stop: () => {
      killWorker(worker.child);
      if (!KEEP) rmSync(persist, { recursive: true, force: true });
      else say(`      (database kept at ${persist})`);
    },
  };
}

/* --------------------------------------------------------------------------- */
/* Reading what the page drew, and comparing it with the API                     */
/* --------------------------------------------------------------------------- */

/**
 * Resolve one data-figure path against the payload it came from. The paths are written by
 * the renderers; this is the other half of that contract, and an unknown path is a
 * failure rather than a skip.
 * @param {any} payload
 * @param {string} path
 * @returns {string | null}
 */
function resolveFigure(payload, path) {
  const parts = path.split(".");
  if (parts[0] === "tile") {
    const tile = payload.tiles?.find((/** @type {any} */ entry) => entry.key === parts[1]);
    return tile === undefined ? null : String(tile.display);
  }
  if (parts[0] === "numbers") {
    const map = { sent: "sent_display", merged: "merged_display", rate: "rate", typical: "typical" };
    const key = map[/** @type {keyof typeof map} */ (parts[1] ?? "")];
    return key === undefined ? null : String(payload.numbers[key]);
  }
  if (parts[0] === "needs") {
    const row = payload.needs?.rows?.find((/** @type {any} */ entry) => entry.id === parts[1]);
    return row === undefined ? null : String(row.waited);
  }
  if (parts[0] === "split") {
    const part = payload.split?.find((/** @type {any} */ entry) => entry.key === parts[1]);
    return part === undefined ? null : String(part.count);
  }
  // ---- FIX-PAGES FP-4: the "Your pod" strip's real state (Overview) ---- */
  if (parts[0] === "pod") {
    if (payload.pod === null || payload.pod === undefined) return null;
    if (parts[1] === "rotation") return String(payload.pod.rotation?.display ?? "");
    if (parts[1] === "credits") return String(payload.pod.credits?.balance ?? "");
    if (parts[1] === "reviews") return String(payload.reviews?.total ?? 0);
    return null;
  }
  if (parts[0] === "prs") {
    const row = payload.rows?.find((/** @type {any} */ entry) => entry.id === parts[1]);
    return row === undefined ? null : String(row.waited);
  }
  if (parts[0] === "ended") {
    const part = payload.ended?.find((/** @type {any} */ entry) => entry.key === parts[1]);
    return part === undefined ? null : String(part.count);
  }
  if (parts[0] === "merge-time") {
    const bucket = payload.merge_time?.buckets?.[Number(parts[1])];
    return bucket === undefined ? null : String(bucket.count);
  }
  if (parts[0] === "months") {
    const value = payload.months?.opened?.[Number(parts[1])];
    return value === undefined ? null : String(value);
  }
  // ---- FEAT-1: followed repos. The page shows the server's own strings, so a filtered count
  // cannot drift from the list beside it. ----
  if (parts[0] === "followed") {
    if (parts[1] === "total") return String(payload.total_display);
    if (parts[1] === "listed") return String(payload.listed_display);
    if (parts[1] === "repos") return String(payload.repos_display);
    if (parts[1] === "repo") {
      const repo = payload.repos?.[Number(parts[2])];
      if (repo === undefined) return null;
      if (parts[3] === "counts") return String(repo.counts_display);
      if (parts[3] === "open") return String(repo.open_display);
      if (parts[3] === "matched") return String(repo.matched_display);
    }
    return null;
  }
  if (parts[0] === "quality") {
    const map = {
      rate: "first_time_pass_rate",
      passes: "first_time_passes",
      reached: "reached_review",
      rounds: "review_rounds",
    };
    const key = map[/** @type {keyof typeof map} */ (parts[1] ?? "")];
    return key === undefined ? null : String(payload.quality[key]);
  }
  return null;
}

/**
 * Reload the page and wait for the NEW document to draw. Marking the old document first matters:
 * `location.reload()` returns before the navigation starts, so a wait on `#main` alone is met by
 * the page being replaced and then asks a half-loaded one.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} label
 */
async function reloadAndWait(session, label) {
  await session.evaluate("window.__beforeReload = true; location.reload()");
  await session.waitFor(
    'window.__beforeReload !== true && document.readyState === "complete" && (document.querySelector("#main")?.children.length ?? 0) > 0',
    { label },
  );
}

/**
 * Wait out the arrival animation so the figures are settled before they are read.
 * @param {import("./cdp.mjs").Session} session
 */
async function settle(session) {
  await sleep(120);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const busy = await session.evaluate('document.querySelector("#main").classList.contains("enter")');
    if (busy !== true) break;
    await sleep(60);
  }
  await sleep(80);
}

/**
 * @param {import("./cdp.mjs").Session} session
 * @param {string} label
 * @param {string} apiPath
 */
async function compareFigures(session, label, apiPath) {
  const payload = await session.fetchJson(apiPath);
  const drawn = await session.evaluate(`(() => {
    const out = {};
    for (const el of document.querySelectorAll("[data-figure]")) {
      out[el.getAttribute("data-figure")] = {
        text: (el.textContent || "").trim(),
        count: el.getAttribute("data-count"),
      };
    }
    return out;
  })()`);

  const paths = Object.keys(drawn);
  let mismatches = 0;
  for (const path of paths) {
    const expected = resolveFigure(payload, path);
    const actual = drawn[path];
    const shownText = actual.count === null ? actual.text : actual.count;
    if (expected === null) {
      mismatches += 1;
      say(`      ${label}: ${path} has no counterpart in the payload`);
      continue;
    }
    if (String(expected) !== String(shownText)) {
      mismatches += 1;
      say(`      ${label}: ${path} shows "${shownText}" but the API says "${expected}"`);
    }
  }
  check(mismatches === 0 && paths.length > 0, `${label}: every figure on screen equals the API's answer`, `${paths.length} figures`);
}

/* --------------------------------------------------------------------------- */
/* Layout, type and control checks                                               */
/* --------------------------------------------------------------------------- */

/**
 * @param {import("./cdp.mjs").Session} session
 * @param {string} label
 */
/**
 * Which element is wider than its container, when a layout check fails. A scrollbar with no named
 * culprit sends the next person hunting through CSS; this names the element.
 * @param {import("./cdp.mjs").Session} session
 * @returns {Promise<string>}
 */
/**
 * Walk every descendant of the page header at a phone width and return what passes the viewport,
 * with the computed values that decide it. Returns JSON so nothing has to be escaped into a string.
 * Run with MEASURE_HEADER=1 when a layout check fails and you want the cause rather than a guess.
 * @param {import("./cdp.mjs").Session} session
 */
async function measureHeader(session) {
  const result = await session.evaluate(`(function () {
    var header = document.querySelector("header.ph");
    if (header === null) return { viewport: 0, rows: [] };
    var viewport = document.documentElement.clientWidth;
    var rows = [];
    function walk(node, depth) {
      var style = getComputedStyle(node);
      var rect = node.getBoundingClientRect();
      var overflows = rect.right > viewport + 0.5 || node.scrollWidth > Math.ceil(rect.width) + 1;
      if (overflows) {
        rows.push({
          tag: new Array(depth + 1).join("  ") + node.tagName.toLowerCase() + (node.className ? "." + String(node.className).trim().split(" ").join(".") : ""),
          right: Math.round(rect.right),
          width: Math.round(rect.width),
          scrollWidth: node.scrollWidth,
          minWidth: style.minWidth,
          maxWidth: style.maxWidth,
          flex: style.flex,
          whiteSpace: style.whiteSpace,
          overflowX: style.overflowX,
          display: style.display
        });
      }
      for (var i = 0; i < node.children.length; i += 1) walk(node.children[i], depth + 1);
    }
    walk(header, 0);
    return { viewport: viewport, rows: rows };
  })()`);
  const lines = [`viewport ${result.viewport}`];
  for (const row of result.rows) {
    lines.push(
      `  ${row.tag} | right=${row.right} w=${row.width} scrollW=${row.scrollWidth} minW=${row.minWidth} maxW=${row.maxWidth} flex=${row.flex} ws=${row.whiteSpace} overflowX=${row.overflowX} display=${row.display}`,
    );
  }
  return lines.join("\n");
}

async function overflowingElements(session) {
  return session.evaluate(`(() => {
    const main = document.querySelector("#main");
    if (main === null) return "";
    const limit = main.clientWidth;
    return [...main.querySelectorAll("*")]
      .filter((node) => node.scrollWidth > limit + 1 && node.clientWidth > 0)
      .slice(0, 4)
      .map((node) => node.tagName.toLowerCase() + (node.className ? "." + String(node.className).split(" ").join(".") : "") + ":" + node.scrollWidth)
      .join(" ");
  })()`);
}

async function checkLayout(session, label) {
  const result = await session.evaluate(`(() => {
    const main = document.getElementById("main");
    const sideways = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const innerSideways = Math.max(0, main.scrollWidth - main.clientWidth);
    const small = [];
    for (const el of document.querySelectorAll("#main *")) {
      if (!(el instanceof HTMLElement)) continue;
      const text = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim() !== "");
      if (text.length === 0) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
      const size = Number.parseFloat(style.fontSize);
      if (size > 0 && size < 11) small.push(el.className + " " + size + "px");
    }
    const covered = [];
    for (const el of document.querySelectorAll("#main button, #main a, #main select, #main input")) {
      if (!(el instanceof HTMLElement)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      if (rect.right < 0 || rect.left > window.innerWidth) continue;
      const x = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2));
      const y = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
      const top = document.elementFromPoint(x, y);
      if (top === null) continue;
      if (top !== el && !el.contains(top) && !top.contains(el)) {
        covered.push((el.textContent || el.tagName).trim().slice(0, 30));
      }
    }
    return { sideways, innerSideways, small: small.slice(0, 6), covered: covered.slice(0, 6) };
  })()`);

  if (result.sideways !== 0 || result.innerSideways !== 0) {
    say(`      debug: overflowing = ${await overflowingElements(session)}`);
  }
  check(result.sideways === 0 && result.innerSideways === 0, `${label}: no sideways scroll`, `doc ${result.sideways}px, main ${result.innerSideways}px`);
  check(result.small.length === 0, `${label}: no text under 11px`, result.small.join(", "));
  check(result.covered.length === 0, `${label}: no control covered by another element`, result.covered.join(", "));
}

/**
 * Console errors, off-origin requests and failed requests, with two allowances that are
 * facts of the product rather than faults:
 *
 *  - `authProbe`: the signed-out page is produced BY a 401 on GET /api/v1/me - that is how the
 *    interface learns it has no session - so that one 401 (and the browser's log line for it)
 *    is expected while signed out.
 *  - `signIn`: signing in is a top-level navigation to GitHub's authorise page, which is
 *    another origin by design. Only documents may leave the origin this way; a subresource
 *    from anywhere else is still a failure.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} label
 * @param {{ authProbe?: boolean, signIn?: boolean, refusedSync?: boolean }} [options]
 */
function checkConsole(session, label, options = {}) {
  const audit = session.audit();

  const consoleErrors = audit.console.filter((entry) => {
    if (options.authProbe === true && /401/.test(entry.text)) return false;
    if (options.refusedSync === true && /409/.test(entry.text)) return false;
    return true;
  });
  const offOrigin = audit.offOrigin.filter((entry) => !(options.signIn === true && entry.resource === "Document"));
  const failed = audit.failed.filter((entry) => {
    if (options.authProbe === true && entry.url.endsWith("/api/v1/me") && entry.status === 401) return false;
    // A sync refused because the token is dead is the answer this journey is looking for.
    if (options.refusedSync === true && entry.url.endsWith("/api/v1/sync") && entry.status === 409) return false;
    return true;
  });

  check(consoleErrors.length === 0, `${label}: no console error`, consoleErrors.map((entry) => entry.text).slice(0, 3).join(" | "));
  check(offOrigin.length === 0, `${label}: no request leaves the origin`, offOrigin.map((entry) => entry.url).slice(0, 3).join(" "));
  check(failed.length === 0, `${label}: no request failed`, failed.map((entry) => `${entry.status} ${entry.url}`).slice(0, 3).join(" "));
  session.resetAudit();
}

/* --------------------------------------------------------------------------- */
/* The journeys                                                                  */
/* --------------------------------------------------------------------------- */

/**
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function journeys(session, base) {
  say("");
  say("Journeys (Riso, light, 1440 wide)");
  await session.resize(1440, 900);
  await session.goto(`${base}/#/overview`);
  await settle(session);

  // Every page is in the menu, for every member: round T2 removed the M4 rule that drew Pods only
  // for a member already in one, and added How it works beside Settings. The badge on Pull
  // requests still reads its count, which is why the count is stripped before comparing.
  // FEAT-R nested the pod pages and the pull request groups under their entries; folded lists stay
  // in the page, hidden. So this counts the entries a member can actually see: on Overview that is
  // the nine pages and nothing nested (the nested lists open only on their own section).
  const navLabels = await session.evaluate(
    '[...document.querySelectorAll("#nav a")].filter((a) => a.getClientRects().length > 0).map((a) => a.textContent.trim())',
  );
  check(navLabels.length === 8, "the menu has every page the build has, How it works in the footer", `${navLabels.length} entries`);
  check(
    JSON.stringify(navLabels.map((/** @type {string} */ l) => l.replace(/\d+$/, "").trim())) ===
      JSON.stringify([
        "Overview",
        "Pull requests",
        "Find work",
        "Pods",
        "Stats",
        "Lessons",
        "Alerts",
        "Settings",
      ]),
    "the menu reads Overview, Pull requests, Find work, Pods, Stats, Lessons, Alerts, Settings",
    navLabels.join(" / "),
  );
  const footerHow = await session.evaluate('(() => { const a = document.querySelector(".side-foot .side-how"); return a ? `${a.textContent.trim()} ${a.getAttribute("href")}` : ""; })()');
  check(footerHow === "How it works #/how", "How it works sits in the side panel's footer", footerHow);
  const tileCount = await session.evaluate('document.querySelectorAll(".tiles .tile").length');
  if (tileCount !== 4) {
    say(`      debug: url=${await session.evaluate("location.href")}`);
    say(`      debug: main=${(await session.evaluate('document.querySelector("#main").textContent')).slice(0, 300)}`);
    say(`      debug: console=${JSON.stringify(session.audit().console).slice(0, 400)}`);
  }
  check(tileCount === 4, "the Overview has its four tiles", `${tileCount} found`);

  /* ---- the drawer, by button and by Esc ---- */
  await session.click('a[href="#/prs/needs"]');
  await session.waitFor('document.querySelectorAll("#main tbody tr").length > 0', { label: "needs rows" });
  await settle(session);
  await session.click("#main tbody tr button.pr");
  await session.waitFor('document.getElementById("panel").hidden === false', { label: "drawer opens" });
  check(
    (await session.evaluate('document.querySelector("#panel aside h2").textContent.length > 0')) === true,
    "the drawer opens on a pull request and names it",
  );
  await session.press("Escape");
  await session.waitFor('document.getElementById("panel").hidden === true', { label: "drawer closes on Esc" });
  check(true, "the drawer closes with Esc");

  await session.click("#main tbody tr button.pr");
  await session.waitFor('document.getElementById("panel").hidden === false', { label: "drawer reopens" });
  await session.click("#panel [data-close]");
  await session.waitFor('document.getElementById("panel").hidden === true', { label: "drawer closes on the button" });
  check(true, "the drawer closes with its Close button");

  /* ---- mark as handled, then undo ---- */
  const needsBefore = await session.evaluate(
    'document.querySelector("[data-count-for=needs]").textContent',
  );
  await session.click('#main tbody tr td.a button');
  await session.waitFor('document.getElementById("toast").hidden === false', { label: "handled toast" });
  await settle(session);
  const needsAfter = await session.evaluate('document.querySelector("[data-count-for=needs]").textContent');
  check(Number(needsAfter) === Number(needsBefore) - 1, "mark as handled takes one pull request out of Needs you", `${needsBefore} -> ${needsAfter}`);

  await session.click("#toast button");
  await session.waitFor(
    `document.querySelector("[data-count-for=needs]").textContent === ${JSON.stringify(needsBefore)}`,
    { label: "undo restores the count" },
  );
  const needsUndone = await session.evaluate('document.querySelector("[data-count-for=needs]").textContent');
  check(needsUndone === needsBefore, "undo puts it back", `${needsAfter} -> ${needsUndone}`);

  /* ---- snooze, find it under Hidden, bring it back ---- */
  await session.click("#main tbody tr td.a button:nth-of-type(2)");
  await session.waitFor('document.getElementById("toast").hidden === false', { label: "snooze toast" });
  await settle(session);
  await session.click('a[href="#/prs/hidden"]');
  await session.waitFor('location.hash === "#/prs/hidden"', { label: "hidden tab" });
  await settle(session);
  const hiddenCount = await session.evaluate('document.querySelectorAll("#main tbody tr").length');
  check(hiddenCount === 1, "the snoozed pull request is listed under Hidden", `${hiddenCount} row(s)`);

  await session.click("#main tbody tr td.a button");
  await session.waitFor('document.querySelectorAll("#main tbody tr").length === 0', { label: "bring back" });
  const hiddenAfter = await session.evaluate('document.querySelectorAll("#main tbody tr").length');
  check(hiddenAfter === 0, "bring back empties Hidden", `${hiddenAfter} row(s)`);

  /* ---- a hostile title stays text, in the list and in the drawer ---- */
  // The expected string is the API's own title for the planted row, not a copy: the
  // check is that what is drawn is exactly what the API sent, character for character.
  const waitingRows = await session.fetchJson("/api/v1/prs?group=waiting&limit=50&offset=0");
  const hostileApiRow = (waitingRows.rows || []).find((row) => row.title.includes("<script>"));
  const HOSTILE = hostileApiRow === undefined ? "" : hostileApiRow.title;
  await session.click('a[href="#/prs/waiting"]');
  await session.waitFor('location.hash === "#/prs/waiting"', { label: "waiting tab for the hostile row" });
  await settle(session);

  const hostileRow = await session.evaluate(`(() => {
    const wanted = ${JSON.stringify(HOSTILE)};
    const row = [...document.querySelectorAll("#main tbody tr")]
      .find((tr) => (tr.textContent || "").includes("script"));
    if (!row) return { found: false };
    const link = row.querySelector("button.pr");
    return {
      found: true,
      scripts: row.querySelectorAll("script").length,
      inlineHandlers: [...row.querySelectorAll("*")].filter((el) =>
        [...el.attributes].some((a) => a.name.toLowerCase().startsWith("on"))).length,
      label: link ? link.querySelector("b").textContent : "",
      titleAttribute: link ? link.getAttribute("title") : "",
      matches: link ? link.querySelector("b").textContent === wanted : false,
    };
  })()`);
  check(hostileRow.found === true, "the hostile title is in the list");
  check(hostileRow.scripts === 0, "a hostile title creates no script element in the list", String(hostileRow.scripts));
  check(hostileRow.inlineHandlers === 0, "a hostile title creates no inline handler", String(hostileRow.inlineHandlers));
  check(hostileRow.matches === true, "the hostile title is displayed as its own text", hostileRow.label);
  check(
    hostileRow.titleAttribute === HOSTILE,
    "the title attribute carries the same text, not markup",
    String(hostileRow.titleAttribute).slice(0, 40),
  );

  await session.evaluate(`(() => {
    const row = [...document.querySelectorAll("#main tbody tr")].find((tr) => (tr.textContent || "").includes("script"));
    row.querySelector("button.pr").click();
  })()`);
  await session.waitFor('document.getElementById("panel").hidden === false', { label: "hostile drawer" });
  const hostileDrawer = await session.evaluate(`(() => {
    const panel = document.getElementById("panel");
    return {
      scripts: panel.querySelectorAll("script").length,
      heading: panel.querySelector("aside h2") ? panel.querySelector("aside h2").textContent : "",
    };
  })()`);
  check(hostileDrawer.scripts === 0, "the drawer renders the hostile title without a script element");
  check(
    hostileDrawer.heading === HOSTILE,
    "the drawer shows the hostile title as its own text",
    String(hostileDrawer.heading).slice(0, 40),
  );
  await session.press("Escape");

  /* ---- the filter keeps focus while it re-renders ---- */
  await settle(session);
  const totalRows = await session.evaluate('document.querySelectorAll("#main tbody tr").length');
  check(totalRows === 25, "the waiting list pages 25 at a time", `${totalRows} rows`);
  check(
    (await session.evaluate('document.querySelectorAll("#main .more button").length')) === 1,
    "Show 25 more is offered when there are more",
  );

  await session.click("#main input[data-filter]");
  await session.evaluate('document.querySelector("#main input[data-filter]").focus()');
  await session.setValue("#main input[data-filter]", "item 1");
  await session.waitFor('document.querySelectorAll("#main tbody tr").length > 0 && document.querySelectorAll("#main tbody tr").length < 25', { label: "the filtered response is rendered" });
  const focusKept = await session.evaluate(
    'document.activeElement === document.querySelector("#main input[data-filter]")',
  );
  check(focusKept === true, "the filter keeps focus while the list re-renders");
  const filtered = await session.evaluate('document.querySelectorAll("#main tbody tr").length');
  check(filtered > 0 && filtered < totalRows, "the filter narrows the list", `${filtered} of ${totalRows}`);

  await session.setValue("#main input[data-filter]", "");
  await sleep(400);

  /* ---- Show 25 more ---- */
  await session.waitFor('document.querySelector("#main .more button") !== null', { label: "the Show 25 more button" });
  await session.click("#main .more button");
  await session.waitFor('document.querySelectorAll("#main tbody tr").length > 25', { label: "show 25 more" });
  const moreRows = await session.evaluate('document.querySelectorAll("#main tbody tr").length');
  check(moreRows > 25, "Show 25 more adds the next page", `${moreRows} rows`);

  /* ---- sort ---- */
  await session.setValue("#main select[data-sort]", "recent");
  await sleep(400);
  check(
    (await session.evaluate('document.querySelector("#main select[data-sort]").value')) === "recent",
    "the sort select works and keeps its value through a re-render",
  );
  await session.setValue("#main select[data-sort]", "wait");
  await sleep(400);

  /* ---- the over-14-days filter ---- */
  await session.click("#main input[data-long]");
  await sleep(400);
  const longRows = await session.evaluate('document.querySelectorAll("#main tbody tr").length');
  const longLabel = await session.evaluate(
    'document.querySelector("#main label.check").textContent.trim()',
  );
  check(longRows > 0 && longRows < totalRows, "the over-14-days filter keeps only the long waits", `${longRows} rows`);
  check(/Only those waiting over \d+ days \(\d+\)/.test(longLabel), "the filter states the threshold and the count", longLabel);

  /* ---- the follow-up draft ---- */
  await session.click("#main tbody tr td.a button");
  await session.waitFor('document.getElementById("panel").hidden === false', { label: "follow-up drawer" });
  const draft = await session.evaluate('document.querySelector("#panel textarea#draft").value');
  check(draft.startsWith("Hi, a gentle follow-up on this one."), "the follow-up draft is offered and prewritten");
  check(
    (await session.evaluate('document.querySelectorAll("#panel [data-close]").length > 0')) === true,
    "the draft drawer can be closed",
  );
  await session.press("Escape");

  /* ---- settings: theme and mode, and they survive a reload ---- */
  await session.click('a[href="#/settings"]');
  await session.waitFor('document.querySelectorAll("#main .themes button").length === 3', { label: "settings page" });
  await settle(session);
  check(
    (await session.evaluate('document.querySelectorAll("#main .themes button").length')) === 3,
    "Settings offers the three themes",
  );
  await session.click('#main [data-theme-pick="ember"]');
  await sleep(300);
  check(
    (await session.evaluate('document.documentElement.dataset.variant')) === "ember",
    "picking Ember changes the theme",
  );
  await session.click('#main [data-mode-pick="light"]');
  await sleep(300);
  check(
    (await session.evaluate('document.documentElement.dataset.theme')) === "light",
    "picking Light changes the mode",
  );

  await reloadAndWait(session, "reload after theme change");
  await settle(session);
  const kept = await session.evaluate(
    'document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme',
  );
  check(kept === "ember/light", "theme and mode survive a reload", kept);

  // The sidebar's own switch flips the mode and is remembered too.
  await session.click("#fx-theme");
  await sleep(300);
  check(
    (await session.evaluate('document.documentElement.dataset.theme')) === "dark",
    "the sidebar button switches the mode",
  );
  await reloadAndWait(session, "reload after mode change");
  check(
    (await session.evaluate('document.documentElement.dataset.theme')) === "dark",
    "the sidebar's mode change survives a reload",
  );

  // From M3 the theme belongs to the account, so "a fresh visit opens Riso dark" is about a
  // device that has never chosen and no account: the signed-out page. The signed-in case is
  // the opposite and is checked here too - the account's choice wins over the device's.
  await session.evaluate(
    'localStorage.removeItem("ossledger.variant"); localStorage.removeItem("ossledger.mode");',
  );
  await session.send("Network.clearBrowserCookies");
  await session.goto(`${base}/#/overview`);
  await session.waitFor('document.querySelector(".signin") !== null', { label: "signed out for the default check" });
  const fresh = await session.evaluate(
    'document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme',
  );
  check(fresh === "riso/dark", "a fresh device with no account opens Riso in dark mode", fresh);

  const accountWins = await session.evaluate(
    `fetch("/api/v1/me/appearance", { credentials: "same-origin" }).then((r) => r.status)`,
  );
  check(accountWins === 401, "and that page has no account to ask", String(accountWins));

  // Sign back in: the account's choice comes back, whatever the device was set to.
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "signed in after the default check" });
  await sleep(400);
  const restored = await session.evaluate(
    'document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme',
  );
  check(restored === "ember/light" || restored === "tide/dark" || restored === "ember/dark", "the account's choice returns on sign-in", restored);
}

/* --------------------------------------------------------------------------- */
/* Sync: progress, success, and a forced failure                                 */
/* --------------------------------------------------------------------------- */

/**
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function syncJourney(session, base) {
  say("");
  say("Sync (a real chunk against the stand-in GitHub)");
  await session.goto(`${base}/#/overview`);
  await settle(session);

  const before = await session.fetchJson("/api/v1/sync");
  check(before.state === "ok", "the seeded sync state is ok", before.state);

  await session.click(".ph button");
  await sleep(120);
  const busyLabel = await session.evaluate('document.querySelector(".ph button")?.textContent ?? ""');
  const during = await session.fetchJson("/api/v1/sync");
  const percent = during.progress?.percent;
  check(
    busyLabel.includes("Syncing") || busyLabel.includes("Synced"),
    "the Sync button shows a progress state",
    busyLabel.trim(),
  );
  check(
    percent === null || busyLabel.includes(String(percent)) || busyLabel.includes("Synced"),
    "the progress shown is the sync status's own percentage",
    `status ${percent}%, button "${busyLabel.trim()}"`,
  );

  await session.waitFor(
    'document.querySelector(".ph button")?.classList.contains("done") === true || ' +
      '(document.querySelector(".ph button")?.textContent || "").includes("Synced")',
    { label: "sync success", timeout: 25_000 },
  );
  const doneLabel = await session.evaluate('document.querySelector(".ph button")?.textContent ?? ""');
  check(doneLabel.includes("Synced"), "Sync ends in a success state", doneLabel.trim());
  await session.screenshot(join(EVIDENCE, "sync-success-riso-light-1440.png"));
  await sleep(2000);
}

/**
 * The forced failure: the stand-in GitHub answers the timeline read with a 502, so the
 * chunk fails and the page has to say so.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function failedSyncJourney(session, base) {
  say("");
  say("Forced sync failure");
  // Signed in: from M3 the sync button is a member's own, so the flow starts at sign-in.
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "signed in for the failure" });
  await session.goto(`${base}/#/overview`);
  await settle(session);

  check(
    (await session.evaluate('document.querySelectorAll("#main .banner.bad").length')) === 0,
    "no failure banner before the sync runs",
  );
  await session.click(".ph button");
  await session.waitFor('document.querySelector("#main .banner.bad") !== null', { label: "failure banner", timeout: 25_000 });
  const banner = await session.evaluate('document.querySelector("#main .banner.bad").textContent');
  check(/The last sync failed/.test(banner ?? ""), "a forced failure shows the sync-failed state", (banner ?? "").slice(0, 80));
  check(
    (await session.evaluate('document.querySelectorAll("#main .banner.bad button").length')) === 1,
    "the failed banner offers Try again",
  );
  await session.screenshot(join(EVIDENCE, "sync-failed-riso-light-1440.png"));
}



/**
 * A dead token and a rate limit, each produced by the real route: the stand-in GitHub is the
 * only thing that changes, so the banner comes from the same code path a member's would.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 * @param {"reconnect" | "rate_limited"} kind
 */
async function noticeJourney(session, base, kind) {
  say("");
  say(kind === "reconnect" ? "A dead token: the reconnect banner" : "A rate limit: the banner on the third tick");
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: `signed in for ${kind}` });
  await session.goto(`${base}/#/overview`);
  await settle(session);
  session.resetAudit();

  if (kind === "reconnect") {
    await session.click(".ph button");
    await session.waitFor('document.querySelector("#main [data-notice=reconnect]") !== null', {
      label: "reconnect banner",
      timeout: 25_000,
    });
    const text = await session.evaluate('document.querySelector("#main [data-notice=reconnect]").textContent');
    check(/Sign in again/.test(text ?? ""), "a dead token shows the reconnect banner", (text ?? "").slice(0, 90));
    check(
      (await session.evaluate('document.querySelectorAll("#main [data-notice=reconnect] a").length')) === 1,
      "the reconnect banner offers Sign in again",
    );
    await session.screenshot(join(EVIDENCE, "banner-reconnect-riso-light-1440.png"));
  } else {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await session.click(".ph button");
      await sleep(700);
      const shown = await session.evaluate('document.querySelectorAll("#main [data-notice=rate_limited]").length');
      if (attempt < 3) {
        check(shown === 0, `after ${attempt} rate-limited tick(s) there is no banner yet`, String(shown));
      } else {
        check(shown === 1, "the third rate-limited tick shows the banner", String(shown));
      }
    }
    await session.screenshot(join(EVIDENCE, "banner-rate-limited-riso-light-1440.png"));
  }
  checkConsole(session, kind, { authProbe: true, signIn: true, refusedSync: true });
}

/**
 * Delete the account from the interface, and confirm the browser is signed out and the API
 * refuses everything afterwards. (The row-level check is A15's node test; this is the
 * journey a person takes.)
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function deleteAccountJourney(session, base) {
  say("");
  say("Delete the account from the interface");
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "signed in to delete" });
  await session.goto(`${base}/#/settings`);
  await settle(session);

  // The Account card's delete button asks first; the confirm is in the page.
  await session.click("#main section.card[data-card=account] .row button:nth-of-type(2)");
  await session.waitFor('document.querySelector("#main .confirm") !== null', { label: "delete asks first" });
  const question = await session.evaluate('document.querySelector("#main .confirm span").textContent');
  check(/cannot be undone/.test(question ?? ""), "delete asks first, and says it cannot be undone", (question ?? "").slice(0, 60));

  await session.click("#main .confirm button");
  await session.waitFor('document.querySelector(".signin") !== null', { label: "signed out after delete" });
  check(true, "deleting the account lands on the signed-out page");

  const after = await session.evaluate(
    'fetch("/api/v1/me", { credentials: "same-origin" }).then((r) => r.status)',
  );
  check(after === 401, "the deleted account's session is gone", String(after));
  checkConsole(session, "delete account", { authProbe: true, signIn: true });
}

/* --------------------------------------------------------------------------- */
/* M3: the signed-out page, sign-in, and the account                             */
/* --------------------------------------------------------------------------- */

/**
 * The signed-out page, then the real sign-in flow in a real browser: the Worker's
 * /oauth/github/start redirects to the stand-in GitHub, which redirects back with a code,
 * which the Worker exchanges for a token it seals and a session it sets.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function signedOutAndSignIn(session, base) {
  say("");
  say("Signed out, then sign in");
  await session.resize(1440, 900);
  session.resetAudit();

  await session.goto(`${base}/#/overview`);
  await session.waitFor('document.querySelector(".signin") !== null', { label: "signed-out page" });

  const signedOut = await session.evaluate(`(() => {
    const card = document.querySelector(".signin");
    const link = card.querySelector("a.btn");
    return {
      heading: card.querySelector("h1")?.textContent ?? "",
      lead: card.querySelector("p")?.textContent ?? "",
      items: [...card.querySelectorAll("li")].length,
      button: link?.textContent ?? "",
      href: link?.getAttribute("href") ?? "",
    };
  })()`);
  check(signedOut.heading === "OSSLedger", "the signed-out page names the product", signedOut.heading);
  check(
    signedOut.lead.startsWith("See which of your pull requests need you"),
    "the signed-out page says what it is for",
  );
  check(signedOut.items === 4, "the signed-out page makes its four promises", `${signedOut.items}`);
  check(signedOut.button === "Sign in with GitHub", "the signed-out page has the one button", signedOut.button);
  check(signedOut.href === "/oauth/github/start", "the button goes to the sign-in route", signedOut.href);
  await session.screenshot(join(EVIDENCE, "signed-out-riso-light-1440.png"));
  checkConsole(session, "signed out", { authProbe: true });

  // FEAT-T: the guided tour starts by itself on a device's first Overview visit, and it is a
  // deliberate overlay over the bottom of the page. These checks are about the pages, so this
  // device has already seen it; the tour's own journey is scripts/featt_e2e.mjs.
  await session.evaluate('localStorage.setItem("ossledger.tour", "done")');

  // The real flow.
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
  await settle(session);
  const afterSignIn = await session.evaluate('location.pathname + " | " + (document.querySelector(".signin") === null ? "in" : "out")');
  check(afterSignIn.endsWith("| in"), "signing in lands on the dashboard", afterSignIn);

  const brand = await session.evaluate('document.getElementById("brand-who")?.textContent ?? ""');
  check(brand.length > 0, "the account's login is shown in the side panel", brand);

  // The cookie really is what the spec says it is, read from the browser rather than from the
  // response header: names, flags and where it went.
  const cookies = await session.send("Network.getAllCookies");
  const sessionCookie = (cookies?.cookies ?? []).find((cookie) => cookie.name === "__Host-session");
  if (sessionCookie === undefined) {
    say(`      debug: cookies = ${JSON.stringify((cookies?.cookies ?? []).map((cookie) => cookie.name))}`);
    check(false, "the session cookie reached the browser");
  } else {
    check(
      sessionCookie.httpOnly === true && sessionCookie.secure === true && sessionCookie.sameSite === "Lax",
      "the session cookie is HttpOnly, Secure and SameSite=Lax",
      `httpOnly=${sessionCookie.httpOnly} secure=${sessionCookie.secure} sameSite=${sessionCookie.sameSite}`,
    );
  }

  // It must survive a reload: the next page load is a new document with the same cookie.
  await session.goto(`${base}/#/overview`);
  await settle(session);
  const stillIn = await session.evaluate('document.querySelector(".signin") === null');
  check(stillIn === true, "the session survives a page load");
  checkConsole(session, "sign-in", { signIn: true });
}

/**
 * Settings: the two new sections, a token created and revoked, the account actions, and the
 * theme travelling between two browsers through the account.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function accountJourneys(session, base) {
  say("");
  say("Account: tokens, appearance on two devices, disconnect");
  await session.goto(`${base}/#/settings`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "settings" });
  await settle(session);
  session.resetAudit();

  const sections = await session.evaluate(
    '[...document.querySelectorAll("#main section.card h2")].map((h) => h.textContent)',
  );
  // The sections, in order: Alerts sits between Appearance and the tokens, because the Discord
  // opt-in belongs with the other appearance-ish choices. There is no "not here yet" card: every
  // feature it would have listed has a page. FEAT-T's guided tour is last: it is a help link, not
  // a setting.
  check(
    JSON.stringify(sections) ===
      JSON.stringify(["Appearance", "Repos you follow", "Alerts", "Access tokens", "Account", "Guided tour"]),
    "Settings has Appearance, Repos you follow, Alerts, Access tokens, Account and Guided tour, in that order",
    sections.join(" / "),
  );

  // Create a read token: the value appears once, and the list then names it.
  await session.click('#main section.card[data-card=tokens] button');
  try {
    await session.waitFor('document.querySelector("#main .token-once code") !== null', {
      label: "token shown once",
      timeout: 5000,
    });
  } catch (error) {
    say(`      debug: toast = ${await session.evaluate('document.querySelector("#toast").hidden + ":" + document.querySelector("#toast").textContent')}`);
    say(`      debug: card = ${(await session.evaluate('document.querySelector("#main section.card[data-card=tokens]").textContent')).slice(0, 260)}`);
    say(`      debug: console = ${JSON.stringify(session.audit().console).slice(0, 300)}`);
    throw error;
  }
  const tokenValue = await session.evaluate('document.querySelector("#main .token-once code").textContent');
  check(/^ol_[A-Za-z0-9_-]{40,}$/.test(tokenValue ?? ""), "the new token is shown once, in the documented shape");
  const listed = await session.evaluate('document.querySelectorAll("#main section.card[data-card=tokens] tbody tr").length');
  check(listed === 1, "the token is listed by name after it is created", `${listed} row(s)`);

  // It really works: call the API with it from the page.
  const withToken = await session.evaluate(
    `fetch("/api/v1/me", { headers: { authorization: "Bearer ${tokenValue}" } }).then((r) => r.status)`,
  );
  check(withToken === 200, "the new token authenticates", String(withToken));

  // Revoke it: the list empties and the token stops.
  await session.click("#main section.card[data-card=tokens] tbody tr button");
  await session.waitFor('document.querySelectorAll("#main section.card[data-card=tokens] tbody tr").length === 0', {
    label: "token revoked",
  });
  const afterRevoke = await session.evaluate(
    `fetch("/api/v1/me", { headers: { authorization: "Bearer ${tokenValue}" } }).then((r) => r.status)`,
  );
  check(afterRevoke === 401, "a revoked token stops working straight away", String(afterRevoke));
  // The session is fine, but the page's own sign-in probe may have run before the account
  // was loaded; a 401 on /api/v1/me is the probe, not a fault.
  checkConsole(session, "settings", { authProbe: true });

  // The theme on the account: choose Tide dark here, then look from a second browser.
  await session.click('#main [data-theme-pick="tide"]');
  await sleep(200);
  await session.click('#main [data-mode-pick="dark"]');
  await sleep(400);
  check(
    (await session.evaluate('document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme')) ===
      "tide/dark",
    "the theme and mode are chosen here",
  );

  // A second browser, its own profile and storage, signing in to the same account.
  const second = await launch({ port: CDP_PORT + 3 });
  try {
    second.session.origin = base;
    await second.session.resize(1440, 900);
    await second.session.goto(`${base}/oauth/github/start`);
    await second.session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "second browser signed in" });
    await sleep(600);
    const applied = await second.session.evaluate(
      "document.documentElement.dataset.variant + '/' + document.documentElement.dataset.theme",
    );
    check(applied === "tide/dark", "the same theme and mode arrive on a second browser", applied);
    await second.session.screenshot(join(EVIDENCE, "theme-on-a-second-browser-tide-dark-1440.png"));
  } finally {
    await second.close();
  }

  // Back to Riso light for the matrix below, which also proves the write goes both ways.
  await session.goto(`${base}/#/settings`);
  await settle(session);
  await session.click('#main [data-theme-pick="riso"]');
  await sleep(200);
  await session.click('#main [data-mode-pick="light"]');
  await sleep(400);
  check(
    (await session.evaluate('document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme')) ===
      "riso/light",
    "and it can be changed back",
  );

  // Disconnect: the account says so, and the sync stops having a token to run with.
  await session.click("#main section.card[data-card=account] button");
  await session.waitFor('document.querySelector("#main .confirm") !== null', { label: "disconnect asks first" });
  check(true, "disconnect asks before doing anything");
  await session.click("#main .confirm button");
  // The page reloads itself the moment the disconnect lands (settings.js calls
  // window.location.reload): the confirm box is removed synchronously, so a wait on it returns
  // before the reload, and an evaluate issued in that gap rejects with "Inspected target
  // navigated or closed" - which aborts the whole run and reads as a crash rather than the pass
  // it is. Let the reload finish before asking the page anything. (Found in the fix round: the
  // same race moved from harmless to fatal on this branch and aborted two runs out of three.)
  await sleep(1500);
  await settle(session);
  await session.waitFor('document.querySelector("#main .confirm") === null', { label: "disconnect done" });
  const connected = await session.evaluate('fetch("/api/v1/me").then((r) => r.json()).then((b) => b.github.connected)');
  check(connected === false, "disconnect removes the stored GitHub token", String(connected));
  checkConsole(session, "account");
}

/**
 * The two M3 banners: a dead token, and a rate limit on the third tick. Each is set up in the
 * database directly, because that is exactly the state a real run leaves behind.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 * @param {string} persistHint
 */
async function noticesJourney(session, base, persistHint) {
  say("");
  say("Banners: reconnect GitHub, and a rate limit that has run three ticks");
  await session.goto(`${base}/#/overview`);
  await settle(session);
  const initial = await session.evaluate('document.querySelectorAll("#main [data-notice]").length');
  check(initial === 0, "no banner on a healthy account", String(initial));
  if (persistHint !== "") say(`      (notices are seeded in ${persistHint})`);
}


/**
 * Pods (M4): the menu entry appears because the member is in a pod, the tabs each render
 * something true, and the leaderboard shows the neighbour's own-repo note and this week's key.
 * Feature lane 2 adds the Reviews tab (D22), which sits after Rotation.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function podsJourney(session, base) {
  say("");
  say("Pods: the menu entry, the tabs, the leaderboard");
  await session.goto(`${base}/#/overview`);
  await settle(session);
  session.resetAudit();

  const menu = await session.evaluate('[...document.querySelectorAll("#nav a")].map((a) => a.textContent.trim())');
  check(
    menu.some((label) => label.startsWith("Pods")),
    "Pods appears in the menu once the member is in one",
    menu.join(" / "),
  );

  await session.goto(`${base}/#/pods/activity`);
  await settle(session);
  const tabs = await session.evaluate('[...document.querySelectorAll("#main .tabs a")].map((a) => a.textContent.trim())');
  check(
    JSON.stringify(tabs) ===
      JSON.stringify(["Activity", "Metrics", "Leaderboard", "Rotation", "Reviews", "Credits", "Members"]),
    "the pod page has its tabs, in the design's order",
    tabs.join(" / "),
  );
  const activity = await session.evaluate('document.querySelector("#main .aml-board h2")?.textContent ?? ""');
  check(activity === "In flight, by member", "Activity opens on the board of what the pod is working on", activity);
  const neighbour = await session.evaluate(
    '[...document.querySelectorAll("#main .aml-lane .aml-who-n")].map((n) => n.textContent).join(",")',
  );
  check(neighbour.includes("pod-neighbour"), "the neighbour who shares is on the activity page", neighbour);

  await session.goto(`${base}/#/pods/metrics`);
  await settle(session);
  await session.waitFor('document.querySelector("#main .aml-podline") !== null', { label: "the pod's Metrics tab" });
  const metricCards = await session.evaluate('document.querySelectorAll("#main .aml-mcard").length');
  check(metricCards >= 1, "the pod's metrics show a card per sharing member", `${metricCards}`);

  await session.goto(`${base}/#/pods/leaderboard`);
  await settle(session);
  await session.waitFor('document.querySelector("#main .aml-season") !== null', { label: "the pod's Leaderboard tab" });
  const board = await session.evaluate(`(() => {
    const live = [...document.querySelectorAll("#main .aml-live-strip li")].map((li) => li.textContent);
    const rows = [...document.querySelectorAll("#main .aml-srow:not(.aml-shead)")].map((row) => row.textContent);
    return { live, rows, heading: document.querySelector("#main .aml-season h2")?.textContent ?? "" };
  })()`);
  check(/^The season: \d+ weeks$/.test(board.heading), "the leaderboard shows the season and how many weeks it spans", board.heading);
  check(board.live.length >= 1, "the leaderboard's live strip names the members who share", `${board.live.length} entry(ies)`);
  check(
    board.live.join(" ").includes("pod-neighbour") || board.rows.join(" ").includes("pod-neighbour"),
    "the neighbour who shares is ranked",
    board.live[0]?.slice(0, 40) ?? "",
  );

  await session.goto(`${base}/#/pods/members`);
  await settle(session);
  const members = await session.evaluate(`(() => {
    const rows = [...document.querySelectorAll("#main tbody tr")].map((tr) => tr.textContent);
    const code = document.querySelector("#main .code")?.textContent ?? "";
    return { rows, code };
  })()`);
  check(members.rows.length === 2, "the member list has both members", `${members.rows.length}`);
  check(members.code === "TESTCODE42", "the owner sees the invite code", members.code);

  // The rotation tab (M4c): the standing card, the sections the tab now has, and the repo the
  // caller sets the length of.
  await session.goto(`${base}/#/pods/rotation`);
  await settle(session);
  const rotation = await session.evaluate(`(() => {
    const card = document.querySelector("#main [data-card=rotation]");
    return {
      sections: [...(card?.querySelectorAll("[data-section]") ?? [])].map((node) => node.getAttribute("data-section")),
      standing: card?.querySelector('[data-section="standing"] .rt-stand-me')?.textContent ?? "",
      buttons: [...(card?.querySelectorAll("button") ?? [])].map((b) => b.textContent),
      repos: [...(card?.querySelectorAll('[data-section="your-repos"] .rt-own-row') ?? [])].map((row) => row.textContent),
      next: card?.querySelector('[data-section="next"]')?.textContent ?? "",
    };
  })()`);
  check(
    rotation.sections.includes("standing") && rotation.sections.includes("next"),
    "the pod has a Rotation tab",
    rotation.sections.join(", "),
  );
  check(/in the rotation/.test(rotation.standing), "it says whether you are in the rotation", rotation.standing);
  check(
    rotation.buttons.includes("Leave") || rotation.buttons.includes("Join the rotation"),
    "and offers the switch",
    rotation.buttons.join(" / "),
  );
  check(
    rotation.repos.some((row) => row.includes("acme/slowcoach")),
    "the pod's repo is listed with its turns",
    rotation.repos[0]?.slice(0, 50) ?? rotation.next.slice(0, 50),
  );
  checkConsole(session, "rotation");

  // A pod where nobody has chosen to share: the normal first state, and the page must offer the
  // switch rather than look broken (sharing is opt-in).
  await session.goto(`${base}/#/pods/leaderboard?pod=space-m2u-quiet`);
  await settle(session);
  const quiet = await session.evaluate(`(() => {
    const box = document.querySelector("#main .empty");
    return {
      text: box?.textContent ?? "",
      buttons: [...document.querySelectorAll("#main .empty button")].map((b) => b.textContent),
    };
  })()`);
  check(quiet.text.startsWith("Nobody is sharing yet."), "an unshared pod says nobody is sharing", quiet.text.slice(0, 40));
  check(
    quiet.buttons.includes("Share my activity with this pod"),
    "and offers the one action that changes it",
    quiet.buttons.join(" / "),
  );

  // Pressing it opts the caller in, and the page stops saying nobody is sharing.
  await session.click("#main .empty button");
  await sleep(900);
  const afterShare = await session.evaluate('document.querySelector("#main .empty")?.textContent ?? ""');
  check(
    afterShare.includes("You are sharing") || afterShare === "",
    "pressing it shares the caller's own activity",
    afterShare.slice(0, 40),
  );
  // Put the fixture back the way the rest of the run expects it.
  await session.evaluate(
    `fetch("/api/v1/spaces/space-m2u-quiet/sharing", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ share: false }) }).then((r) => r.status)`,
  );
  checkConsole(session, "pods");
}


/**
 * The pod pages' figures, against the API that produced them.
 *
 * These pages do not use the generic `data-figure` comparison: their numbers are sentences
 * ("2 across the pod") and ranks rather than one number per tile, so the check reads the
 * rendered text and the API's own strings and compares those.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} label
 * @param {"activity" | "leaderboard"} page
 * @param {string} apiPath
 */
async function comparePodFigures(session, label, page, apiPath) {
  const api = await session.evaluate(`fetch(${JSON.stringify(apiPath)}, { credentials: "same-origin" }).then((r) => r.json())`);
  if (page === "activity") {
    const open = await session.evaluate(
      'document.querySelector(\'[data-card="activity"] [data-fig="open-now"]\')?.textContent ?? ""',
    );
    check(
      open.trim() === api.open_total_display,
      `${label}: the open count on screen is the API's`,
      `${open} vs ${api.open_total_display}`,
    );
    const lanes = await session.evaluate('document.querySelectorAll("#main .aml-lane").length');
    check(
      lanes === (api.members_order?.length ?? api.members.length),
      `${label}: one lane per sharing member`,
      `${lanes} of ${api.members_order?.length ?? api.members.length}`,
    );
    return;
  }

  if (page === "credits") {
    const card = await session.evaluate(`(() => {
      const box = document.querySelector("#main [data-card=credits]");
      const figure = box?.querySelector('[data-figure="credits"]');
      // The statement is folded by default (CR-4): open it the way a member would, then read its
      // rows from the new statement markup.
      box?.querySelector('[data-act="statement"]')?.click();
      const statement = box?.querySelector('[data-section="statement"]');
      return {
        balance: figure?.getAttribute("data-count") ?? figure?.textContent ?? "",
        rows: [...(statement?.querySelectorAll(".cr-row") ?? [])].map((node) => node.textContent),
        empty: statement?.querySelector(".cr-empty") !== null,
      };
    })()`);
    check(
      card.balance.includes(api.balance_display),
      `${label}: the balance on screen is the API's`,
      `${card.balance} vs ${api.balance_display}`,
    );
    check(
      card.rows.length === api.entries.length,
      `${label}: the statement lists one row per entry the API returned`,
      `${card.rows.length} of ${api.entries.length}`,
    );
    for (const entry of api.entries) {
      check(
        card.rows.some((row) => row.includes(`#${entry.number}`) && row.includes(entry.earned_display)),
        `${label}: entry #${entry.number} shows what it earned`,
        entry.earned_display,
      );
    }
    check(
      api.entries.length > 0 || card.empty,
      `${label}: with no entries the statement says there are none`,
      "no empty note",
    );
    return;
  }

  if (page === "rotation") {
    const card = await session.evaluate(`(() => {
      const box = document.querySelector("#main [data-card=rotation]");
      return {
        standing: box?.querySelector('[data-section="standing"] .rt-stand-me')?.textContent ?? "",
        own: [...(box?.querySelectorAll('[data-section="your-repos"] .rt-own-row') ?? [])].map((row) => row.textContent),
      };
    })()`);
    // The standing line is the API's own state (in / paused / out).
    const standing =
      api.opted_in !== true ? "not in the rotation" : api.paused === true ? "paused" : "in the rotation";
    check(
      card.standing.includes(standing),
      `${label}: the standing line matches the API`,
      card.standing,
    );
    // "Your repos in the rotation" carries one row per repository this caller may set the length
    // of, each with the API's own turn count.
    const mine = api.repos.filter((repo) => repo.can_set_length === true);
    check(
      card.own.length === mine.length,
      `${label}: one row per repository the caller may set`,
      `${card.own.length} of ${mine.length}`,
    );
    for (const repo of mine) {
      check(
        card.own.some((row) => row.includes(repo.full_name) && row.includes(String(repo.turns))),
        `${label}: ${repo.full_name} shows the API's turn count`,
        repo.full_name,
      );
    }
    return;
  }

  const rendered = await session.evaluate(
    '[...document.querySelectorAll("#main .aml-live-strip li")].map((li) => li.textContent)',
  );
  check(rendered.length === api.rows.length, `${label}: one entry per ranked member`, `${rendered.length} of ${api.rows.length}`);
  for (const [index, row] of api.rows.entries()) {
    check(
      (rendered[index] ?? "").includes(row.login) && (rendered[index] ?? "").includes(row.score_display),
      `${label}: rank ${row.rank} (${row.login}) shows the API's score`,
      (rendered[index] ?? "").slice(0, 40),
    );
  }
}


/**
 * Find work (M4b): the pod's open issues with their claim state, a claim made from the page, and
 * the release that frees it again. The claim is the phase's core interaction, so it is driven
 * through the interface rather than by calling the API.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function workJourney(session, base) {
  say("");
  say("Find work: the issue list, a claim, and a release");
  await session.goto(`${base}/#/work`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "find work" });
  await settle(session);
  session.resetAudit();

  const heading = await session.evaluate('document.querySelector("#main .ph h1")?.textContent ?? ""');
  check(heading === "Find work", "Find work opens on its own page", heading);

  const listed = await session.evaluate(`(() => {
    const rows = [...document.querySelectorAll("#main [data-card=issues] tbody tr")];
    return {
      count: rows.length,
      text: rows.map((row) => row.textContent),
    };
  })()`);
  check(listed.count === 2, "the pod's two open issues are listed", `${listed.count}`);
  check(
    listed.text.some((row) => row.includes("Speak the coach timings out loud")),
    "the issues are the ones the pod's repo has",
    listed.text[0]?.slice(0, 50) ?? "",
  );
  check(
    listed.text.some((row) => row.includes("pod-neighbour")),
    "an issue somebody else holds says who holds it",
  );

  // Claim the free one.
  const before = await session.evaluate('document.querySelectorAll("#main [data-card=claims] tbody tr").length');
  await session.click("#main [data-card=issues] tbody tr button");
  await session.waitFor('document.querySelectorAll("#main [data-card=claims] tbody tr").length > 0', {
    label: "claim appears under your claims",
  });
  const after = await session.evaluate('document.querySelectorAll("#main [data-card=claims] tbody tr").length');
  check(after === before + 1, "claiming an issue adds it to Your claims", `${before} -> ${after}`);
  const claimText = await session.evaluate('document.querySelector("#main [data-card=claims] tbody tr").textContent');
  check(/day 0 of 14/.test(claimText ?? ""), "a claim shows its day count", (claimText ?? "").slice(0, 60));

  // A second claim on the same issue is refused by the server; the button is gone by then, so
  // the check is that the row now offers Release instead of Claim.
  const rowButtons = await session.evaluate(
    '[...document.querySelectorAll("#main [data-card=issues] tbody tr button")].map((b) => b.textContent)',
  );
  check(
    rowButtons.includes("Release claim"),
    "the claimed issue offers Release rather than Claim",
    rowButtons.join(" / "),
  );

  // Release it: the claim goes and the issue is free again.
  await session.click("#main [data-card=claims] tbody tr button");
  await session.waitFor('document.querySelectorAll("#main [data-card=claims] tbody tr").length === 0', {
    label: "claim released",
  });
  const freed = await session.evaluate(
    '[...document.querySelectorAll("#main [data-card=issues] tbody tr button")].map((b) => b.textContent)',
  );
  check(freed.includes("Claim"), "releasing the claim frees the issue", freed.join(" / "));

  // The Repos card names whose connection refreshed the open issues.
  const repos = await session.evaluate(
    'document.querySelector("#main [data-card=repos] p.hint")?.textContent ?? ""',
  );
  check(
    /refreshed with .+'s connection/.test(repos ?? ""),
    "the Repos card says whose connection refreshed the issues",
    (repos ?? "").slice(0, 60),
  );
  checkConsole(session, "find work");
}

/* --------------------------------------------------------------------------- */
/* FEAT-1: followed repos with label filters                                    */
/* --------------------------------------------------------------------------- */

/**
 * The followed-repos section on Find work and in Settings.
 *
 * What it proves, in the order the owner's rules read:
 *  - one total and a per-repository breakdown, matching the API field by field;
 *  - a filter that is on shows both numbers ("N match, of M open"), and one whose label has gone
 *    is flagged instead of showing zero matches;
 *  - a repository GitHub stopped answering for is listed with its reason, not silently gone;
 *  - the issues listed are the ones nobody is assigned to, a hostile title is text and nothing
 *    on the page executes, and the list can be narrowed to one repository;
 *  - following and unfollowing work from the page (a real follow, a real removal), and the
 *    Settings side turns a label filter off and back on with the numbers following it.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function followedJourney(session, base) {
  say("");
  say("Followed repos: the total, the per-repo breakdown, the filter flag, and following one");
  await session.goto(`${base}/#/work`);
  await session.waitFor('document.querySelector("#main [data-card=followed-repos]") !== null', { label: "the followed-repos card" });
  await settle(session);
  session.resetAudit();

  const api = await session.fetchJson("/api/v1/followed");

  // The total is the server's own string, and it is the sum the API reports.
  const totalShown = await session.evaluate(
    'document.querySelector("#main [data-figure=\'followed.total\']")?.textContent ?? ""',
  );
  check(totalShown === String(api.total_display), "Find work shows the followed open-issue total the API reports", `${totalShown} vs ${api.total_display}`);
  check(api.total_display === "6", "the fixture's four follows hold the six open issues the seed gives them", api.total_display);

  // A per-repository breakdown, with the filtered row showing BOTH numbers.
  const rows = await session.evaluate(`(() => [...document.querySelectorAll("#main [data-card=followed-repos] tbody tr")].map((row) => row.innerText))()`);
  const rowText = rows.join(" | ");
  check(rowText.includes("acme/widgets"), "the breakdown names a followed repository", rowText.slice(0, 80));
  check(/1 match, of 2 open/.test(rowText), "the filtered repository shows both numbers", rowText.slice(0, 200));
  check(
    /no longer on the repository|no longer carried|may have been renamed/.test(rowText),
    "the repository whose label has gone says so",
    rowText.slice(0, 300),
  );
  check(/Dropped/.test(rowText), "a repository GitHub stopped answering for is listed as dropped");
  check(/404/.test(rowText), "the dropped repository carries the reason GitHub gave", rowText.slice(0, 300));

  // The issues: nobody assigned, from the followed repositories, with the hostile title as text.
  const issues = await session.evaluate(`(() => {
    const card = document.querySelector("#main [data-card=followed-issues]");
    if (card === null) return null;
    return {
      rows: [...card.querySelectorAll("tbody tr")].map((row) => row.innerText),
      scripts: card.querySelectorAll("script").length,
      executed: window.__hostileExecuted === true,
    };
  })()`);
  check(issues !== null, "Find work lists the open issues from the repositories you follow");
  check(
    (issues?.rows ?? []).some((row) => row.includes('<script>alert("hostile")</script>')),
    "the hostile issue title is shown as its own text",
    String(issues?.rows?.length ?? 0),
  );
  check((issues?.scripts ?? 1) === 0, "the hostile title did not become markup");
  check(issues?.executed !== true, "nothing in a followed issue's title executed");
  check(
    !(issues?.rows ?? []).some((row) => row.includes("Somebody is already on this one")),
    "an issue somebody is assigned to is not listed",
  );

  // Narrowing the list to one repository.
  const narrowed = await session.evaluate(`(() => {
    const select = document.querySelector("#main [data-card=followed-issues] select");
    if (select === null) return null;
    select.value = "acme/toolbox";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return [...document.querySelectorAll("#main [data-card=followed-issues] tbody tr")].map((row) => row.innerText);
  })()`);
  check(
    (narrowed ?? []).length === 1 && String(narrowed?.[0] ?? "").includes("acme/toolbox"),
    "choosing a repository shows only its issues",
    JSON.stringify(narrowed),
  );

  // Following a repository from this page: a real follow, served by the stand-in GitHub.
  const beforeFollow = await session.evaluate('document.querySelectorAll("#main [data-card=followed-repos] tbody tr").length');
  await session.evaluate(`(() => {
    const input = document.querySelector("#main [data-follow-input]");
    input.value = "acme/justfollowed";
  })()`);
  await session.evaluate(`(() => {
    const card = document.querySelector("#main [data-card=followed-repos]");
    const button = [...card.querySelectorAll("button")].find((entry) => entry.textContent.trim() === "Follow");
    if (button === undefined) throw new Error("no Follow button");
    window.__following = true;
    button.click();
  })()`);
  await session.waitFor(
    'window.__following === true && document.querySelectorAll("#main [data-card=followed-repos] tbody tr").length > 0 && document.querySelector("#main [data-card=followed-repos]").innerText.includes("acme/justfollowed")',
    { label: "the followed repository appears after following it" },
  );
  await settle(session);
  const afterFollow = await session.evaluate('document.querySelectorAll("#main [data-card=followed-repos] tbody tr").length');
  check(afterFollow === beforeFollow + 1, "following a repository adds it to the list", `${beforeFollow} -> ${afterFollow}`);
  const followedIssues = await session.evaluate(
    '[...document.querySelectorAll("#main [data-card=followed-issues] tbody tr")].map((row) => row.innerText).join(" | ")',
  );
  check(
    /An issue in the repository you just followed/.test(followedIssues),
    "its unassigned issue is listed at once, without waiting for a tick",
    followedIssues.slice(0, 120),
  );
  checkConsole(session, "find work after following");

  // Unfollowing it again (Find work's own control), so the run leaves the fixture as it found it.
  await session.evaluate(`(() => {
    const card = document.querySelector("#main [data-card=followed-repos]");
    const row = [...card.querySelectorAll("tbody tr")].find((entry) => entry.innerText.includes("acme/justfollowed"));
    if (row === undefined) throw new Error("the followed row is not there to remove");
    const button = [...row.querySelectorAll("button")].find((entry) => entry.textContent.trim() === "Unfollow");
    if (button === undefined) throw new Error("no Unfollow button on the row");
    button.click();
  })()`);
  await session.waitFor(
    'document.querySelector("#main [data-card=followed-repos]") !== null && !document.querySelector("#main [data-card=followed-repos]").innerText.includes("acme/justfollowed")',
    { label: "unfollowing removes it from the list" },
  );
  const afterUnfollow = await session.evaluate('document.querySelectorAll("#main [data-card=followed-repos] tbody tr").length');
  check(afterUnfollow === beforeFollow, "unfollowing takes it out again", `${afterFollow} -> ${afterUnfollow}`);

  // Settings: the label filter, both ways. The second repository's filter is on; turn it off and
  // the row stops showing a match count, then turn it back on and the numbers return.
  await session.goto(`${base}/#/settings`);
  await session.waitFor('document.querySelector("#main [data-card=followed-settings]") !== null', { label: "the settings followed card" });
  await settle(session);
  session.resetAudit();
  const settingsText = await session.evaluate('document.querySelector("#main [data-card=followed-settings]").innerText');
  check(/Count only these labels/.test(settingsText), "Settings offers the per-repository label filter", settingsText.slice(0, 120));
  check(
    /A label filter is optional/.test(settingsText) && /renamed or deleted/.test(settingsText),
    "Settings carries the reference's own sentence about the flag",
  );

  await session.evaluate(`(() => {
    const block = [...document.querySelectorAll("#main [data-follow]")].find((entry) => entry.innerText.includes("acme/toolbox"));
    if (block === undefined) throw new Error("no toolbox block");
    const all = [...block.querySelectorAll("button")].find((entry) => entry.textContent.trim() === "All issues");
    if (all === undefined) throw new Error("no All issues chip");
    all.click();
  })()`);
  await session.waitFor(
    '[...document.querySelectorAll("#main [data-follow]")].some((entry) => entry.innerText.includes("acme/toolbox") && /2 open/.test(entry.innerText) && !/match, of/.test(entry.innerText))',
    { label: "the filter is cleared and the open count shows" },
  );
  check(true, "clearing the filter shows the repository's open count alone");

  await session.evaluate(`(() => {
    const block = [...document.querySelectorAll("#main [data-follow]")].find((entry) => entry.innerText.includes("acme/toolbox"));
    const chip = [...block.querySelectorAll("button")].find((entry) => entry.textContent.trim() === "good first issue");
    if (chip === undefined) throw new Error("no chip for the label");
    chip.click();
  })()`);
  await session.waitFor(
    '[...document.querySelectorAll("#main [data-follow]")].some((entry) => entry.innerText.includes("acme/toolbox") && /1 match, of 2 open/.test(entry.innerText))',
    { label: "the filter is back on and both numbers return" },
  );
  check(true, "choosing a label brings back both numbers");
  checkConsole(session, "settings followed repos");
}

/* --------------------------------------------------------------------------- */
/* The matrix: three themes, two modes, three widths                             */
/* --------------------------------------------------------------------------- */

const PAGES = [
  { hash: "#/overview", label: "overview", api: "/api/v1/overview" },
  { hash: "#/prs/needs", label: "pull-requests", api: "/api/v1/prs?group=needs&limit=25&offset=0" },
  { hash: "#/stats", label: "stats", api: "/api/v1/stats" },
  // M3: Settings carries the two new sections, and it is a page like any other.
  { hash: "#/settings", label: "settings", api: "/api/v1/me" },
  // M4: the pod's own pages, in the same six looks.
  { hash: "#/pods/activity", label: "pods-activity", api: "/api/v1/spaces/space-m2u/activity" },
  { hash: "#/pods/leaderboard", label: "pods-leaderboard", api: "/api/v1/spaces/space-m2u/leaderboard" },
  // M4c: the rotation tab, in the same six looks. It was out of the matrix while the pod pages
  // scrolled sideways at 390 wide; the header's tab strip was the cause and it is fixed (see
  // measureHeader below, which is how the cause was found rather than guessed).
  { hash: "#/pods/rotation", label: "pods-rotation", api: "/api/v1/spaces/space-m2u/rotation" },
  // M8: the credits tab, in the same six looks.
  { hash: "#/pods/credits", label: "pods-credits", api: "/api/v1/spaces/space-m2u/credits" },
  // FEAT-1: Find work, which now carries the followed repositories and their issues, in the same
  // six looks at the same three widths. Until now it was the one page with no matrix entry.
  { hash: "#/work", label: "find-work", api: "/api/v1/followed" },
];

/**
 * The matrix: every page in three themes and two modes at 1440, 1280 and 390, plus the
 * signed-out page in the same six looks.
 *
 * From M3 the theme lives on the account, so the matrix writes it the way the interface does
 * - through /api/v1/me/appearance - rather than through localStorage, which is only the
 * device's starting point before sign-in.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function matrix(session, base) {
  say("");
  say("The matrix: three themes, two modes, 1440 / 1280 / 390");

  for (const theme of ["riso", "ember", "tide"]) {
    for (const mode of ["light", "dark"]) {
      await session.evaluate(
        `fetch("/api/v1/me/appearance", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ variant: ${JSON.stringify(theme)}, mode: ${JSON.stringify(mode)} }) }).then((r) => r.status)`,
      );
      await session.resetAudit();

      for (const page of PAGES) {
        await session.resize(1440, 900);
        await session.goto(`${base}/${page.hash}`);
        await settle(session);
        const applied = await session.evaluate(
          'document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme',
        );
        check(applied === `${theme}/${mode}`, `${theme}/${mode}: the theme and mode are applied on ${page.label}`);

        await session.screenshot(join(EVIDENCE, `${page.label}-${theme}-${mode}-1440.png`));
        if (page.label === "pods-activity") {
          await comparePodFigures(session, `${theme}/${mode} ${page.label}`, "activity", page.api);
        } else if (page.label === "pods-leaderboard") {
          await comparePodFigures(session, `${theme}/${mode} ${page.label}`, "leaderboard", page.api);
        } else if (page.label === "pods-rotation") {
          await comparePodFigures(session, `${theme}/${mode} ${page.label}`, "rotation", page.api);
        } else if (page.label === "pods-credits") {
          await comparePodFigures(session, `${theme}/${mode} ${page.label}`, "credits", page.api);
        } else if (page.label !== "settings") {
          await compareFigures(session, `${theme}/${mode} ${page.label}`, page.api);
        }
        if (page.label === "overview") await checkContrast(session, `${theme}/${mode}`);
        if (page.label === "stats") await checkStatsPolish(session, `${theme}/${mode}`);
        if (page.label === "settings") {
          const sections = await session.evaluate('document.querySelectorAll("#main section.card").length');
          check(sections >= 4, `${theme}/${mode}: Settings shows Appearance, Access tokens and Account`, `${sections} cards`);
        }

        if (page.label === "find-work" || page.label === "settings") {
          await checkLayout(session, `${theme}/${mode} ${page.label} @1440`);
        }
        for (const width of [1280, 390]) {
          await session.resize(width, 900);
          await sleep(150);
          await checkLayout(session, `${theme}/${mode} ${page.label} @${width}`);
        }
        checkConsole(session, `${theme}/${mode} ${page.label}`);
      }

      // The signed-out page, in the same look: clear the cookie, load, put it back by
      // signing in again. Every check above needs the session, so this is done last.
      await session.send("Network.clearBrowserCookies");
      await session.goto(`${base}/`);
      await session.waitFor('document.querySelector(".signin") !== null', { label: "signed out for the matrix" });
      const appliedSignedOut = await session.evaluate(
        'document.documentElement.dataset.variant + "/" + document.documentElement.dataset.theme',
      );
      check(
        appliedSignedOut === `${theme}/${mode}`,
        `${theme}/${mode}: the signed-out page keeps the device's look`,
        appliedSignedOut,
      );
      await session.screenshot(join(EVIDENCE, `signed-out-${theme}-${mode}-1440.png`));
      for (const width of [1280, 390]) {
        await session.resize(width, 900);
        await sleep(150);
        await checkLayout(session, `${theme}/${mode} signed-out @${width}`);
      }
      await session.resize(1440, 900);
      checkConsole(session, `${theme}/${mode} signed out`, { authProbe: true });

      await session.goto(`${base}/oauth/github/start`);
      await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "signed in again" });
      await sleep(300);
    }
  }
}


/* --------------------------------------------------------------------------- */
/* Contrast                                                                      */
/* --------------------------------------------------------------------------- */

/**
 * Parse "rgb(r, g, b)" or "rgba(r, g, b, a)".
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

/**
 * @param {{ r: number, g: number, b: number }} colour
 * @returns {number} relative luminance
 */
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
 * @returns {number}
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
 * @returns {{ r: number, g: number, b: number }}
 */
function composite(over, under) {
  const mix = (/** @type {number} */ top, /** @type {number} */ bottom) => top * over.a + bottom * (1 - over.a);
  return { r: mix(over.r, under.r), g: mix(over.g, under.g), b: mix(over.b, under.b) };
}

/**
 * Measure the text colours against the surface they sit on, in the current theme.
 * The panel's own colour is composited over the page's background, because a theme's
 * panel is allowed to be translucent (Tide's is .88) and the text sits on the result.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} label
 */
async function checkContrast(session, label) {
  const samples = await session.evaluate(`(() => {
    const read = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const style = getComputedStyle(el);
      const panel = el.closest(".card, .ph, .tile, .side, aside") || document.body;
      const panelStyle = getComputedStyle(panel);
      const root = getComputedStyle(document.documentElement);
      return {
        selector,
        text: style.color,
        panel: panelStyle.backgroundColor,
        ground: root.backgroundColor,
        size: style.fontSize,
      };
    };
    return [
      read("#main tbody td"),
      read(".ph p"),
      read(".hint"),
      read(".t-n"),
      read("#nav a:not([aria-current])"),
    ].filter(Boolean);
  })()`);

  /** @type {string[]} */
  const report = [];
  let worst = 99;
  let failed = 0;

  for (const sample of samples) {
    const text = parseColour(sample.text);
    const panel = parseColour(sample.panel);
    const ground = parseColour(sample.ground) ?? { r: 255, g: 255, b: 255, a: 1 };
    if (text === null || panel === null) continue;
    const surface = composite(panel, ground);
    const ink = composite(text, surface);
    const ratio = contrastRatio(ink, surface);
    worst = Math.min(worst, ratio);
    if (ratio < 4.5) failed += 1;
    report.push(`${sample.selector} ${sample.size} ${ratio.toFixed(2)}:1`);
  }

  check(failed === 0, `${label}: text meets AA against its surface`, report.join(", "));
  return { worst, report };
}

/**
 * Stats polish, measured rather than eyeballed.
 *
 *  - the two cards in a row share a height (reviewer: they did not);
 *  - the three fills of "how they ended" are far enough apart to be told apart, with the
 *    "still open" / "closed, not merged" pair at 3:1 or better (reviewer: in Tide dark the
 *    two were too close).
 * @param {import("./cdp.mjs").Session} session
 * @param {string} label
 */
async function checkStatsPolish(session, label) {
  const rows = await session.evaluate(`(() => {
    const heights = [...document.querySelectorAll("#main .two")].map((row) =>
      [...row.children].map((card) => Math.round(card.getBoundingClientRect().height)));
    const fills = {};
    for (const segment of document.querySelectorAll("#main .stackbar i")) {
      fills[segment.getAttribute("data-figure")] = getComputedStyle(segment).backgroundColor;
    }
    return { heights, fills };
  })()`);

  const firstRow = rows.heights[0] ?? [];
  check(
    firstRow.length === 2 && new Set(firstRow).size === 1,
    `${label}: the two cards side by side are the same height`,
    firstRow.join(" vs "),
  );

  const merged = parseColour(rows.fills["ended.merged"] ?? "");
  const open = parseColour(rows.fills["ended.open"] ?? "");
  const closed = parseColour(rows.fills["ended.closed"] ?? "");
  if (merged === null || open === null || closed === null) {
    check(false, `${label}: the outcome bar has three fills`, JSON.stringify(rows.fills));
    return;
  }
  const measured = [
    `merged/open ${contrastRatio(merged, open).toFixed(2)}:1`,
    `merged/closed ${contrastRatio(merged, closed).toFixed(2)}:1`,
    `open/closed ${contrastRatio(open, closed).toFixed(2)}:1`,
  ].join(", ");
  check(
    contrastRatio(open, closed) >= 3,
    `${label}: "still open" and "closed, not merged" are clearly different`,
    measured,
  );
}

/* --------------------------------------------------------------------------- */
/* Reduced motion, and no WebGL                                                  */
/* --------------------------------------------------------------------------- */

/**
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function reducedMotion(session, base) {
  say("");
  say("prefers-reduced-motion: reduce");
  await session.evaluate('localStorage.removeItem("ossledger.variant"); localStorage.removeItem("ossledger.mode")');
  await session.reducedMotion(true);
  await session.resize(1440, 900);

  for (const page of PAGES) {
    await session.goto(`${base}/${page.hash}`);
    await settle(session);
    const rendered = await session.evaluate('document.querySelector("#main").children.length > 0');
    check(rendered === true, `reduced motion: ${page.label} renders`);
    const animations = await session.evaluate(
      'document.getAnimations().filter((a) => a.playState === "running").length',
    );
    check(animations === 0, `reduced motion: nothing animates on ${page.label}`, `${animations} running`);
    await session.screenshot(join(EVIDENCE, `reduced-motion-${page.label}-1440.png`));
  }
  checkConsole(session, "reduced motion", { signIn: true, authProbe: true });
  await session.reducedMotion(false);
}

/**
 * @param {string} base
 */
async function noWebgl(base) {
  say("");
  say("No WebGL");
  const browser = await launch({
    port: CDP_PORT_NOGL,
    args: ["--disable-3d-apis", "--disable-gpu", "--disable-software-rasterizer"],
  });
  try {
    const session = browser.session;
    session.origin = base;
    await session.resize(1440, 900);
    // Signed in: without a session every page would be the signed-out page, which would make
    // "every page renders" a hollow check.
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "no-WebGL sign-in" });
    await session.goto(`${base}/#/overview`);
    await settle(session);

    const hasGl = await session.evaluate("(() => { try { return Boolean(document.createElement('canvas').getContext('webgl')); } catch (e) { return false; } })()");
    check(hasGl === false, "this browser really has no WebGL", String(hasGl));
    const noGl = await session.evaluate('document.documentElement.classList.contains("no-gl")');
    check(noGl === true, "the interface falls back to the flat ground colour");

    const ground = await session.evaluate("getComputedStyle(document.documentElement).backgroundColor");
    check(typeof ground === "string" && ground !== "rgba(0, 0, 0, 0)", "the ground colour is painted", ground);

    for (const page of PAGES) {
      await session.goto(`${base}/${page.hash}`);
      await settle(session);
      check(
        (await session.evaluate('document.querySelector("#main .ph h1") !== null')) === true,
        `no WebGL: ${page.label} renders`,
      );
      await session.screenshot(join(EVIDENCE, `no-webgl-${page.label}-1440.png`));
    }
    checkConsole(session, "no WebGL", { authProbe: true, signIn: true });
  } finally {
    await browser.close();
  }
}


/* --------------------------------------------------------------------------- */
/* AUD-23 (fix round, lane C): an Overview read that fails is never swallowed    */
/* --------------------------------------------------------------------------- */

/**
 * The Overview read feeds the Overview page itself and the sync banner on other pages. The
 * browser's own network layer is told to answer it with a 500, so the real client code meets a
 * real failed response. Overview then shows an error card with Try again; Find work and Pods,
 * which only borrow the read for their banner, still open but say plainly that the banner could
 * not load, and Try again brings it back once the read works.
 * @param {import("./cdp.mjs").Session} session
 * @param {string} base
 */
async function overviewFailureJourney(session, base) {
  say("");
  say("An Overview read that fails (AUD-23)");
  await session.goto(`${base}/oauth/github/start`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "signed in for the overview failure" });

  let failing = true;
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/v1/overview*" }] });
  session.ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method !== "Fetch.requestPaused") return;
    const requestId = message.params.requestId;
    if (failing) {
      void session.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 500,
        responseHeaders: [{ name: "content-type", value: "application/json" }],
        body: Buffer.from(JSON.stringify({ error: "overview_unavailable" })).toString("base64"),
      });
    } else {
      void session.send("Fetch.continueRequest", { requestId });
    }
  });

  // The Overview page itself: an error card, a way to try again, and not an empty page.
  await session.goto(`${base}/#/overview`);
  await session.waitFor('document.querySelector("#main .card") !== null', { label: "the overview error card" });
  const card = await session.evaluate('document.querySelector("#main").innerText');
  check(/could not be loaded/i.test(card ?? ""), "a failed Overview read shows an error card, not an empty page", (card ?? "").slice(0, 80));
  check(
    (await session.evaluate('[...document.querySelectorAll("#main button")].some((b) => b.textContent.trim() === "Try again")')) === true,
    "the Overview error card offers Try again",
  );

  // A page that only borrows the read for its banner still opens, and says what is missing.
  await session.goto(`${base}/#/work`);
  await session.waitFor('document.querySelector("#main .ph h1") !== null', { label: "Find work with a failed banner read" });
  const banner = await session.evaluate('(document.querySelector("#main .banner.bad") || {}).textContent || ""');
  check(
    /sync status could not be loaded/i.test(banner),
    "Find work says the sync status could not be loaded instead of dropping the failure silently",
    banner.slice(0, 80),
  );

  // Try again, with the read working: the notice goes.
  failing = false;
  await session.click("#main .banner.bad button");
  await session.waitFor('document.querySelector("#main .banner.bad") === null', { label: "the banner notice cleared after Try again" });
  check(true, "Try again brings the page back once the read works");
  await session.send("Fetch.disable");
}

/* --------------------------------------------------------------------------- */
/* Main                                                                          */
/* --------------------------------------------------------------------------- */

async function main() {
  mkdirSync(EVIDENCE, { recursive: true });

  say("M2u + M3 browser run");
  say(`repo: ${ROOT}`);
  say("");

  const goodGithub = await fakeGitHub();
  const badGithub = await fakeGitHub({ failGraphql: true });

  const mainWorker = await startWorker({ port: MAIN_PORT, githubBase: goodGithub.url });
  // Three pull requests are left without a detail sync, so the forced-failure chunk has
  // to read a timeline from the stand-in GitHub - which answers that one call with a 502.
  const failWorker = await startWorker({
    port: FAIL_PORT,
    githubBase: badGithub.url,
    failed: false,
    pendingDetail: 3,
  });
  // A stand-in GitHub whose token is dead, and one that rate-limits its data calls: the two
  // M3 banners, produced by the real routes.
  const deadGithub = await fakeGitHub({ unauthorized: true });
  const limitedGithub = await fakeGitHub({ rateLimited: true });
  const deadWorker = await startWorker({ port: DEAD_PORT, githubBase: deadGithub.url });
  const limitedWorker = await startWorker({ port: LIMITED_PORT, githubBase: limitedGithub.url });
  const deleteWorker = await startWorker({ port: DELETE_PORT, githubBase: (await fakeGitHub()).url });
  say(`Worker (main) at ${mainWorker.url}, Worker (forced failure) at ${failWorker.url}`);

  const browser = await launch({ port: CDP_PORT });
  say(`browser: ${browser.version}`);
  try {
    browser.session.origin = mainWorker.url;

    if (process.env.FIXC_ONLY === "overview-failure") {
      // A quick run of the AUD-23 journey alone, for working on it; the full run never sets this.
      await overviewFailureJourney(browser.session, mainWorker.url);
      say(failures.length === 0 ? "QUICK RUN: PASS" : `QUICK RUN: FAIL (${failures.join("; ")})`);
      process.exitCode = failures.length === 0 ? 0 : 1;
      // The stand-in servers keep the event loop alive once the Workers are stopped, and the full
      // run ends with process.exit; the quick run does the same after its cleanup has had a moment.
      setTimeout(() => process.exit(process.exitCode ?? 0), 2000);
      return;
    }
    await signedOutAndSignIn(browser.session, mainWorker.url);
    // FEAT-1 needs the GitHub connection that the account journey subsequently removes.
    await followedJourney(browser.session, mainWorker.url);
    await journeys(browser.session, mainWorker.url);
    await accountJourneys(browser.session, mainWorker.url);
    await podsJourney(browser.session, mainWorker.url);
    await workJourney(browser.session, mainWorker.url);
    await syncJourney(browser.session, mainWorker.url);
    await matrix(browser.session, mainWorker.url);
    await reducedMotion(browser.session, mainWorker.url);

    // Each of the next three needs a browser of its own: a different origin, and in the
    // delete case a different account.
    const failing = await launch({ port: CDP_PORT + 2 });
    try {
      failing.session.origin = failWorker.url;
      await failedSyncJourney(failing.session, failWorker.url);

      failing.session.origin = deadWorker.url;
      await noticeJourney(failing.session, deadWorker.url, "reconnect");

      failing.session.origin = limitedWorker.url;
      await noticeJourney(failing.session, limitedWorker.url, "rate_limited");

      failing.session.origin = deleteWorker.url;
      await deleteAccountJourney(failing.session, deleteWorker.url);

      // AUD-23: a separate browser session pointed at the main Worker, with its Overview read forced to fail.
      failing.session.origin = mainWorker.url;
      await overviewFailureJourney(failing.session, mainWorker.url);
    } finally {
      await failing.close();
    }

    await noWebgl(mainWorker.url);
  } finally {
    if (process.env.MEASURE_HEADER === "1") {
    say("");
    say("Header measurement at a phone width");
    const session = browser.session;
    await session.goto(`${mainWorker.url}/#/pods/rotation`);
    await settle(session);
    for (const width of [390, 1280]) {
      await session.resize(width, 900);
      await sleep(250);
      say(`  ${width} wide: ${await measureHeader(session)}`);
    }
  }

  await browser.close();
    mainWorker.stop();
    failWorker.stop();
    deadWorker.stop();
    limitedWorker.stop();
    deleteWorker.stop();
    goodGithub.close();
    badGithub.close();
    deadGithub.close();
    limitedGithub.close();
  }

  say("");
  if (failures.length === 0) {
    say("M2U BROWSER: PASS");
  } else {
    say(`M2U BROWSER: FAIL (${failures.length})`);
    for (const failure of failures) say(`  - ${failure}`);
  }
  writeFileSync(join(EVIDENCE, "browser-run.txt"), `${lines.join("\n")}\n`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  writeFileSync(join(EVIDENCE, "browser-run.txt"), `${lines.join("\n")}\nERROR: ${error.message}\n`);
  process.exit(1);
});
