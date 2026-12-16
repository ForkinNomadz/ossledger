// @ts-check
/**
 * The pieces every page shares: the page header, the tiles, the tabs, the pull-request
 * link, the action buttons and the paging row.
 *
 * All wording comes from the reference (design/reference/structure.js) and all values come
 * from the API - these builders only lay them out.
 */

import { buttonOf, el, figure } from "../dom.js";
import { href, PR_TABS } from "../router.js";
import { slideMarker } from "../effects.js";
import { toast } from "../chrome.js";

/**
 * @param {string} title
 * @param {string} subtitle
 * @param {HTMLElement[]} [extras]  controls that belong in the header (Sync now)
 * @returns {HTMLElement}
 */
export function pageHeader(title, subtitle, extras = []) {
  const header = el("header", "ph");
  header.appendChild(el("h1", undefined, title));
  const line = el("p");
  line.appendChild(document.createTextNode(subtitle));
  for (const extra of extras) line.appendChild(extra);
  header.appendChild(line);
  return header;
}

/**
 * @param {any[]} tiles  the API's tile objects
 * @returns {HTMLElement}
 */
export function tileRow(tiles) {
  const row = el("div", "tiles");
  for (const tile of tiles) {
    const link = el("a", "tile");
    link.setAttribute("href", tile.href);
    link.appendChild(el("span", "t-l", tile.label));
    link.appendChild(figure("span", "t-v", `tile.${tile.key}`, String(tile.display)));
    link.appendChild(el("span", "t-n", tile.note));
    row.appendChild(link);
  }
  return row;
}

/**
 * The five group tabs, each with its count from the API.
 * @param {string} current
 * @param {Record<string, number>} counts
 * @param {Record<string, string>} display
 * @returns {HTMLElement}
 */
export function tabRow(current, counts, display) {
  const tabs = el("nav", "tabs");
  tabs.setAttribute("aria-label", "Views");
  for (const tab of PR_TABS) {
    const link = el("a");
    link.setAttribute("href", href("prs", tab.key));
    if (tab.key === current) link.setAttribute("aria-current", "page");
    link.appendChild(document.createTextNode(tab.label));
    const count = el("span", undefined, display[tab.key] ?? String(counts[tab.key] ?? 0));
    count.setAttribute("data-count-for", tab.key);
    link.appendChild(count);
    tabs.appendChild(link);
  }
  return tabs;
}

/**
 * A pull-request title and its repository line: a button that opens the drawer. The title
 * is text, and the same text goes into the title attribute.
 * @param {{ id: string, title: string, repo: string, number: number }} pr
 * @param {(id: string) => void} onOpen
 * @returns {HTMLElement}
 */
export function prLink(pr, onOpen) {
  const button = /** @type {HTMLButtonElement} */ (el("button", "pr"));
  button.type = "button";
  button.setAttribute("data-open", pr.id);
  button.setAttribute("title", pr.title);
  button.appendChild(el("b", undefined, pr.title));
  button.appendChild(el("span", undefined, `${pr.repo} #${pr.number}`));
  button.addEventListener("click", () => onOpen(pr.id));
  return button;
}

/**
 * @typedef {object} ActionHandlers
 * @property {(id: string) => void} handle
 * @property {(id: string) => void} snooze
 * @property {(id: string) => void} restore
 * @property {(id: string) => void} followUp
 */

/**
 * The action cell for one row. Which buttons appear is decided by the group the server put
 * the row in, so the cell cannot offer an action the row does not support.
 * @param {{ id: string }} pr
 * @param {{ handle: boolean, followUp: boolean, restore: boolean, snooze: boolean }} capabilities
 * @param {ActionHandlers} handlers
 * @returns {HTMLElement}
 */
export function actionCell(pr, capabilities, handlers) {
  const cell = el("td", "a");
  /** @param {string} label @param {() => void} run */
  const add = (label, run) => {
    const button = /** @type {HTMLButtonElement} */ (el("button", undefined, label));
    button.type = "button";
    button.addEventListener("click", run);
    cell.appendChild(button);
  };

  if (capabilities.handle) add("Mark as handled", () => handlers.handle(pr.id));
  if (capabilities.followUp) add("Draft a follow-up", () => handlers.followUp(pr.id));
  if (capabilities.restore) add("Bring back", () => handlers.restore(pr.id));
  if (capabilities.snooze) add("Snooze 3 days", () => handlers.snooze(pr.id));
  return cell;
}

/**
 * "Showing 25 of 41" and the Show 25 more button, both from the API's own counts.
 * @param {{ more_label: string | null, shown_note: string | null }} page
 * @param {() => void} onMore
 * @returns {HTMLElement | null}
 */
export function pagingRow(page, onMore) {
  if (page.more_label === null && page.shown_note === null) return null;
  const row = el("p", "more");
  if (page.more_label !== null) {
    const button = /** @type {HTMLButtonElement} */ (el("button", undefined, page.more_label));
    button.type = "button";
    button.addEventListener("click", onMore);
    row.appendChild(button);
  }
  if (page.shown_note !== null) row.appendChild(el("span", "hint", page.shown_note));
  return row;
}

export { slideMarker };

/**
 * Ask once, in the page. The button is replaced by the question, so an accidental second
 * click cannot delete anything.
 * @param {HTMLElement} container
 * @param {string} question
 * @param {string} confirmLabel
 * @param {() => Promise<void>} run
 */
export function confirmBox(container, question, confirmLabel, run) {
  const existing = container.querySelector(".confirm");
  if (existing !== null) existing.remove();

  const box = el("div", "confirm");
  box.appendChild(el("span", undefined, question));
  const yes = buttonOf(confirmLabel);
  yes.addEventListener("click", async () => {
    box.remove();
    try {
      await run();
    } catch (error) {
      toast(error instanceof Error ? error.message : "That did not go through.");
    }
  });
  const no = buttonOf("Cancel");
  no.addEventListener("click", () => box.remove());
  box.appendChild(yes);
  box.appendChild(no);
  container.appendChild(box);
}
