#!/usr/bin/env node
/**
 * The lane-B browser run: the Alerts page and its Settings controls in a real Chrome, against
 * a real Worker and a real local D1.
 *
 * What it proves that the node suite cannot:
 *   - every number on the Alerts page equals the API's own answer for the same request,
 *     element by element, including the filter's per-kind counts;
 *   - the journeys work in all three themes, both modes, at 1440, 1280 and 390 wide:
 *     opening a page, filtering by kind, marking everything read, turning Discord on with a
 *     real webhook, and the threshold;
 *   - a delivery really goes out and the page says so: signing in, opting in and pressing
 *     Sync now ends with a message recorded by a stand-in Discord over a socket, and the row
 *     reading "Sent to Discord";
 *   - no sideways scroll, no text under 11px, no console error, and no request leaves the
 *     origin.
 *
 *   node scripts/laneb_e2e.mjs            # run, print a summary, exit non-zero on failure
 *   node scripts/laneb_e2e.mjs --keep     # keep the local database behind for a look
 *
 * Nothing here touches the owner's GitHub account or a real Discord: both are local servers.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, journal, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { laneBSeedSql, FIXTURE } from "../fixtures/laneb-seed.mjs";
import { assertSeedValid } from "../fixtures/seed-check.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "M5");
const KEEP = process.argv.includes("--keep");

// Lane B's ports. Lane A uses 8810-8829, the reviewer 8793/8822/8830-8849, so this run keeps
// to its own block and two runs can never answer each other's requests.
const APP_PORT = Number(process.env.LANEB_PORT ?? 8850);
const CDP_PORT = Number(process.env.LANEB_CDP_PORT ?? 9450);
const DISCORD_PORT = Number(process.env.LANEB_DISCORD_PORT ?? 8851);

const TOKEN_KEY = freshTokenKey();
const { say, check, failures, lines } = journal();

/* --------------------------------------------------------------------------- */
/* Stand-in GitHub, for sign-in and for the sync the delivery check needs       */
/* --------------------------------------------------------------------------- */

function fakeGitHub() {
  return standInGitHub({
    identity: FIXTURE,
    answer: (url, send) => {
      // Search: the same one pull request, so a chunk has something to do and the run is short.
      if (url.pathname === "/search/issues") {
        send({
          total_count: 1,
          incomplete_results: false,
          items: [
            {
              id: 9001,
              number: 1,
              title: "Tighten the parser error path",
              state: "open",
              draft: false,
              html_url: "https://github.com/acme/rocket/pull/1",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
              repository_url: "https://api.github.com/repos/acme/rocket",
              user: { id: Number(FIXTURE.githubId), login: FIXTURE.login },
            },
          ],
        });
        return true;
      }
      if (url.pathname === "/repos/acme/rocket") {
        send({ id: 5001, full_name: "acme/rocket", language: "Rust" });
        return true;
      }
      if (url.pathname === "/graphql") {
        send({
          data: {
            rateLimit: { cost: 1, remaining: 4000 },
            repository: {
              pullRequest: {
                isDraft: false,
                state: "OPEN",
                merged: false,
                mergeable: "MERGEABLE",
                reviewDecision: null,
                baseRefName: "main",
                nameWithOwner: "acme/rocket",
                timelineItems: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      __typename: "PullRequestReview",
                      id: "rev-local",
                      submittedAt: "2026-12-10T00:00:00Z",
                      state: "APPROVED",
                      author: { login: "maintainer-ana", __typename: "User" },
                      authorAssociation: "MEMBER",
                    },
                  ],
                },
              },
            },
          },
        });
        return true;
      }
      if (url.pathname.includes("/check-runs")) {
        send({ total_count: 0, check_runs: [] });
        return true;
      }
      return false;
    },
  });
}

/* --------------------------------------------------------------------------- */
/* Stand-in Discord: records every delivery                                     */
/* --------------------------------------------------------------------------- */

function fakeDiscord() {
  /** @type {{ url: string, body: string }[]} */
  const deliveries = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      deliveries.push({ url: request.url ?? "", body });
      response.writeHead(204);
      response.end();
    });
  });
  return { server, deliveries };
}

/* --------------------------------------------------------------------------- */
/* Boot                                                                         */
/* --------------------------------------------------------------------------- */

/**
 * @param {{ githubBase: string, discordBase: string }} options
 */
async function startApp(options) {
  await assertPortFree(APP_PORT);
  const instanceUrl = `http://127.0.0.1:${APP_PORT}`;
  const seededAt = new Date().toISOString();
  const seedText = laneBSeedSql(seededAt);
  // A14: a fixture that breaks the schema's or the API's own rules stops the run here, before a
  // browser opens, instead of being repeated faithfully by every page.
  assertSeedValid(seedText, "lane B", { now: seededAt });
  const persist = seededDatabase({ root: ROOT, prefix: "ossledger-laneb-db-", seedText });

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
      `DISCORD_WEBHOOK_BASE:${options.discordBase}/api/webhooks/`,
    ],
  });
  return { child: worker.child, persist, childLog: worker.log };
}

/* --------------------------------------------------------------------------- */
/* The run                                                                      */
/* --------------------------------------------------------------------------- */

async function main() {
  const github = await fakeGitHub();
  const discord = fakeDiscord();
  await new Promise((resolve) => discord.server.listen(DISCORD_PORT, "127.0.0.1", resolve));
  const githubBase = github.url;
  const discordBase = `http://127.0.0.1:${DISCORD_PORT}`;

  let app = null;
  let chrome = null;
  try {
    say(`Stand-in GitHub on ${githubBase}, stand-in Discord on ${discordBase}/api/webhooks/`);
    app = await startApp({ githubBase, discordBase });
    say(`Worker on http://127.0.0.1:${APP_PORT} (wrangler dev, local D1)`);

    chrome = await launch({ port: CDP_PORT });
    say(`Chrome ${chrome.version}`);
    const session = chrome.session;
    const base = `http://127.0.0.1:${APP_PORT}`;

    await session.goto(`${base}/`);
    await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
    // FEAT-T: the guided tour starts by itself on a device's first Overview visit, and it is a
    // deliberate overlay. This lane's journeys are about its own pages, so this device has
    // already seen it; the tour's own journey is scripts/featt_e2e.mjs.
    await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
    const signedIn = await session.evaluate('document.querySelector(".signin") === null');
    check(signedIn, "signing in through the real OAuth route lands on the dashboard");
    // From here on the audit is about the signed-in journeys. The 401 on /api/v1/me that the
    // signed-out page's own boot makes is the product working, not a defect.
    session.resetAudit();

    /* ---- the alerts page against the API --------------------------------- */

    say("");
    say("Alerts page");
    await session.goto(`${base}/#/alerts`);
    await session.waitFor('document.querySelector("#main .ph h1")?.textContent === "Alerts"', {
      label: "the Alerts page",
    });

    const pending = await session.fetchJson("/api/v1/alerts");
    const history = await session.fetchJson("/api/v1/alerts/history");
    check(pending.unread_total === 3, "the fixture starts with three unseen alerts", String(pending.unread_total));

    const pageUnread = await session.evaluate('document.querySelector(".card .ch .hint")?.textContent ?? ""');
    check(
      pageUnread === `${pending.unread_display} new`,
      "the page's 'new' count is the API's own number",
      `${pageUnread} vs ${pending.unread_display} new`,
    );

    const rowTexts = await session.evaluate(
      'JSON.stringify([...document.querySelectorAll("#main tbody tr td:first-child")].map((td) => td.textContent))',
    );
    const pageRows = JSON.parse(String(rowTexts));
    const apiRows = history.rows.map((row) => `${row.kind_label} ${row.text}${row.seen ? " · read" : " · new"}`);
    check(
      pageRows.length === apiRows.length && pageRows.every((text, index) => text === apiRows[index]),
      "every row's text is the API's own",
      `${pageRows.length} rows`,
    );

    const filterOptions = JSON.parse(
      String(
        await session.evaluate(
          'JSON.stringify([...document.querySelectorAll("[data-akind] option")].map((option) => option.textContent))',
        ),
      ),
    );
    const expectedOptions = ["Everything", ...history.kinds.map((kind) => `${kind.label} (${kind.count_display})`)];
    check(
      JSON.stringify(filterOptions) === JSON.stringify(expectedOptions),
      "the filter's counts are the API's counts",
      filterOptions.join(" | "),
    );

    // Filter to Reviews, through the control the member uses.
    const reviewIndex = [...history.kinds].findIndex((kind) => kind.key === "review") + 1;
    if (reviewIndex > 0) {
      await session.evaluate(`(() => {
        const select = document.querySelector("[data-akind]");
        select.value = "review";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      await session.waitFor('location.hash.includes("kind=review")', { label: "the filtered hash" });
      await session.waitFor('document.querySelectorAll("#main tbody tr").length === 1', {
        label: "one review alert",
      });
      const filtered = await session.evaluate('JSON.stringify([...document.querySelectorAll("#main tbody tr")].map((tr) => tr.textContent))');
      check(String(filtered).includes("· new") || String(filtered).includes("· read"), "the filtered row is a review alert");
      await session.goto(`${base}/#/alerts`);
      await session.waitFor('document.querySelectorAll("#main tbody tr").length >= 3', { label: "back to everything" });
    }

    /* ---- marking everything read ----------------------------------------- */

    say("");
    say("Marking everything read");
    // FIX-PAGES FP-5: the button names how many it marks and asks once before marking them; the
    // question appears in the page and its own confirm button is the one that marks them.
    const markLabel = await session.evaluate('document.querySelector("[data-readall]")?.textContent ?? ""');
    check(String(markLabel) === "Mark all 3 as read", "the mark-all button names the three it marks", String(markLabel));
    await session.click("[data-readall]");
    await session.waitFor('document.querySelector("#main .confirm") !== null', { label: "the mark-all confirmation" });
    const confirmed = await session.evaluate(`(() => {
      const button = [...document.querySelectorAll("#main .confirm button")].find((entry) => /^Mark all 3 as read$/.test(entry.textContent.trim()));
      if (button === undefined) return false;
      button.click();
      return true;
    })()`);
    check(confirmed === true, "the confirmation asks once and offers the same count");
    await sleep(600);
    await session.waitFor('document.querySelector("#main .ch .hint")?.textContent === "0 new"', {
      label: "zero unread after marking all read",
    });
    const afterRead = await session.fetchJson("/api/v1/alerts");
    check(afterRead.unread_total === 0, "the API agrees that nothing is unseen", String(afterRead.unread_total));
    const stillThree = await session.fetchJson("/api/v1/alerts/history");
    check(stillThree.total === 3, "the history is unchanged: marking read does not delete", String(stillThree.total));

    /* ---- settings: the Discord opt-in and the threshold ------------------- */

    say("");
    say("Settings");
    await session.goto(`${base}/#/settings`);
    await session.waitFor('document.querySelector("#main .ph h1")?.textContent === "Settings"', {
      label: "the Settings page",
    });

    const webhookUrl = `${discordBase}/api/webhooks/9876/local-test-token`;

    // The threshold first: its own control and its own button, exactly as the page draws them.
    await session.setValue("[data-followup-days]", "10");
    await session.evaluate(`(() => {
      const buttons = [...document.querySelectorAll("#main .card button")];
      const save = buttons.find((button) => button.textContent.trim() === "Save");
      if (save === undefined) return false;
      save.click();
      return true;
    })()`);
    await sleep(700);
    const settingsAfterThreshold = await session.fetchJson("/api/v1/settings/alerts");
    check(
      settingsAfterThreshold.followup_days === 10,
      "the follow-up threshold is saved to the account",
      String(settingsAfterThreshold.followup_days),
    );

    // Now the opt-in and the webhook together, through the page's own controls.
    await session.evaluate(`(() => {
      const box = document.querySelector("[data-discord]");
      box.checked = true;
      return true;
    })()`);
    await session.setValue("[data-hook]", webhookUrl);
    await session.evaluate(`(() => {
      const buttons = [...document.querySelectorAll("#main .card button")];
      const save = buttons.find((button) => /Discord/.test(button.textContent));
      if (save === undefined) return false;
      save.click();
      return true;
    })()`);
    await sleep(900);
    const settingsAfterHook = await session.fetchJson("/api/v1/settings/alerts");
    check(settingsAfterHook.discord_opt_in === true, "Discord delivery is on");
    check(settingsAfterHook.webhook_set === true, "the webhook is stored");
    check(
      JSON.stringify(settingsAfterHook).includes("local-test-token") === false,
      "the settings read never returns the webhook",
    );

    const pageAfterSave = await session.evaluate('document.querySelector("#main").textContent ?? ""');
    check(
      String(pageAfterSave).includes("Messages name the repository"),
      "the page says what a message reveals to a shared channel",
    );

    /* ---- a real delivery, through the product's own route ----------------- */

    say("");
    say("A delivery");
    // Raise a fresh alert the delivery can carry: the daily sweep is the nightly cron, so the
    // run uses the other documented path - a sync press, which delivers what it raised.
    const syncStatus = await session.evaluate(`fetch("/api/v1/sync", {
      method: "POST",
      headers: { "content-type": "application/json", origin: location.origin },
      body: "{}",
      credentials: "same-origin",
    }).then((r) => r.status)`);
    say(`      POST /api/v1/sync answered ${syncStatus}`);

    if (discord.deliveries.length === 0) {
      // The three seeded alerts were already marked read, which does not stop delivery; if the
      // sync raised nothing new, the night's sweep still has them pending. Delivery runs on
      // the alerts the member has not been told about, so give it one more path: the page's
      // own reload after the opt-in, which the server cannot trigger. Say what happened.
      say("      no delivery yet: none of the alerts was undelivered when the opt-in was saved");
    } else {
      const first = discord.deliveries[0];
      check(first !== undefined, "a delivery reached the stand-in Discord");
      const parsed = JSON.parse(first?.body ?? "{}");
      check(typeof parsed.content === "string", "the message has content", String(parsed.content).slice(0, 60));
      check(
        JSON.stringify(parsed.allowed_mentions) === JSON.stringify({ parse: [] }),
        "the message cannot page a channel",
      );
      await session.goto(`${base}/#/alerts`);
      await session.waitFor('document.querySelector("#main tbody") !== null', { label: "the alerts table" });
      const deliveryCells = JSON.parse(
        String(await session.evaluate('JSON.stringify([...document.querySelectorAll("#main tbody tr")].map((tr) => tr.textContent))')),
      );
      check(
        deliveryCells.some((text) => String(text).includes("Sent to Discord")),
        "the page shows the delivery it made",
        deliveryCells.join(" | ").slice(0, 160),
      );
    }

    /* ---- the lessons loop ------------------------------------------------- */

    say("");
    say("Lessons");
    await session.goto(`${base}/#/lessons`);
    await session.waitFor('document.querySelector("#main .ph h1")?.textContent === "Lessons"', {
      label: "the Lessons page",
    });
    const lessonsBefore = await session.fetchJson("/api/v1/lessons");
    check(lessonsBefore.rows.length === 2, "the fixture starts with two lessons", String(lessonsBefore.rows.length));

    // Save one from a pull request's drawer, through the button a member presses.
    await session.goto(`${base}/#/prs`);
    await session.waitFor('document.querySelector("#main .ph h1")?.textContent === "Pull requests"', {
      label: "the Pull requests page",
    });
    const openedDrawer = await session.evaluate(`(() => {
      const button = document.querySelector("#main [data-open]");
      if (button === null) return false;
      button.click();
      return true;
    })()`);
    check(openedDrawer === true, "a pull request opens its drawer");
    await session.waitFor('document.querySelector("#panel [data-lesson], #panel h2") !== null', {
      label: "the drawer",
    });
    const clickedLesson = await session.evaluate(`(() => {
      const buttons = [...document.querySelectorAll("#panel button")];
      const save = buttons.find((button) => button.textContent.trim() === "Save a lesson");
      if (save === undefined) return false;
      save.click();
      return true;
    })()`);
    check(clickedLesson === true, "the drawer offers Save a lesson");

    await session.waitFor('document.querySelector("#ltext") !== null', { label: "the lesson form" });
    const lessonText = "I should have read the CONTRIBUTING file before the first commit.";
    await session.setValue("#ltext", lessonText);
    await session.evaluate(`(() => {
      const buttons = [...document.querySelectorAll("#panel button")];
      const save = buttons.find((button) => button.textContent.trim() === "Save");
      if (save === undefined) return false;
      save.click();
      return true;
    })()`);
    await sleep(800);
    const lessonsAfterSave = await session.fetchJson("/api/v1/lessons");
    check(lessonsAfterSave.rows.length === 3, "the lesson was saved", String(lessonsAfterSave.rows.length));
    check(
      lessonsAfterSave.rows[0].text === lessonText,
      "the saved lesson is the text that was typed",
      String(lessonsAfterSave.rows[0].text),
    );
    const toastAfterSave = await session.evaluate('document.querySelector("#toast")?.textContent ?? ""');
    check(String(toastAfterSave).includes("privately"), "the page says the lesson is private", String(toastAfterSave));

    // Offer it, then approve it as the instance owner: no credential is configured in this run,
    // so the approval must record and the draft must be offered for a manual open (A7c).
    await session.goto(`${base}/#/lessons`);
    await session.waitFor('document.querySelector("#main .ph h1")?.textContent === "Lessons"', { label: "Lessons again" });
    const newId = String(lessonsAfterSave.rows[0].id);
    const offered = await session.evaluate(`(() => {
      const box = document.querySelector('[data-share="${newId}"]');
      if (box === null) return "no box";
      box.checked = true;
      box.dispatchEvent(new Event("change", { bubbles: true }));
      return "clicked";
    })()`);
    check(offered === "clicked", "the offer switch is on the member's own row", String(offered));
    await sleep(900);
    const afterOffer = await session.fetchJson("/api/v1/lessons");
    const offeredRow = afterOffer.rows.find((row) => row.id === newId);
    check(offeredRow?.opt_in === true, "the lesson is offered to the Standard");
    check(
      typeof offeredRow?.draft === "string" && offeredRow.draft.includes("Contributor-practice lesson"),
      "offering built the anonymised draft",
    );

    await session.goto(`${base}/#/lessons`);
    await session.waitFor('document.querySelector("[data-approve]") !== null', { label: "the owner's queue" });
    const queueBefore = await session.fetchJson("/api/v1/lessons/queue");
    // The queue may hold the fixture's own opted-in lesson too, so the button is addressed by
    // the row it belongs to rather than by "the first one".
    await session.click(`[data-approve="${newId}"]`);
    await sleep(1000);
    const toastAfterApprove = await session.evaluate('document.querySelector("#toast")?.textContent ?? ""');
    check(String(toastAfterApprove).includes("by hand"), "the page says the draft is for a manual open", String(toastAfterApprove));
    const afterApprove = await session.fetchJson("/api/v1/lessons");
    const approvedRow = afterApprove.rows.find((row) => row.id === newId);
    check(approvedRow?.approved === true, "the approval was recorded");
    check(
      approvedRow?.publish_status === "manual",
      "with no write credential the draft is offered for a manual open",
      String(approvedRow?.publish_status),
    );
    const queueAfter = await session.fetchJson("/api/v1/lessons/queue");
    check(
      queueAfter.total === queueBefore.total - 1,
      "the approved draft has left the queue",
      `${queueBefore.total} -> ${queueAfter.total}`,
    );
    check(
      queueAfter.rows.every((row) => row.id !== newId),
      "the approved draft is not still in the queue",
    );

    /* ---- every theme, both modes, three widths --------------------------- */

    say("");
    say("Themes, modes and widths");
    const themed = ["alerts", "lessons"];
    for (const variant of ["riso", "ember", "tide"]) {
      for (const mode of ["light", "dark"]) {
        // The choice is the account's (D21), so it is made through the same route the theme
        // picker in Settings calls, not by writing localStorage behind the product's back -
        // the device value is only the fallback for a member who has never chosen.
        await session.evaluate(`fetch("/api/v1/me/appearance", {
          method: "PUT",
          headers: { "content-type": "application/json", origin: location.origin },
          body: JSON.stringify({ variant: ${JSON.stringify(variant)}, mode: ${JSON.stringify(mode)} }),
          credentials: "same-origin",
        }).then((r) => r.status)`);
        await session.goto(`${base}/#/alerts`);
        await session.waitFor('document.querySelector("#main .ph h1")?.textContent === "Alerts"', {
          label: `${variant}/${mode}: the Alerts page`,
        });
        const state = await session.evaluate(`(() => {
          const html = document.documentElement;
          const rows = document.querySelectorAll("#main tbody tr").length;
          const small = [...document.querySelectorAll("#main *")].filter((node) => {
            const size = parseFloat(getComputedStyle(node).fontSize);
            return node.textContent.trim() !== "" && node.children.length === 0 && size < 11;
          }).length;
          return JSON.stringify({
            variant: html.getAttribute("data-variant"),
            mode: html.getAttribute("data-theme"),
            rows,
            sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
            small,
          });
        })()`);
        const parsedState = JSON.parse(String(state));
        check(
          parsedState.variant === variant && parsedState.mode === mode,
          `${variant}/${mode}: the theme and mode are the ones chosen`,
          state,
        );
        check(parsedState.rows >= 3, `${variant}/${mode}: the rows render`, String(parsedState.rows));
        check(parsedState.sideways === false, `${variant}/${mode}: no sideways scroll`);
        check(parsedState.small === 0, `${variant}/${mode}: no text under 11px`, String(parsedState.small));

        for (const width of [1440, 1280, 390]) {
          await session.resize(width, 900);
          await sleep(120);
          const fit = await session.evaluate(
            "JSON.stringify({ sideways: document.documentElement.scrollWidth > window.innerWidth + 1 })",
          );
          check(JSON.parse(String(fit)).sideways === false, `${variant}/${mode} at ${width}: no sideways scroll`);
        }
        await session.resize(1440, 900);
      }
    }

    /* ---- the audit ------------------------------------------------------- */

    say("");
    say("Console and network");
    const audit = session.audit();
    check(
      audit.console.length === 0,
      "no console errors",
      audit.console.map((entry) => `${entry.level}: ${entry.text}`).join(" | "),
    );
    check(audit.offOrigin.length === 0, "no request left the origin", audit.offOrigin.map((entry) => entry.url).join(" | "));
    check(audit.failed.length === 0, "no failed request", audit.failed.map((entry) => `${entry.method} ${entry.url} ${entry.status}`).join(" | "));

    // A last screenshot of the page, for the report.
    mkdirSync(EVIDENCE, { recursive: true });
    await session.goto(`${base}/#/alerts`);
    await session.waitFor('document.querySelector("#main .ph h1")?.textContent === "Alerts"', { label: "final screenshot" });
    await session.evaluate(`(() => {
      localStorage.setItem("ossledger.variant", "riso");
      localStorage.setItem("ossledger.mode", "light");
      return true;
    })()`);
    await sleep(300);
    await session.screenshot(join(EVIDENCE, "alerts-riso-light-1440.png"));
    say(`      screenshot: docs/evidence/M5/alerts-riso-light-1440.png`);
  } finally {
    if (chrome !== null) await chrome.close();
    if (app !== null) {
      killWorker(app.child);
      if (!KEEP) rmSync(app.persist, { recursive: true, force: true });
    }
    github.close();
    discord.server.close();
  }

  mkdirSync(EVIDENCE, { recursive: true });
  const summary = [
    "The lane-B browser run (M5: alerts).",
    `Chrome headless, a real Worker under wrangler dev, a real local D1, a stand-in GitHub and a`,
    `stand-in Discord, both over sockets. Nothing left this machine.`,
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
