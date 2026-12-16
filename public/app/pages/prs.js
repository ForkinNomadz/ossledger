// @ts-check
/**
 * Pull requests: every pull request the member has sent, in the five groups the design
 * defines, with the filter, the sort, paging 25 at a time, and the drawer.
 *
 * The group, the counts, the ordering, the filter match and the page slice all arrive
 * from the API. This module renders the answer and asks for the next page; it never
 * sorts or counts anything itself.
 */

import { append, el, empty, figure, table } from "../dom.js";
import { actionCell, pageHeader, pagingRow, prLink, tabRow } from "./common.js";

/**
 * @typedef {{ openDetail: (id: string) => void, handlers: import("./common.js").ActionHandlers, sync: () => HTMLButtonElement, setFilter: (q: string) => void, setSort: (sort: string) => void, setLong: (on: boolean) => void, setOutcome: (outcome: string) => void, showMore: () => void }} PrsCtx
 */

/** The header cell for each group, exactly as the reference words it. */
const HEAD = {
  needs: ["Pull request", "Problem and next step", "Waiting", ""],
  waiting: ["Pull request", "Why", "Waiting", ""],
  own: ["Pull request", "Opened", "Last activity", ""],
  finished: ["Pull request", "Outcome", "Opened", ""],
  hidden: ["Pull request", "Hidden because", "Why", ""],
};

/**
 * @param {any} payload
 * @param {PrsCtx} ctx
 * @returns {HTMLElement[]}
 */
export function render(payload, ctx) {
  const children = [];

  children.push(
    pageHeader(
      "Pull requests",
      "Every pull request you have sent, grouped by what it is waiting for. " +
        "Click a title for its history and actions.",
      [ctx.sync()],
    ),
  );

  children.push(tabRow(payload.group, payload.counts, payload.counts_display));

  const card = el("section", "card");
  card.appendChild(el("p", "hint", payload.note));

  /* ---- the tools row ---- */
  const tools = el("div", "tools");

  const filter = /** @type {HTMLInputElement} */ (el("input"));
  filter.type = "search";
  filter.setAttribute("placeholder", "Filter by title, repo or number");
  filter.setAttribute("aria-label", "Filter pull requests");
  filter.value = payload.q;
  filter.setAttribute("data-filter", "");
  let typing = 0;
  filter.addEventListener("input", () => {
    window.clearTimeout(typing);
    typing = window.setTimeout(() => ctx.setFilter(filter.value), 220);
  });
  tools.appendChild(filter);

  const sortLabel = el("label");
  sortLabel.appendChild(document.createTextNode("Sort by "));
  const sort = el("select");
  sort.setAttribute("data-sort", "");
  for (const option of payload.sort_options) {
    const item = /** @type {HTMLOptionElement} */ (el("option", undefined, option.label));
    item.value = option.value;
    if (option.selected) item.selected = true;
    sort.appendChild(item);
  }
  sort.addEventListener("change", () => {
    const selected = /** @type {HTMLSelectElement} */ (sort);
    ctx.setSort(selected.value);
  });
  sortLabel.appendChild(sort);
  tools.appendChild(sortLabel);

  if (payload.group === "waiting") {
    const check = el("label", "check");
    const box = /** @type {HTMLInputElement} */ (el("input"));
    box.type = "checkbox";
    box.setAttribute("data-long", "");
    box.checked = payload.only_long;
    box.addEventListener("change", () => ctx.setLong(box.checked));
    check.appendChild(box);
    check.appendChild(
      document.createTextNode(` Only those waiting over ${payload.follow_up_days} days (${payload.long_total})`),
    );
    tools.appendChild(check);
  }

  if (payload.group === "finished") {
    const outcomeLabel = el("label");
    outcomeLabel.appendChild(document.createTextNode("Show "));
    const select = /** @type {HTMLSelectElement} */ (el("select"));
    select.setAttribute("data-fin", "");
    for (const option of [
      { value: "", label: "Merged and closed" },
      { value: "merged", label: `Merged only (${payload.outcome_counts.merged})` },
      { value: "closed", label: `Closed without merging only (${payload.outcome_counts.closed})` },
    ]) {
      const item = /** @type {HTMLOptionElement} */ (el("option", undefined, option.label));
      item.value = option.value;
      if (option.value === payload.outcome) item.selected = true;
      select.appendChild(item);
    }
    select.addEventListener("change", () => ctx.setOutcome(select.value));
    outcomeLabel.appendChild(select);
    tools.appendChild(outcomeLabel);
  }

  card.appendChild(tools);

  /* ---- the rows ---- */
  if (payload.rows.length === 0) {
    card.appendChild(empty(payload.empty ?? "Nothing here."));
  } else {
    const head = HEAD[/** @type {keyof typeof HEAD} */ (payload.group)] ?? HEAD.needs;
    const rows = payload.rows.map((/** @type {any} */ pr) => rowFor(pr, payload.group, ctx));
    card.appendChild(
      table(head, rows, {
        headClassName: head.map((label) => (label === "Waiting" || label === "Opened" || label === "Last activity" ? "r" : "")),
      }),
    );

    const paging = pagingRow(payload, ctx.showMore);
    if (paging !== null) card.appendChild(paging);
  }

  children.push(card);
  return children;
}

/**
 * @param {any} pr
 * @param {string} group
 * @param {PrsCtx} ctx
 * @returns {(string | Node | { node: Node, className?: string } | null)[]}
 */
function rowFor(pr, group, ctx) {
  const link = prLink(pr, ctx.openDetail);
  const capabilities = {
    handle: group === "needs",
    followUp: pr.draft !== null && pr.draft !== undefined && pr.draft.eligible === true,
    restore: group === "hidden",
    // A hidden pull request is brought back rather than snoozed again, so the row
    // offers one action per state instead of both.
    snooze: group !== "hidden" && pr.state === "open",
  };

  if (group === "needs") {
    return [
      link,
      { node: append(el("div"), [el("b", undefined, pr.reason), el("span", "hint blk", pr.next_step)]) },
      { node: figure("span", "", `prs.${pr.id}.waited`, pr.waited), className: "r" },
      actionCell(pr, capabilities, ctx.handlers),
    ];
  }
  if (group === "waiting") {
    return [
      link,
      { node: el("span", undefined, pr.reason) },
      { node: figure("span", "", `prs.${pr.id}.waited`, pr.waited), className: "r" },
      actionCell(pr, capabilities, ctx.handlers),
    ];
  }
  if (group === "own") {
    return [
      link,
      { node: el("span", undefined, pr.opened_ago), className: "r" },
      { node: el("span", undefined, pr.activity_ago), className: "r" },
      actionCell(pr, capabilities, ctx.handlers),
    ];
  }
  if (group === "hidden") {
    return [
      link,
      { node: el("span", undefined, hiddenReason(pr)) },
      { node: el("span", undefined, pr.reason ?? "") },
      actionCell(pr, capabilities, ctx.handlers),
    ];
  }
  return [
    link,
    { node: el("span", undefined, pr.outcome ?? "") },
    { node: el("span", undefined, pr.opened_ago), className: "r" },
    null,
  ];
}

/**
 * Why a row is under Hidden: the reference's two phrasings, from the stored mode.
 * @param {any} pr
 * @returns {string}
 */
function hiddenReason(pr) {
  if (pr.hide !== null && pr.hide !== undefined && pr.hide.mode === "snoozed") return "Snoozed for 3 days";
  return "Marked as handled";
}
