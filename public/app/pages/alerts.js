// @ts-check
/**
 * The Alerts page: what changed on your pull requests, newest first, with a filter by kind and
 * one button to mark everything read.
 *
 * Every figure and every word comes from the server (`GET /api/v1/alerts` for the unseen ones
 * and the counts, `GET /api/v1/alerts/history` for the list). The filter's numbers are the
 * API's own counts, so a filter can never show a different total from the one the page shows.
 *
 * The delivery column is here on purpose: a member who turned Discord on needs to see that a
 * message was actually sent, and a member whose webhook started failing needs to see that too
 * rather than reading silence as "nothing happened" (A19).
 */

import { buttonOf, el, empty, table, tableRow } from "../dom.js";
import { toast } from "../chrome.js";
import { api } from "../api.js";
import { confirmBox, pageHeader } from "./common.js";

/**
 * @typedef {object} AlertsCtx
 * @property {() => void} reload
 * @property {() => void} signOut
 */

/**
 * @typedef {object} AlertRow
 * @property {string} id
 * @property {string} kind
 * @property {string} kind_label
 * @property {string} text
 * @property {string} when_display
 * @property {boolean} seen
 * @property {{ url: string, repo: string, number: number, id: string } | null} pr
 * @property {{ status: string, error: string | null }} delivery
 */

/**
 * @param {any} payload
 * @param {AlertsCtx} ctx
 * @returns {HTMLElement[]}
 */
export function render(payload, ctx) {
  const pending = payload.pending ?? {};
  const history = payload.history ?? {};
  return [
    pageHeader("Alerts", "Things that changed on your pull requests. Newest first."),
    alertsCard(pending, history, ctx),
    deliveryCard(pending),
  ];
}

/**
 * The table with its filter and the one bulk action.
 * @param {any} pending
 * @param {any} history
 * @param {AlertsCtx} ctx
 * @returns {HTMLElement}
 */
function alertsCard(pending, history, ctx) {
  const card = el("section", "card");
  // The guided tour points at the alerts list (FEAT-T, step "alerts").
  card.setAttribute("data-tour", "alerts-list");
  const head = el("div", "ch");
  head.appendChild(el("h2", undefined, "Your alerts"));
  head.appendChild(el("span", "hint", `${pending.unread_display ?? "0"} new`));
  card.appendChild(head);

  const tools = el("div", "tools");
  tools.appendChild(kindFilter(String(history.kind ?? ""), history.kinds ?? [], ctx));

  /** @type {{ id: string }[]} */
  const unseen = pending.unread ?? [];
  const unseenCount = Number(pending.unread_total ?? unseen.length);
  const unseenDisplay = String(pending.unread_display ?? String(unseenCount));
  // FP-5: the button says exactly what it marks - every unseen alert, not the rows on screen.
  const markAllLabel = unseenCount > 0 ? `Mark all ${unseenDisplay} as read` : "Mark all as read";
  const markAll = buttonOf(markAllLabel);
  markAll.setAttribute("data-readall", "");
  markAll.disabled = unseen.length === 0;
  markAll.addEventListener("click", () => {
    // Ask once, in the page: marking every alert read cannot be undone.
    confirmBox(
      tools,
      `Mark all ${unseenDisplay} unseen ${unseenCount === 1 ? "alert" : "alerts"} as read? Every one of them, including those not on this page.`,
      `Mark all ${unseenDisplay} as read`,
      async () => {
        await markAllSeen(unseen.map((row) => row.id), ctx);
      },
    );
  });
  tools.appendChild(markAll);
  const note = el("span", "hint", String(history.note ?? ""));
  tools.appendChild(note);
  card.appendChild(tools);

  /** @type {AlertRow[]} */
  const rows = history.rows ?? [];
  if (rows.length === 0) {
    card.appendChild(empty("No alerts of that kind. Alerts appear here as your pull requests change."));
    return card;
  }

  const HEAD = ["What happened", "Pull request", "Delivery", "When"];
  const grid = table(HEAD, rows.map((row) => cellsFor(row)));
  card.appendChild(grid);

  // FP-5: the list is paged by a cursor, so every alert is reachable without a second page. The
  // rows already on screen stay; "Show more" appends the next page with the filter kept.
  let shownSoFar = Number(history.shown ?? rows.length);
  let cursor = typeof history.next_cursor === "string" ? history.next_cursor : null;
  const totalDisplay = String(history.total_display ?? "");
  const filterLabel = String(history.filter_label ?? "");
  const restate = () => {
    note.textContent = `Showing ${String(shownSoFar)} of ${totalDisplay}${filterLabel === "" ? "" : `, filtered to ${filterLabel}`}.`;
  };
  const more = el("p", "more");
  const moreButton = buttonOf("Show more");
  moreButton.setAttribute("data-alert-more", "");
  const tbody = grid.querySelector("tbody");
  moreButton.addEventListener("click", async () => {
    if (cursor === null || tbody === null) return;
    moreButton.disabled = true;
    try {
      const next = await api.alertHistory(String(history.kind ?? ""), cursor);
      for (const row of /** @type {AlertRow[]} */ (next.rows ?? [])) {
        tbody.appendChild(tableRow(cellsFor(row), HEAD));
      }
      shownSoFar += Number(next.shown ?? 0);
      cursor = typeof next.next_cursor === "string" ? next.next_cursor : null;
      restate();
      if (cursor === null) more.remove();
      else moreButton.disabled = false;
    } catch (error) {
      moreButton.disabled = false;
      toast(error instanceof Error ? error.message : "That did not go through.");
    }
  });
  if (cursor !== null) {
    more.appendChild(moreButton);
    card.appendChild(more);
  }

  return card;
}

/**
 * The cells of one alert row, shared by the first page and every page "Show more" appends.
 * @param {AlertRow} row
 * @returns {(string | Node)[]}
 */
function cellsFor(row) {
  return [
    whatCell(row),
    row.pr === null ? el("span", "hint", "—") : linkTo(row.pr.url, `${row.pr.repo} #${row.pr.number}`),
    deliveryCell(row.delivery),
    el("span", "r", row.when_display),
  ];
}

/**
 * The kind filter. The chosen value lives in the hash so it survives a reload and can be
 * linked to; nothing else on the page changes when it moves.
 * @param {string} current
 * @param {{ key: string, label: string, count_display: string }[]} kinds
 * @param {AlertsCtx} ctx
 * @returns {HTMLElement}
 */
function kindFilter(current, kinds, ctx) {
  const label = el("label", undefined, "Show ");
  const select = /** @type {HTMLSelectElement} */ (el("select"));
  select.setAttribute("data-akind", "");
  select.setAttribute("aria-label", "Filter alerts by kind");

  const everything = /** @type {HTMLOptionElement} */ (el("option", undefined, "Everything"));
  everything.value = "";
  everything.selected = current === "";
  select.appendChild(everything);

  for (const kind of kinds) {
    const option = /** @type {HTMLOptionElement} */ (el("option", undefined, `${kind.label} (${kind.count_display})`));
    option.value = kind.key;
    option.selected = current === kind.key;
    select.appendChild(option);
  }

  select.addEventListener("change", () => {
    const target = select.value === "" ? "#/alerts" : `#/alerts?kind=${encodeURIComponent(select.value)}`;
    if (window.location.hash === target) {
      ctx.reload();
      return;
    }
    window.location.hash = target;
  });

  label.appendChild(select);
  return label;
}

/**
 * The chip, the sentence and whether it is new.
 * @param {AlertRow} row
 * @returns {HTMLElement}
 */
function whatCell(row) {
  const cell = el("div");
  cell.appendChild(el("span", "chip", row.kind_label));
  cell.appendChild(document.createTextNode(` ${row.text}`));
  cell.appendChild(row.seen ? el("span", "hint", " · read") : el("b", "new", " · new"));
  return cell;
}

/**
 * @param {string} href
 * @param {string} label
 * @returns {HTMLElement}
 */
function linkTo(href, label) {
  const anchor = el("a", undefined, label);
  anchor.setAttribute("href", href);
  anchor.setAttribute("target", "_blank");
  anchor.setAttribute("rel", "noopener");
  return anchor;
}

/**
 * What happened to the Discord message, in the member's words. "Dashboard only" is a real
 * answer: the alert exists and Discord was never asked, which is the default (A6).
 * @param {{ status: string, error: string | null } | undefined} delivery
 * @returns {HTMLElement}
 */
function deliveryCell(delivery) {
  if (delivery === undefined || delivery === null) return el("span", "hint", "—");
  if (delivery.status === "sent") return el("span", "hint", "Sent to Discord");
  if (delivery.status === "failed") {
    const cell = el("span", "hint", "Discord failed");
    if (delivery.error !== null) cell.setAttribute("title", delivery.error);
    return cell;
  }
  return el("span", "hint", "Dashboard only");
}

/**
 * The one note under the table about where an alert can also go, including the sentence D22
 * requires about what a message reveals to a shared channel.
 * @param {any} pending
 * @returns {HTMLElement}
 */
function deliveryCard(pending) {
  const card = el("section", "card");
  card.appendChild(el("h2", undefined, "Where alerts go"));
  card.appendChild(
    el(
      "p",
      "hint",
      "Every alert appears on this page, whether or not Discord is on. Discord messages are optional and off " +
        "by default; they are switched on in Settings. Messages name the repository and the pull request, so " +
        "choose the channel with that in mind.",
    ),
  );
  if (typeof pending.note === "string") card.appendChild(el("p", "hint", pending.note));
  return card;
}

/**
 * Mark every unseen alert read. The route marks one at a time and is safe to repeat, so this
 * is a plain sequence rather than a second bulk route the spec does not have.
 * @param {string[]} ids
 * @param {AlertsCtx} ctx
 * @returns {Promise<void>}
 */
async function markAllSeen(ids, ctx) {
  try {
    for (const id of ids) await api.markAlertSeen(id);
    toast(ids.length === 1 ? "Alert marked as read." : "All alerts marked as read.");
    ctx.reload();
  } catch (error) {
    toast(error instanceof Error ? error.message : "That did not go through.");
  }
}
