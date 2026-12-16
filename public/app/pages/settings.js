// @ts-check
/**
 * Settings, Appearance only, in this phase.
 *
 * The reference's Settings page also has followed repos, reminders, Discord alerts,
 * access tokens, sharing and account controls. Each of those belongs to a later phase
 * (repos in M4b, alerts in M5, tokens and account in M3), so none of them appears here:
 * a control that cannot do anything is worse than no control.
 */

import { append, buttonOf, clear, el, empty, table } from "../dom.js";
import { appearanceCard, toast } from "../chrome.js";
import { api } from "../api.js";
import { forgetTour } from "../tour.js";
import { confirmBox, pageHeader } from "./common.js";
// FEAT-1 (D22): followed repositories, with their label filters.
import { followedSection } from "./followed.js";
// FEAT-MCP2 (D18a): how to connect an agent, and the last write calls its tokens made.
import { connectGuide, MCP_EXAMPLE_ORIGIN, mcpEndpoint, toolListLines } from "../mcpGuide.js";

/**
 * @typedef {{ reload: () => void, signOut: () => void }} SettingsCtx
 */

/**
 * @param {any} payload
 * @param {SettingsCtx} ctx
 * @returns {HTMLElement[]}
 */
export function render(payload, ctx) {
  return [
    pageHeader(
      "Settings",
      "Choices that apply to you. Appearance, your access tokens and your account are saved with your account, so they follow you to another device.",
    ),
    appearanceCard(() => ctx.reload()),
    // FEAT-1: the repositories this member follows, and the label filter for each of them.
    ...followedSection(payload, ctx, "settings"),
    // lane B / M5: Discord delivery (opt-in) and the follow-up threshold (D22).
    alertsCard(payload.alerts ?? null, () => ctx.reload()),
    tokensCard(payload.tokens ?? [], payload.recentCalls ?? []),
    accountCard(payload.account),
    // FEAT-T: the guided tour can be taken again from here, at any time. It is a help link, not a
    // setting, so it sits after the settings.
    tourCard(),
  ];
}

/**
 * The guided tour's own card: the way back to it once it has been seen (FEAT-T, T2), with the
 * written version beside it (T2-3: "How it works", next to "Take the tour").
 * @returns {HTMLElement}
 */
function tourCard() {
  const card = el("section", "card");
  card.setAttribute("data-card", "tour");
  card.appendChild(el("h2", undefined, "Guided tour"));
  card.appendChild(
    el(
      "p",
      "hint",
      "Four short guided walks through the real screens. Pick one on How it works; each remembers that " +
        "it was finished, and you can stop at any time.",
    ),
  );
  const row = el("div", "row");
  const start = buttonOf("Choose a tour");
  // D27, R2: Settings keeps the way in; How it works holds the picker with its four cards, so
  // there is one picker and one place that draws it.
  start.setAttribute("data-open-tour-picker", "");
  start.addEventListener("click", () => {
    window.location.hash = "#/how";
  });
  row.appendChild(start);
  const how = el("a", "btn", "Read how it works");
  how.setAttribute("href", "#/how");
  row.appendChild(how);
  card.appendChild(row);
  return card;
}

/**
 * Discord alerts and the follow-up reminder.
 *
 * Both are the member's own choices, and the page is honest about the two things that matter:
 * alerts appear here whether or not Discord is on (so off is not "no alerts"), and a message
 * names the repository and the pull request, which a shared channel will show to everyone.
 * The webhook is never shown again after it is saved - the API does not return it - so the
 * field starts empty and saving a new one replaces the old.
 * @param {any} settings
 * @param {() => void} reload
 * @returns {HTMLElement}
 */
function alertsCard(settings, reload) {
  const card = el("section", "card");
  card.setAttribute("data-card", "alerts");
  card.appendChild(el("h2", undefined, "Alerts"));

  if (settings === null) {
    card.appendChild(el("p", "hint", "Your alert settings could not be loaded. Reload the page to try again."));
    return card;
  }

  const discordOn = settings.discord_opt_in === true;

  const toggleLabel = el("label", "check");
  const toggle = /** @type {HTMLInputElement} */ (el("input"));
  toggle.type = "checkbox";
  toggle.setAttribute("data-discord", "");
  toggle.checked = discordOn;
  toggleLabel.appendChild(toggle);
  toggleLabel.appendChild(document.createTextNode(" Also send alerts to a Discord channel"));
  card.appendChild(toggleLabel);

  /** @type {HTMLInputElement} */
  const hook = /** @type {HTMLInputElement} */ (el("input"));
  hook.type = "url";
  hook.setAttribute("data-hook", "");
  hook.setAttribute("placeholder", "Paste the channel's webhook address");
  hook.value = "";

  const field = el("label", "field col");
  field.appendChild(document.createTextNode("Webhook address"));
  field.appendChild(hook);

  const hookNote = el(
    "p",
    "hint",
    settings.webhook_set === true
      ? "A webhook is saved. It cannot be shown again; paste a new one to replace it. Only Discord's own " +
        "webhook addresses are accepted (discord.com/api/webhooks/…). Messages name the repository and the " +
        "pull request, so a channel other people can read will show them what you are working on."
      : "Only Discord's own webhook addresses are accepted (discord.com/api/webhooks/…). Messages name the " +
        "repository and the pull request, so a channel other people can read will show them what you are " +
        "working on.",
  );
  hookNote.setAttribute("data-hookmsg", "");

  const save = buttonOf(discordOn ? "Save Discord settings" : "Turn on Discord alerts");
  save.addEventListener("click", () => {
    void (async () => {
      try {
        // The checkbox is the opt-in, and the field is only sent when something was typed
        // into it: an empty box must not wipe a webhook the member already saved.
        /** @type {{ discord_opt_in: boolean, webhook_url?: string }} */
        const body = { discord_opt_in: toggle.checked };
        if (hook.value.trim() !== "") body.webhook_url = hook.value.trim();
        await api.saveAlertSettings(body);
        toast(toggle.checked ? "Discord alerts are on." : "Discord alerts are off.");
        reload();
      } catch (error) {
        toast(error instanceof Error ? error.message : "That webhook was not accepted.");
      }
    })();
  });

  if (discordOn === false && settings.webhook_set !== true) {
    card.appendChild(
      el("p", "hint", "Off. Alerts always appear on the Alerts page either way, and the history is complete."),
    );
  }
  // The field is always drawn, even while the box is clear: a member who ticks the box and
  // then finds nowhere to paste the address has been given a dead end, and the server refuses
  // an opt-in with no webhook anyway.
  card.appendChild(field);
  card.appendChild(hookNote);
  card.appendChild(save);

  // The follow-up reminder: a number the member chooses, defaulting to the owner's 14 days.
  const days = el("div", "row");
  const daysLabel = el("label", "field");
  daysLabel.appendChild(document.createTextNode("Offer a follow-up draft after"));
  const daysInput = /** @type {HTMLInputElement} */ (el("input"));
  daysInput.type = "number";
  daysInput.min = "1";
  daysInput.max = "90";
  daysInput.setAttribute("data-followup-days", "");
  daysInput.value = String(settings.followup_days ?? settings.followup_days_default ?? 14);
  daysLabel.appendChild(daysInput);
  daysLabel.appendChild(document.createTextNode(" days"));
  days.appendChild(daysLabel);

  const saveDays = buttonOf("Save");
  saveDays.addEventListener("click", () => {
    void (async () => {
      try {
        await api.saveAlertSettings({ followup_days: Number(daysInput.value) });
        toast("Follow-up reminder saved.");
        reload();
      } catch (error) {
        toast(error instanceof Error ? error.message : "That number is not accepted.");
      }
    })();
  });
  days.appendChild(saveDays);
  card.appendChild(days);
  card.appendChild(el("p", "hint", String(settings.followup_note ?? "")));

  return card;
}

/**
 * A short "2 hours ago" for the agent call log.
 * @param {string} at
 * @returns {string}
 */
function agoLabel(at) {
  const ms = Date.now() - Date.parse(at);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? "" : "s"} ago`;
  return String(at).slice(0, 10);
}

/**
 * Access tokens, for the Hermes Desktop panel and for a member's own agent. A token is shown
 * once, at the moment it is created, and never again - the list only ever names it.
 *
 * FEAT-MCP2 (D18a): the card also shows how to connect an agent - the endpoint, a Hermes config
 * snippet and a Claude Code command, both with a placeholder token and never a real one, and
 * every tool the endpoint offers, one line each - and the last 20 write calls the member's own
 * tokens made ("rotation_extend in Rocket Pod, 2 hours ago, ok").
 * @param {any[]} tokens
 * @param {any[]} recentCalls
 * @returns {HTMLElement}
 */
function tokensCard(tokens, recentCalls) {
  const card = el("section", "card");
  card.setAttribute("data-card", "tokens");
  const endpoint = mcpEndpoint(typeof location === "undefined" ? MCP_EXAMPLE_ORIGIN : location.origin);
  const guide = connectGuide(endpoint);

  /** @param {any[]} rows */
  const draw = (rows) => {
    clear(card);
    card.appendChild(el("h2", undefined, "Access tokens"));
    card.appendChild(
      el(
        "p",
        "hint",
        "For the Hermes Desktop panel and for your own agent. A read token can only read your data; a " +
          "read-write token can also record contributions, claim tasks, extend a turn and ask for or finish a pod " +
          "review. You can revoke one at any time and it stops working straight away.",
      ),
    );

    // ---- how to connect an agent (FEAT-MCP2, MCP2-7) ----------------------
    const connection = el("div", "agent-guide");
    connection.setAttribute("data-agent-guide", "");
    connection.appendChild(el("h3", undefined, "Connect an agent"));
    const where = el("p", "hint");
    where.appendChild(document.createTextNode("The endpoint is "));
    where.appendChild(el("code", undefined, endpoint));
    where.appendChild(document.createTextNode(". "));
    where.appendChild(document.createTextNode(guide.tokenNote));
    connection.appendChild(where);
    for (const snippet of guide.snippets) {
      const block = el("div", "guide-snippet");
      block.appendChild(el("b", undefined, snippet.title));
      const pre = el("pre", "code guide-code");
      pre.textContent = snippet.code;
      block.appendChild(pre);
      connection.appendChild(block);
    }
    const tools = el("details", "guide-tools");
    tools.appendChild(el("summary", undefined, `Tools (${guide.tools.length})`));
    const lines = el("ul", "guide-tool-list");
    for (const line of toolListLines()) lines.appendChild(el("li", undefined, line));
    tools.appendChild(lines);
    connection.appendChild(tools);
    card.appendChild(connection);

    // ---- the last 20 write calls the tokens made --------------------------
    const log = el("div", "call-log");
    log.setAttribute("data-call-log", "");
    log.appendChild(el("h3", undefined, "Recent agent actions"));
    log.appendChild(el("p", "hint", "The last 20 actions your tokens took; every one acted as you, with your permissions."));
    if (recentCalls.length === 0) {
      log.appendChild(el("p", "hint", "No agent actions yet."));
    } else {
      const list = el("ul", "call-rows");
      for (const call of recentCalls) {
        const row = el("li", "call-row");
        row.setAttribute("data-outcome", String(call.outcome ?? ""));
        const place = call.space_name ? ` in ${call.space_name}` : "";
        row.textContent = `${call.tool}${place}, ${agoLabel(String(call.at ?? ""))}, ${call.outcome}`;
        list.appendChild(row);
      }
      log.appendChild(list);
    }
    card.appendChild(log);

    // A row straight from the create response has no `revoked_at` key at all, so it counts as
    // live just like a listed row whose value is null.
    const live = rows.filter((row) => row.revoked_at === null || row.revoked_at === undefined);
    if (live.length === 0) {
      card.appendChild(empty("No tokens yet."));
    } else {
      const body = live.map((row) => {
        const label = append(el("div"), [
          el("b", undefined, row.name),
          el(
            "span",
            "hint blk",
            // A row that came straight from the create response carries neither field as null:
            // they are simply absent. Both shapes are "never used" / "created today".
            `${row.permission === "write" ? "Read and write" : "Read-only"} · created ${String(row.created_at ?? "").slice(0, 10) || "just now"}` +
              (row.last_used_at === null || row.last_used_at === undefined
                ? " · never used"
                : ` · last used ${String(row.last_used_at).slice(0, 10)}`),
          ),
        ]);
        const revoke = buttonOf("Revoke token");
        revoke.addEventListener("click", async () => {
          try {
            await api.revokeToken(row.id);
            toast("Token revoked. It stops working now.");
            draw(rows.map((item) => (item.id === row.id ? { ...item, revoked_at: new Date().toISOString() } : item)));
          } catch (error) {
            toast(error instanceof Error ? error.message : "That token could not be revoked.");
          }
        });
        return [{ node: label }, { node: revoke, className: "a" }];
      });
      card.appendChild(table([], body));
    }

    const row = el("div", "row");
    for (const [permission, label] of /** @type {const} */ ([
      ["read", "Create a read-only token"],
      ["write", "Create a read-write token"],
    ])) {
      const button = buttonOf(label);
      button.addEventListener("click", async () => {
        try {
          const created = await api.createToken(
            permission === "read" ? "Hermes panel" : "Agent (read and write)",
            permission,
          );
          toast("Token created. Copy it now: it is shown only once.");
          // The list is redrawn, and the value goes on top of it: it must survive that
          // redraw, because this is the only time it is ever shown.
          draw([...rows, created]);
          card.insertBefore(onceOnly(created.token), card.querySelector("table, .row"));
        } catch (error) {
          toast(error instanceof Error ? error.message : "That token could not be created.");
        }
      });
      row.appendChild(button);
    }
    card.appendChild(row);
  };

  draw(tokens);
  return card;
}

/**
 * The value of a token, once. Kept as its own element so a redraw of the list cannot take it
 * with it.
 * @param {string} value
 * @returns {HTMLElement}
 */
function onceOnly(value) {
  const once = el("p", "token-once");
  once.appendChild(el("span", "hint", "Shown once. Copy it now: "));
  once.appendChild(el("code", undefined, value));
  return once;
}

/**
 * Account: who you are, what GitHub was asked for, disconnect, delete, sign out. Delete and
 * disconnect each ask once before doing anything - they are the only destructive actions in
 * the product, and the confirmation is in the page, not in a browser dialog that could be
 * suppressed.
 * @param {{ login: string } | null} account
 * @returns {HTMLElement}
 */
function accountCard(account) {
  const card = el("section", "card");
  card.setAttribute("data-card", "account");
  card.appendChild(el("h2", undefined, "Account"));
  card.appendChild(
    el(
      "p",
      "hint",
      `Signed in as ${account === null ? "your GitHub account" : account.login} with GitHub. This site asked GitHub ` +
        "for no permissions: it reads what is already public and cannot change anything.",
    ),
  );

  const row = el("div", "row");

  const disconnect = buttonOf("Stop syncing from GitHub");
  disconnect.addEventListener("click", () => confirmBox(card, "Stop syncing? Your saved data stays until you delete it.", "Stop syncing", async () => {
    await api.disconnect();
    toast("GitHub disconnected. Your saved data is still here.");
    window.location.reload();
  }));
  row.appendChild(disconnect);

  const del = buttonOf("Delete my account and data");
  del.addEventListener("click", () =>
    confirmBox(card, "Delete everything? Every pull request, alert and token of yours would be deleted. This cannot be undone.", "Delete everything", async () => {
      await api.deleteAccount();
      // A deleted member is a new member: this device forgets it has seen the tour (FEAT-T).
      forgetTour();
      // The session is gone with the account; a reload lands on the signed-out page.
      window.location.reload();
    }),
  );
  row.appendChild(del);

  const out = buttonOf("Sign out");
  out.addEventListener("click", async () => {
    await api.logout();
    window.location.reload();
  });
  row.appendChild(out);

  card.appendChild(row);
  return card;
}
