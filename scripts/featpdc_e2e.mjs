#!/usr/bin/env node
/**
 * The FEAT-PDC browser run (D26): the pod's Discord channel, in a real Chrome against a real
 * Worker and a real local D1, with a stand-in Discord over a real socket.
 *
 * What it proves:
 *  - the owner adds a channel on the Members tab, turns a kind off, sends a test post (the
 *    stand-in receives it with allowed_mentions {parse: []}), replaces the webhook from the
 *    keyboard only, and removes the channel;
 *  - a member sees the status and the kinds, and no controls and never the webhook;
 *  - a channel Discord refuses (404) shows the owner "The channel needs setting up again." and
 *    is fixed by setting it up again;
 *  - the Worker's own cron triggers (wrangler --test-scheduled) run the nightly, which queues
 *    tonight's offers, and a tick, which delivers them to the stand-in Discord - and nothing is
 *    posted for a kind switched off;
 *  - the tour and How it works mention the channel, with a no-pod fallback;
 *  - the Members tab has no sideways overflow in all six looks at 1440, 1280 and 390.
 *
 *   node scripts/featpdc_e2e.mjs
 *   node scripts/featpdc_e2e.mjs --keep
 *
 * Nothing here touches the owner's GitHub account or a real Discord.
 */

import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { assertPortFree, journal, freshTokenKey, killWorker, seededDatabase, standInGitHub, startWorker } from "./lib/browser-harness.mjs";
import { featpdcSeedSql, ME, BOB, POD } from "../fixtures/featpdc-seed.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const EVIDENCE = join(ROOT, "docs", "evidence", "FEAT-PDC");
const KEEP = process.argv.includes("--keep");

const APP_PORT = Number(process.env.FEATPDC_PORT ?? 8855);
const CDP_PORT = Number(process.env.FEATPDC_CDP_PORT ?? 9451);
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

const OVERFLOW = "document.documentElement.scrollWidth - window.innerWidth";

/* --------------------------------------------------------------------------- */
/* A stand-in Discord over a real socket                                       */
/* --------------------------------------------------------------------------- */

async function startDiscord() {
  /** @type {{ url: string, body: string }[]} */
  const requests = [];
  let reply = () => ({ status: 204, headers: {} });
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      requests.push({ url: request.url ?? "", body });
      const answer = reply();
      response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
      response.end(answer.status === 204 ? "" : "{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    webhookBase: `${base}/api/webhooks`,
    webhook: (id, token) => `${base}/api/webhooks/${id}/${token}`,
    requests,
    setReply: (next) => {
      reply = next;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function waitUntil(condition, ms, label) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await condition()) return true;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/* --------------------------------------------------------------------------- */
/* Boot                                                                         */
/* --------------------------------------------------------------------------- */

async function startApp(options) {
  await assertPortFree(APP_PORT);
  const instanceUrl = `http://127.0.0.1:${APP_PORT}`;
  const persist = options.persist ?? seededDatabase({ root: ROOT, prefix: "ossledger-featpdc-db-", seedText: featpdcSeedSql(new Date().toISOString()) });
  const vars = [
    "ENVIRONMENT:development",
    `GITHUB_API_BASE:${options.githubBase}`,
    `GITHUB_OAUTH_BASE:${options.githubBase}`,
    "OAUTH_CLIENT_ID:local-test-client",
    "OAUTH_CLIENT_SECRET:local-test-secret",
    `INSTANCE_URL:${instanceUrl}`,
    `TOKEN_KEY_1:${TOKEN_KEY}`,
    `OWNER_GITHUB_ID:${ME.githubId}`,
    `DISCORD_WEBHOOK_BASE:${options.discordWebhookBase}`,
  ];
  const worker = await startWorker({ root: ROOT, port: APP_PORT, persistTo: persist, vars, scheduled: true });
  return { child: worker.child, persist, childLog: worker.log };
}

async function stopApp(app) {
  if (app === null) return;
  killWorker(app.child);
  await sleep(700);
}

/* --------------------------------------------------------------------------- */
/* Page helpers                                                                 */
/* --------------------------------------------------------------------------- */

async function json(session, expression) {
  const raw = String(await session.evaluate(`JSON.stringify(${expression})`));
  if (raw === "undefined") throw new Error(`the page answered nothing for: ${expression.slice(0, 120)}`);
  return JSON.parse(raw);
}

async function readChannel(session) {
  return json(
    session,
    `(() => {
      const card = document.querySelector('[data-card="pod-channel"]');
      if (!card) return { present: false };
      return {
        present: true,
        status: card.querySelector('[data-channel-status]')?.textContent ?? null,
        hook: card.querySelector('[data-channel-hook]') !== null,
        save: card.querySelector('[data-channel-save]') !== null,
        test: card.querySelector('[data-channel-test]') !== null,
        remove: card.querySelector('[data-channel-remove]') !== null,
        kinds: [...card.querySelectorAll('[data-channel-kind]')].map((box) => ({
          key: box.getAttribute('data-channel-kind'),
          checked: box.checked === true,
        })),
        shown: [...card.querySelectorAll('[data-channel-kind-shown]')].map((node) => node.textContent),
        text: card.textContent,
      };
    })()`,
  );
}

/** Walk the Your pod tour from the picker, stopping when a step mentions the channel. */
async function tourMentionsChannel(session, base) {
  if (await session.evaluate('document.querySelector(".tour-box") !== null')) {
    await session.evaluate('document.querySelector(".tour-skip")?.click()');
    await session.waitFor('document.querySelector("#tour") === null', { label: "closing a tour" });
  }
  await session.goto(`${base}/#/how`);
  await session.waitFor('document.querySelector(\'[data-tour-start="pod"]\') !== null', { label: "the tour picker" });
  await session.evaluate('document.querySelector(\'[data-tour-start="pod"]\').click()');
  await session.waitFor('document.querySelector(".tour-box") !== null', { label: "the pod tour" });
  for (let step = 0; step < 8; step += 1) {
    const text = String(await session.evaluate('document.querySelector(".tour-box .tour-text")?.textContent ?? ""'));
    const fallback = await session.evaluate('document.querySelector(".tour-box")?.getAttribute("data-tour-fallback") === "true"');
    if (text.includes("Discord channel")) {
      return { found: true, step, text, fallback };
    }
    // The tour holds Next while a step's page is still loading (FEAT-AML), so wait for the step
    // to actually change instead of pressing on a timer.
    const before = String(await session.evaluate('document.querySelector(".tour-box")?.getAttribute("data-tour-step") ?? ""'));
    await session.evaluate(`(() => { document.querySelector(".tour-next")?.click(); return true; })()`);
    await session
      .waitFor(`document.querySelector(".tour-box")?.getAttribute("data-tour-step") !== ${JSON.stringify(before)}`, {
        label: `the tour moving past step ${before}`,
        timeout: 12_000,
      })
      .catch(() => undefined);
    await sleep(150);
  }
  return { found: false, step: 8, text: "", fallback: false };
}

async function setAppearance(session, variant, mode) {
  await session.evaluate(
    `fetch("/api/v1/me/appearance", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ variant: ${JSON.stringify(variant)}, mode: ${JSON.stringify(mode)} }) }).then((r) => r.status)`,
  );
}

/* --------------------------------------------------------------------------- */
/* Main                                                                         */
/* --------------------------------------------------------------------------- */

async function main() {
  // The stand-in answers the open-issue refresh and an empty search, so the nightly's issue sync
  // with the signed-in member's real stored token keeps the repository instead of dropping it.
  const answer = (url, send) => {
    if (/^\/repos\/[^/]+\/[^/]+\/issues$/.test(url.pathname)) {
      send([], 200);
      return true;
    }
    if (url.pathname === "/search/issues") {
      send({ total_count: 0, items: [] }, 200);
      return true;
    }
    return false;
  };
  const githubME = await standInGitHub({ identity: ME, token: "gho_local_featpdc_me", answer });
  const githubBOB = await standInGitHub({ identity: BOB, token: "gho_local_featpdc_bob", answer });
  const discord = await startDiscord();
  /** @type {any} */ let app = null;
  /** @type {any} */ let chrome = null;
  let persist = null;
  try {
    say("");
    say("Owner: adding a channel, switching a kind off, sending a test post, keyboard-only save and remove");
    app = await startApp({ githubBase: githubME.url, discordWebhookBase: discord.webhookBase });
    persist = app.persist;
    say(`Worker on http://127.0.0.1:${APP_PORT} (wrangler dev with --test-scheduled, local D1)`);
    say(`Stand-in Discord on ${discord.base}`);

    chrome = await launch({ port: CDP_PORT });
    const session = chrome.session;
    const base = `http://127.0.0.1:${APP_PORT}`;

    await session.goto(`${base}/`);
    await session.waitFor('document.querySelector(".signin") !== null', { label: "the signed-out page" });
    await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after sign-in" });
    check(await session.evaluate('document.querySelector(".signin") === null'), "signing in through the real OAuth route lands on the dashboard");

    await session.goto(`${base}/#/pods/members?pod=${POD.id}`);
    await session.waitFor('document.querySelector(\'[data-card="pod-channel"]\') !== null', { label: "the channel card on Members" });
    await sleep(600);

    const initial = await readChannel(session);
    check(initial.present === true, "the Members tab has the channel card");
    check(String(initial.status).includes("No channel yet"), "an unset channel says so", String(initial.status));
    check(initial.hook && initial.save, "the owner has the field and save button");
    check(!initial.test && !initial.remove, "the test and remove buttons are hidden before a channel exists");
    check(
      initial.kinds.length === 4 && initial.kinds.every((kind) => kind.checked),
      "the four kinds are shown, all on by default",
      JSON.stringify(initial.kinds),
    );

    // Add the channel.
    const hook1 = discord.webhook("111", "secret-token-value");
    await session.setValue("[data-channel-hook]", hook1);
    await session.click("[data-channel-save]");
    await session.waitFor('(document.querySelector("[data-channel-status]")?.textContent ?? "").includes("On.")', {
      label: "the channel on after adding",
    });
    const added = await readChannel(session);
    check(added.test && added.remove, "the test and remove controls appear once a channel is set");
    check(await session.evaluate('document.body.textContent.includes("secret-token-value") === false'), "the webhook never appears on the page");
    check(await session.evaluate('document.querySelector("[data-channel-hook]").value === ""'), "the field is empty after saving");
    check(discord.requests.length === 0, "adding the channel makes no Discord request");

    // Switch a kind off; it sticks after the reload.
    await session.click('[data-channel-kind="review_asked"]');
    await sleep(900);
    await session.waitFor('document.querySelector(\'[data-channel-kind="review_asked"]\')?.checked === false', {
      label: "review requests switched off",
    });
    const apiAfterToggle = await session.fetchJson(`/api/v1/spaces/${POD.id}/channel`);
    check(apiAfterToggle.channel.kinds.review_asked === false, "the switch reaches the route");
    check(apiAfterToggle.channel.kinds.rotation === true, "switching one kind off leaves another alone");

    // Send a test post: the stand-in receives it, with mentions never parsed.
    await session.click("[data-channel-test]");
    await waitUntil(() => Promise.resolve(discord.requests.length >= 1), 6000, "the test post at the stand-in Discord");
    const testPayload = JSON.parse(discord.requests[0]?.body ?? "{}");
    check(String(testPayload.content ?? "").includes("Test post"), "the test post has plain content", String(testPayload.content));
    check(JSON.stringify(testPayload.allowed_mentions) === JSON.stringify({ parse: [] }), "the test post cannot ping the channel", JSON.stringify(testPayload.allowed_mentions));

    // Keyboard only: focus the field, type a new webhook, Tab five times to Save, Enter.
    const hook2 = discord.webhook("222", "keyboard-token");
    await session.evaluate('document.querySelector("[data-channel-hook]").focus()');
    await session.send("Input.insertText", { text: hook2 });
    for (let tab = 0; tab < 5; tab += 1) await session.press("Tab");
    const onSave = await session.evaluate('document.activeElement?.getAttribute("data-channel-save") !== null');
    check(onSave === true, "Tab from the field reaches the Save button");
    await session.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await sleep(1600);
    const beforeTest = discord.requests.length;
    await session.click("[data-channel-test]");
    await waitUntil(() => Promise.resolve(discord.requests.length > beforeTest), 6000, "the keyboard-saved webhook's test post");
    check(
      String(discord.requests[beforeTest]?.url ?? "").includes("/222/"),
      "the keyboard-only save replaces the webhook",
      String(discord.requests[beforeTest]?.url),
    );

    // Remove the channel (two clicks: the page's own confirm), then the card says there is none.
    const requestsBeforeRemove = discord.requests.length;
    await session.click("[data-channel-remove]");
    await sleep(200);
    await session.evaluate(`(() => {
      const button = [...document.querySelectorAll(".confirm button")].find((node) => node.textContent.trim() === "Remove channel");
      if (button) button.click();
      return Boolean(button);
    })()`);
    await session.waitFor('(document.querySelector("[data-channel-status]")?.textContent ?? "").includes("No channel yet")', {
      label: "the channel removed",
    });
    check(discord.requests.length === requestsBeforeRemove, "removing the channel makes no Discord request");
    check((await readChannel(session)).kinds.length === 4, "the card keeps its switches after the removal");

    /* ----------------------------------------------------- broken channel, fixed */
    say("");
    say("A channel Discord refuses shows the owner the fix message and is fixed by setting it up again");
    await session.setValue("[data-channel-hook]", discord.webhook("333", "third-token"));
    await session.click("[data-channel-save]");
    await session.waitFor('(document.querySelector("[data-channel-status]")?.textContent ?? "").includes("On.")', {
      label: "the channel on again",
    });
    await session.click('[data-channel-kind="review_asked"]');
    await sleep(900);
    await session.waitFor('document.querySelector(\'[data-channel-kind="review_asked"]\')?.checked === false', {
      label: "review requests switched off again",
    });
    const again = await session.fetchJson(`/api/v1/spaces/${POD.id}/channel`);
    check(again.channel.kinds.review_asked === false, "review requests stay switched off for the end-to-end run");

    discord.setReply(() => ({ status: 404, headers: {} }));
    await session.click("[data-channel-test]");
    await session.waitFor('(document.querySelector("[data-channel-status]")?.textContent ?? "").includes("needs setting up again")', {
      label: "the owner's fix message after a 404",
    });
    const broken = await readChannel(session);
    check(String(broken.status).includes("The channel needs setting up again."), "the fix message is the owner's", String(broken.status));
    check(broken.save === true, "the owner can set the channel up again");

    discord.setReply(() => ({ status: 204, headers: {} }));
    await session.setValue("[data-channel-hook]", discord.webhook("444", "fourth-token"));
    await session.click("[data-channel-save]");
    await session.waitFor('(document.querySelector("[data-channel-status]")?.textContent ?? "").includes("On.")', {
      label: "the channel fixed",
    });

    /* -------------------------------------------- nightly queues, tick delivers */
    say("");
    say("The Worker's own cron triggers: the nightly queues tonight's offers, the tick delivers them, and a kind switched off posts nothing");
    const beforeRun = discord.requests.length;
    const nightly = await fetch(`${base}/__scheduled?cron=${encodeURIComponent("0 2 * * *")}`);
    check(nightly.ok, "the nightly trigger answers", String(nightly.status));
    // The nightly runs behind ctx.waitUntil, so wait for its turn to exist before ticking; then
    // tick until the post arrives (a tick that lands before the queue write would find nothing).
    let offered = false;
    for (let tries = 0; tries < 20 && !offered; tries += 1) {
      await sleep(500);
      const rotationNow = await session.fetchJson(`/api/v1/spaces/${POD.id}/rotation`);
      offered = (rotationNow.turns ?? []).length > 0;
    }
    check(offered, "the nightly offers tonight's turn");
    if (!offered) throw new Error("timed out waiting for the night's rotation offer");
    for (let round = 0; round < 6; round += 1) {
      const tick = await fetch(`${base}/__scheduled?cron=${encodeURIComponent("*/10 * * * *")}`);
      if (round === 0) check(tick.ok, "the tick trigger answers", String(tick.status));
      await sleep(1200);
      if (discord.requests.slice(beforeRun).some((request) => request.body.includes("Tonight's turns"))) break;
    }
    await waitUntil(
      () => Promise.resolve(discord.requests.slice(beforeRun).some((request) => request.body.includes("Tonight's turns"))),
      15_000,
      "tonight's offers at the stand-in Discord",
    );
    const offers = discord.requests.slice(beforeRun).find((request) => request.body.includes("Tonight's turns"));
    const offersPayload = JSON.parse(offers?.body ?? "{}");
    const offersText = String(offersPayload.content ?? "");
    check(offersText.startsWith("Tonight's turns: acme/rocket to beta"), "tonight's offers name tonight's turn", offersText);
    check(offersText.includes(`/#/pods/rotation?pod=${POD.id}`), "tonight's post links back to the app", offersText);
    check(JSON.stringify(offersPayload.allowed_mentions) === JSON.stringify({ parse: [] }), "tonight's post cannot ping the channel");
    check(
      discord.requests.slice(beforeRun).every((request) => !request.body.includes("review")),
      "no review post is sent while review requests are switched off",
    );
    const rotation = await session.fetchJson(`/api/v1/spaces/${POD.id}/rotation`);
    check(
      (rotation.turns ?? []).length > 0,
      "the rotation route shows the open turn after the nightly",
    );

    /* ---------------------------------------------------------------- six looks */
    say("");
    say("Every look, at 1440, 1280 and 390: the Members tab has no sideways overflow");
    for (const [theme, mode] of LOOKS) {
      await setAppearance(session, theme, mode);
      for (const width of [1440, 1280, 390]) {
        await session.resize(width, 900);
        await session.goto(`${base}/#/pods/members?pod=${POD.id}`);
        await sleep(600);
        const overflow = Number(await session.evaluate(OVERFLOW));
        check(overflow <= 0, `${theme}/${mode} at ${width}: no sideways overflow`, String(overflow));
      }
    }

    /* ------------------------------------------------- tour and How it works */
    say("");
    say("The tour and How it works mention the channel");
    await setAppearance(session, "riso", "dark");
    await session.resize(1440, 1000);
    const ownerTour = await tourMentionsChannel(session, base);
    check(ownerTour.found === true, "the tour mentions the pod's Discord channel", `stopped at step ${ownerTour.step}`);
    await session.evaluate('localStorage.setItem("ossledger.tour", "done")');
    await session.goto(`${base}/#/how/pods`);
    await session.waitFor('document.querySelector(\'[data-part="reader"]\') !== null', { label: "How it works" });
    await sleep(300);
    const howText = String(await session.evaluate('document.querySelector(\'[data-part="reader"]\').textContent'));
    check(howText.includes("Discord channel"), "How it works explains the pod's Discord channel", howText.slice(0, 60));

    /* ------------------------------------------------------------- evidence: owner */
    mkdirSync(EVIDENCE, { recursive: true });
    await setAppearance(session, "riso", "dark");
    for (const width of [1440, 390]) {
      await session.resize(width, 1000);
      await session.goto(`${base}/#/pods/members?pod=${POD.id}`);
      await sleep(800);
      await session.evaluate("window.scrollTo(0, 0)");
      await sleep(200);
      await session.screenshot(join(EVIDENCE, `owner-riso-dark-${width}.png`));
    }

    /* ---------------------------------------------------------------- member */
    say("");
    say("A member sees the status and the kinds, and no controls and never the webhook");
    await stopApp(app);
    app = await startApp({ githubBase: githubBOB.url, discordWebhookBase: discord.webhookBase, persist });
    await session.resize(1440, 1000);
    await session.goto(`${base}/oauth/github/start`);
    await session.waitFor('document.querySelector("#main .ph h1, .signin") !== null', { label: "after signing in as the member" });
    const me = await session.fetchJson("/api/v1/me");
    check(me.user?.login === BOB.login, "the second sign-in is the member", String(me.user?.login));

    await session.goto(`${base}/#/pods/members?pod=${POD.id}`);
    await session.waitFor('document.querySelector(\'[data-card="pod-channel"]\') !== null', { label: "the member's channel card" });
    await sleep(600);
    const memberView = await readChannel(session);
    check(memberView.present === true, "a member sees the pod's channel card");
    check(String(memberView.status).includes("On."), "the member sees that the channel is on", String(memberView.status));
    check(!memberView.hook && !memberView.save && !memberView.test && !memberView.remove, "a member is shown no owner controls");
    check(memberView.kinds.length === 0, "a member is shown no editable switches");
    check(memberView.shown.length === 4, "a member is shown which kinds the channel posts", String(memberView.shown.length));
    check(await session.evaluate('document.body.textContent.includes("secret-token-value") === false'), "the member's page carries no webhook");
    check(await session.evaluate('document.body.textContent.includes("keyboard-token") === false'), "the member's page carries no webhook");
    check(await session.evaluate('document.body.textContent.includes("fourth-token") === false'), "the member's page carries no webhook");

    // Evidence: member view.
    await setAppearance(session, "riso", "dark");
    for (const width of [1440, 390]) {
      await session.resize(width, 1000);
      await session.goto(`${base}/#/pods/members?pod=${POD.id}`);
      await sleep(800);
      await session.evaluate("window.scrollTo(0, 0)");
      await sleep(200);
      await session.screenshot(join(EVIDENCE, `member-riso-dark-${width}.png`));
    }

    // A review asked for while review requests are off: a tick sends nothing.
    const askedStatus = await session.evaluate(
      `fetch("/api/v1/spaces/${POD.id}/reviews", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ pr: "pdc-pr-1" }) }).then((r) => r.status)`,
    );
    check(askedStatus === 201, "the member can ask for a review", String(askedStatus));
    const beforeOffTick = discord.requests.length;
    await fetch(`${base}/__scheduled?cron=${encodeURIComponent("*/10 * * * *")}`);
    await sleep(1500);
    check(discord.requests.length === beforeOffTick, "no review post goes out while review requests are switched off");

    // Leave the pod, so the no-pod fallback is a real one, and the tour has one to show.
    const left = await session.evaluate(
      `fetch("/api/v1/spaces/${POD.id}/members/${BOB.id}", { method: "DELETE", credentials: "same-origin" }).then((r) => r.status)`,
    );
    check(left === 200, "the member leaves the pod", String(left));
    const podlessTour = await tourMentionsChannel(session, base);
    check(podlessTour.found === true, "the tour's no-pod path mentions the channel", `stopped at step ${podlessTour.step}`);
    check(podlessTour.fallback === true, "the tour's channel line is the no-pod fallback");

    writeFileSync(join(EVIDENCE, "browser-run.txt"), `${lines.join("\n")}\n`);
    say("");
    say(`${lines.filter((line) => line.startsWith("PASS")).length} checks passed, ${failures.length} failed`);
    if (failures.length > 0) process.exitCode = 1;
  } finally {
    if (chrome !== null) await chrome.close().catch(() => undefined);
    await stopApp(app);
    if (persist !== null && !KEEP) {
      try {
        rmSync(persist, { recursive: true, force: true });
      } catch {
        /* a leftover local database is not a failure */
      }
    }
    await discord.close();
    await githubME.close();
    await githubBOB.close();
  }
}

await main();
