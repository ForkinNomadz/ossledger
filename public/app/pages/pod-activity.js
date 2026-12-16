// @ts-check
/**
 * The Activity tab (FEAT-AML, A1-A5): the four counts and the fortnight, the board by member,
 * and the timeline - the owner's pick of direction A with the "What happened, newest first"
 * timeline in place of "Merged lately".
 *
 * Two rules shape the code:
 *  - filters and paging replace only their part (the lanes or the timeline body); the counts,
 *    the fortnight chart and the cards are built once per visit and never rebuilt on a click;
 *  - the timeline is a server read per page: 25 events a page with a cursor, so page 10 costs
 *    the same as page 1, and the last page of 90 days says so.
 */

import { append, buttonOf, clear, el } from "../dom.js";
import { api } from "../api.js";
import { observeCharts } from "../effects.js";
import { plainReason } from "../errors.js";
import { foldRuns } from "./pod-aml-logic.js";
import {
  clock,
  dayKey,
  dropdown,
  fmtLong,
  memberColors,
  nobodySharing,
  paintMember,
  projectChip,
  projectColor,
  segmented,
  whoChip,
} from "./pod-aml-ui.js";

const GROUPS = /** @type {[string, string][]} */ ([
  ["work", "Pull requests"],
  ["pod", "Pod reviews"],
  ["claims", "Claims"],
  ["turns", "Rotation"],
]);

const MOVE = /** @type {Record<string, [string, string]>} */ ({
  waiting: ["Waiting on maintainers", "waiting"],
  review: ["In review", "review"],
  your_move: ["Author's move", "author"],
});

const KINDS = /** @type {Record<string, { icon: string, tone: string }>} */ ({
  merged: { icon: "✓", tone: "merged" },
  opened: { icon: "+", tone: "open" },
  review: { icon: "◎", tone: "review" },
  changes: { icon: "↺", tone: "changes" },
  claim: { icon: "⚑", tone: "claim" },
  turn: { icon: "⟳", tone: "turn" },
  podreview: { icon: "★", tone: "podreview" },
  closed: { icon: "×", tone: "closed" },
});

const FOLD_VERB = /** @type {Record<string, string>} */ ({
  opened: "opened",
  merged: "had merged",
  closed: "closed",
  changes: "was asked for changes on",
  review: "received reviews on",
  claim: "claimed",
  turn: "took turns on",
  podreview: "finished pod reviews of",
});

/**
 * @param {any} event
 * @returns {string}
 */
function verbOf(event) {
  if (event.kind === "merged") return event.own_repo ? "merged, in their own repo" : "got merged";
  if (event.kind === "opened") return "opened";
  if (event.kind === "closed") return "closed without merging";
  if (event.kind === "changes") return "was asked for changes on";
  if (event.kind === "review") return "received a review on";
  if (event.kind === "claim") return "claimed";
  if (event.kind === "turn") return "took a rotation turn on";
  if (event.kind === "podreview") return "finished a pod review of";
  return event.kind;
}

/**
 * The Activity tab.
 * @param {any} pod
 * @param {any} initial the /activity answer when the page already read it, or null (reads itself)
 * @param {{ reload?: () => void }} ctx
 * @param {string} [initialMember]
 * @returns {HTMLElement}
 */
export function activityTabView(pod, initial, ctx, initialMember = "") {
  const root = el("div", "aml aml-act");
  root.setAttribute("data-tour", "pod-activity");
  root.setAttribute("data-card", "activity");

  /** @type {any} */
  let data = initial ?? null;
  /** @type {any} */
  let page = null;
  const view = {
    project: "all",
    show: "all",
    kinds: new Set(GROUPS.map(([key]) => key)),
    member: "all",
    page: 0,
    cursors: /** @type {string[]} */ ([""]),
    open: /** @type {Set<string>} */ (new Set()),
  };
  /** @type {ReturnType<typeof memberColors>} */
  let colors = memberColors([]);
  /** @type {(repo: string) => number} */
  let slotFor = () => 0;
  let charted = false;

  const status = el("p", "aml-loading", "Reading the pod's activity…");
  status.setAttribute("role", "status");
  const body = el("div", "aml-body");
  append(root, [status, body]);

  /** @param {string} cursor */
  function queryFor(cursor) {
    return {
      before: cursor === "" ? undefined : cursor,
      kinds: view.kinds.size < GROUPS.length ? [...view.kinds].join(",") : undefined,
      member: view.member === "all" ? undefined : view.member,
      project: view.project === "all" ? undefined : view.project,
    };
  }

  /** @param {string} cursor */
  async function fetchPage(cursor) {
    return api.podActivityEvents(pod.id, queryFor(cursor));
  }

  /** @param {string} key @returns {string} */
  function dayLabel(key) {
    const today = dayKey(page?.now ?? new Date().toISOString());
    const yesterday = dayKey(new Date(Date.parse(page?.now ?? new Date().toISOString()) - 86_400_000).toISOString());
    if (key === today) return "Today";
    if (key === yesterday) return "Yesterday";
    return fmtLong(`${key}T12:00:00Z`);
  }

  /* ---- the counts and the fortnight ------------------------------------ */

  function nowCard() {
    const card = el("section", "card aml-now");
    const grid = el("div", "aml-now-grid");
    const counts = data.counts;
    const items = /** @type {[string, string, string, string][]} */ ([
      ["Open now", counts.open_now_display, "pull requests in flight", "open-now"],
      ["Waiting on maintainers", counts.waiting_display, "nothing for the pod to do", "waiting"],
      ["Author's move", counts.author_move_display, "changes asked, or a conflict", "author-move"],
      ["Merged, last 7 days", counts.merged_7d_display, "into any repository", "merged-7d"],
    ]);
    for (const [label, value, sub, fig] of items) {
      const cell = el("div", "aml-count");
      const figure = el("b", "aml-count-n", String(value));
      figure.setAttribute("data-fig", fig);
      append(cell, [el("span", "aml-cap", label), figure, el("span", "hint", sub)]);
      grid.appendChild(cell);
    }

    const fortnight = /** @type {{ label: string, opened: number, merged: number }[]} */ (data.fortnight ?? []);
    const max = Math.max(1, ...fortnight.map((day) => day.opened + day.merged));
    const fort = el("div", "aml-fort");
    fort.appendChild(el("span", "aml-cap", "The last 14 days"));
    const bars = el("div", "aml-fort-bars");
    bars.setAttribute("role", "img");
    bars.setAttribute("aria-label", fortnight.map((day) => `${day.label}: ${day.merged} merged, ${day.opened} opened`).join("; "));
    fortnight.forEach((day, index) => {
      const col = el("span", "aml-fort-col");
      col.style.setProperty("--i", String(index));
      col.setAttribute("title", `${day.label}: ${day.merged} merged, ${day.opened} opened`);
      const opened = el("i", "o");
      opened.style.height = `${(day.opened / max) * 100}%`;
      const merged = el("i", "m");
      merged.style.height = `${(day.merged / max) * 100}%`;
      append(col, [opened, merged]);
      bars.appendChild(col);
    });
    fort.appendChild(bars);
    const axis = el("div", "aml-fort-axis");
    append(axis, [
      el("span", undefined, fortnight[0]?.label ?? ""),
      el("span", undefined, fortnight[7]?.label ?? ""),
      el("span", undefined, "Today"),
    ]);
    fort.appendChild(axis);
    const legend = el("ul", "legend aml-legend");
    for (const [cls, text] of /** @type {[string, string][]} */ ([["m", "Merged"], ["o", "Opened"]])) {
      const li = el("li");
      append(li, [el("i", `aml-sw-${cls}`), document.createTextNode(text)]);
      legend.appendChild(li);
    }
    fort.appendChild(legend);
    append(card, [grid, fort]);
    return card;
  }

  /* ---- the board --------------------------------------------------------- */

  /** @param {any} card */
  function boardCardNode(card) {
    const node = el("article", `aml-card${card.stuck ? " stuck" : ""}`);
    node.dataset.key = card.id;
    node.style.setProperty("--pc", projectColor(slotFor(card.repo)));
    const top = el("div", "aml-card-top");
    append(top, [projectChip(card.repo, slotFor(card.repo)), el("span", "aml-num", `#${card.number}`)]);
    node.appendChild(top);
    node.appendChild(el("p", "aml-card-t", card.title));
    const foot = el("div", "aml-card-f");
    const [label, cls] = MOVE[card.move] ?? MOVE.waiting ?? ["Waiting on maintainers", "waiting"];
    append(foot, [
      el("span", `aml-move ${cls}`, label),
      el("span", card.stuck ? "aml-warn" : "hint", card.days_open_display),
    ]);
    node.appendChild(foot);
    return node;
  }

  function lanes() {
    const box = el("div", "aml-lanes");
    box.setAttribute("data-part", "lanes");
    for (const member of data.board.members) {
      const cards = member.cards.filter((/** @type {any} */ card) => {
        const byProject = view.project === "all" || card.repo === view.project;
        const byShow = view.show === "all" || (view.show === "stuck" ? card.stuck === true : card.move === "your_move");
        return byProject && byShow;
      });
      const lane = el("div", `aml-lane${member.you ? " me" : ""}`);
      lane.dataset.login = member.login;
      paintMember(lane, member.login, colors);
      const head = el("div", "aml-lane-h");
      append(head, [whoChip(member.login, member.you, colors), el("span", "aml-count-pill", String(cards.length))]);
      lane.appendChild(head);
      if (cards.length === 0) lane.appendChild(el("p", "hint aml-lane-empty", view.show === "all" ? "Nothing open" : "None"));
      for (const card of cards.slice(0, 5)) lane.appendChild(boardCardNode(card));
      if (cards.length > 5) lane.appendChild(el("p", "hint aml-more", `and ${cards.length - 5} more`));
      box.appendChild(lane);
    }
    return box;
  }

  function swapLanes() {
    const board = root.querySelector(".aml-board");
    if (!(board instanceof HTMLElement)) return;
    const old = board.querySelector('[data-part="lanes"]');
    if (old !== null) old.replaceWith(lanes());
  }

  function boardCard() {
    const card = el("section", "card aml-board");
    const head = el("div", "aml-board-h");
    head.appendChild(el("h2", undefined, "In flight, by member"));
    const tools = el("div", "aml-tools");
    tools.appendChild(
      dropdown(
        "Project",
        [{ value: "all", text: "All projects" }, ...(data.projects ?? []).map((/** @type {any} */ p) => ({ value: p.repo, text: p.repo, slot: p.slot }))],
        view.project,
        (value) => {
          view.project = value;
          swapLanes();
        },
      ),
    );
    tools.appendChild(
      segmented(
        [["all", "Everything"], ["stuck", "Stuck 14+ days"], ["author", "Author's move"]],
        view.show,
        (value) => {
          view.show = value;
          swapLanes();
        },
        "Show",
      ),
    );
    head.appendChild(tools);
    card.appendChild(head);
    card.appendChild(lanes());
    return card;
  }

  /* ---- the timeline ------------------------------------------------------ */

  /** @param {any} event @param {boolean} [inner] */
  function rowNode(event, inner = false) {
    const kind = KINDS[event.kind] ?? { icon: "·", tone: "open" };
    const li = el("li", `aml-ev t-${kind.tone}${inner ? " inner" : ""}`);
    li.dataset.key = event.id;
    const icon = el("span", "aml-ev-i", kind.icon);
    icon.setAttribute("aria-hidden", "true");
    const line = el("p", "aml-ev-line");
    append(line, [el("b", undefined, event.login), document.createTextNode(` ${verbOf(event)} `), el("span", "aml-ev-t", event.title)]);
    const meta = el("div", "aml-ev-meta");
    append(meta, [projectChip(event.repo, slotFor(event.repo)), el("span", "aml-num", `#${event.number}`)]);
    if (event.kind === "merged" && event.own_repo !== true) {
      const firstTry = event.first_time === true ? ` +${page.weights.first_time} first try` : "";
      meta.appendChild(el("span", "aml-pts", `+${page.weights.merged}${firstTry}`));
    }
    if (event.kind === "merged" && event.own_repo === true) meta.appendChild(el("span", "hint", "not scored"));
    meta.appendChild(el("span", "hint aml-time", event.clock_display));
    append(li, [icon, whoChip(event.login, false, colors), line, meta]);
    return li;
  }

  /** @param {any[]} run */
  function foldedNode(run) {
    const event = run[0];
    const key = `${event.login}-${event.kind}-${event.repo}-${event.at}`;
    const open = view.open.has(key);
    const kind = KINDS[event.kind] ?? { icon: "·", tone: "open" };
    const li = el("li", `aml-ev aml-fold t-${kind.tone}${open ? " open" : ""}`);
    li.dataset.n = String(run.length);
    li.dataset.key = key;
    const button = buttonOf("", "aml-fold-b");
    button.setAttribute("aria-expanded", String(open));
    const icon = el("span", "aml-ev-i", kind.icon);
    icon.setAttribute("aria-hidden", "true");
    const line = el("p", "aml-ev-line");
    append(line, [
      el("b", undefined, event.login),
      document.createTextNode(` ${FOLD_VERB[event.kind] ?? event.kind} `),
      el("b", undefined, `${run.length} pull requests`),
    ]);
    const meta = el("div", "aml-ev-meta");
    const oldest = run[run.length - 1];
    append(meta, [
      projectChip(event.repo, slotFor(event.repo)),
      el("span", "hint aml-time", `${clock(oldest?.at ?? event.at)}–${clock(event.at)}`),
      el("span", "aml-chev"),
    ]);
    append(button, [icon, whoChip(event.login, false, colors), line, meta]);
    button.addEventListener("click", () => {
      if (open) view.open.delete(key);
      else view.open.add(key);
      li.replaceWith(foldedNode(run));
    });
    li.appendChild(button);
    if (open) {
      const inner = el("ul", "aml-events aml-inner");
      for (const item of run) inner.appendChild(rowNode(item, true));
      li.appendChild(inner);
    }
    return li;
  }

  /** @param {unknown} error @param {() => void} retry @returns {HTMLElement} */
  function timelineFailure(error, retry) {
    const box = el("div", "aml-tl-body aml-fail");
    box.setAttribute("data-part", "tl-body");
    append(box, [el("h3", undefined, "The timeline could not be read"), el("p", "hint", plainReason(error))]);
    const button = buttonOf("Retry", "primary");
    button.addEventListener("click", retry);
    box.appendChild(button);
    return box;
  }

  function timelineBody() {
    const box = el("div", "aml-tl-body");
    box.setAttribute("data-part", "tl-body");
    if (page === null) return box;
    const events = /** @type {any[]} */ (page.events ?? []);
    if (events.length === 0) {
      const filtersOn = view.kinds.size < GROUPS.length || view.member !== "all" || view.project !== "all";
      const blank = el("div", "aml-empty");
      if (filtersOn) {
        append(blank, [el("b", undefined, "Nothing matches"), el("p", undefined, "Try another member, project or kind.")]);
      } else {
        append(blank, [
          el("b", undefined, "Nothing has happened yet"),
          el("p", undefined, "When members who share open, merge or review pull requests, claim tasks or take rotation turns, it appears here, newest first."),
        ]);
      }
      box.appendChild(blank);
      return box;
    }

    const pageSize = Number(page.page_size ?? 25);
    const pages = Math.max(1, Math.ceil(Number(page.total ?? events.length) / pageSize));
    const current = view.page;
    const newest = events[0];
    const oldest = events[events.length - 1];
    const top = el("p", "aml-pg-top hint");
    append(top, [el("b", undefined, `Page ${current + 1} of ${pages}`), document.createTextNode(` · ${fmtLong(oldest.at)} to ${fmtLong(newest.at)}`)]);
    box.appendChild(top);

    const byDay = new Map();
    for (const event of events) {
      const key = String(event.day ?? dayKey(event.at));
      const list = byDay.get(key) ?? [];
      list.push(event);
      byDay.set(key, list);
    }
    const days = el("div", "aml-days");
    for (const [key, list] of byDay) {
      const section = el("section", "aml-day");
      const head = el("h3", "aml-day-h");
      append(head, [el("span", undefined, dayLabel(key)), el("span", "hint", `${list.length} on this page`)]);
      section.appendChild(head);
      const ul = el("ul", "aml-events");
      for (const run of foldRuns(list)) ul.appendChild(run.length > 1 ? foldedNode(run) : rowNode(run[0]));
      section.appendChild(ul);
      days.appendChild(section);
    }
    box.appendChild(days);

    if (page.has_more !== true) {
      box.appendChild(
        el("p", "hint aml-end", "That is everything from the last 90 days. Each member's Stats page has their full history."),
      );
    }

    const pager = el("nav", "aml-pager");
    pager.setAttribute("aria-label", "Timeline pages");
    const newer = buttonOf("← Newer", "aml-pg");
    newer.dataset.act = "newer";
    newer.disabled = current === 0;
    newer.addEventListener("click", () => void goNewer());
    const older = buttonOf("Older →", "aml-pg");
    older.dataset.act = "older";
    older.disabled = page.has_more !== true;
    older.addEventListener("click", () => void goOlder());
    const where = el("span", "aml-pg-where");
    append(where, [
      el("b", undefined, `Page ${current + 1} of ${pages}`),
      el("span", "hint", `${fmtLong(oldest.at)} to ${fmtLong(newest.at)} · ${page.total_display} events in ${page.window_days} days`),
    ]);
    append(pager, [newer, where, older]);
    box.appendChild(pager);
    return box;
  }

  function swapTimeline() {
    const card = root.querySelector(".aml-feed");
    const old = card?.querySelector('[data-part="tl-body"]');
    if (old !== null && old !== undefined) old.replaceWith(timelineBody());
  }

  /** @param {unknown} error @param {() => void} retry */
  function swapTimelineFailure(error, retry) {
    const card = root.querySelector(".aml-feed");
    const old = card?.querySelector('[data-part="tl-body"]');
    if (old !== null && old !== undefined) old.replaceWith(timelineFailure(error, retry));
  }

  // Every timeline read (a filter, a page step) takes a ticket: only the newest read's answer is
  // drawn, so a slow earlier read can never paint over a newer filter or page.
  let readSeq = 0;

  /** @param {string} cursor @param {number} pageIndex */
  async function loadPage(cursor, pageIndex) {
    readSeq += 1;
    const seq = readSeq;
    try {
      const next = await fetchPage(cursor);
      if (seq !== readSeq) return;
      page = next;
      view.page = pageIndex;
      swapTimeline();
      const card = root.querySelector(".aml-feed");
      if (card instanceof HTMLElement) {
        card.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
      }
    } catch (error) {
      if (seq !== readSeq) return;
      swapTimelineFailure(error, () => void loadPage(cursor, pageIndex));
    }
  }

  async function goOlder() {
    if (page === null || page.has_more !== true || typeof page.next_before !== "string") return;
    const cursor = page.next_before;
    view.cursors[view.page + 1] = cursor;
    await loadPage(cursor, view.page + 1);
  }

  async function goNewer() {
    if (view.page === 0) return;
    const target = view.page - 1;
    await loadPage(view.cursors[target] ?? "", target);
  }

  async function filterChanged() {
    readSeq += 1;
    const seq = readSeq;
    view.page = 0;
    view.cursors = [""];
    try {
      const next = await fetchPage("");
      if (seq !== readSeq) return;
      page = next;
      swapTimeline();
    } catch (error) {
      if (seq !== readSeq) return;
      swapTimelineFailure(error, () => void filterChanged());
    }
  }
  function timelineCard() {
    const card = el("section", "card aml-feed");
    const head = el("div", "aml-board-h");
    const titleBox = el("div");
    append(titleBox, [
      el("h2", undefined, "What happened, newest first"),
      el("p", "hint aml-sub", "25 at a time, as far back as 90 days."),
    ]);
    head.appendChild(titleBox);

    const tools = el("div", "aml-tools");
    const chips = el("div", "aml-chips");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", "Show");
    for (const [key, label] of GROUPS) {
      const chip = buttonOf(label, `aml-chip k-${key}`);
      chip.dataset.group = key;
      chip.setAttribute("aria-pressed", String(view.kinds.has(key)));
      chip.addEventListener("click", () => {
        if (view.kinds.has(key) && view.kinds.size > 1) view.kinds.delete(key);
        else view.kinds.add(key);
        chips.querySelectorAll(".aml-chip").forEach((node) => {
          const button = /** @type {HTMLElement} */ (node);
          button.setAttribute("aria-pressed", String(view.kinds.has(button.dataset.group ?? "")));
        });
        void filterChanged();
      });
      chips.appendChild(chip);
    }
    tools.appendChild(chips);
    tools.appendChild(
      dropdown(
        "Member",
        [{ value: "all", text: "Everyone" }, ...(data.members_order ?? []).map((/** @type {string} */ login) => ({ value: login, text: login }))],
        view.member,
        (value) => {
          view.member = value;
          void filterChanged();
        },
      ),
    );
    tools.appendChild(
      dropdown(
        "Project",
        [{ value: "all", text: "All projects" }, ...(data.projects ?? []).map((/** @type {any} */ p) => ({ value: p.repo, text: p.repo, slot: p.slot }))],
        view.project,
        (value) => {
          view.project = value;
          void filterChanged();
        },
      ),
    );
    head.appendChild(tools);
    card.appendChild(head);
    card.appendChild(timelineBody());
    return card;
  }

  /* ---- the read and the page --------------------------------------------- */

  function emptyPod() {
    const card = el("section", "card aml-empty");
    append(card, [
      el("h2", undefined, "Nothing has happened yet"),
      el("p", "hint", "When members who share open, merge or review pull requests, claim tasks or take rotation turns, it appears here, newest first."),
    ]);
    if (Number(data.members_sharing ?? 0) === 0) card.appendChild(nobodySharing(pod, ctx, false));
    const link = el("a", "hint", "Open Members to share this pod's activity");
    link.setAttribute("href", `#/pods/members?pod=${pod.id}`);
    card.appendChild(link);
    return card;
  }

  function render() {
    clear(body);
    colors = memberColors(/** @type {string[]} */ (data.members_order ?? []));
    const slots = new Map(/** @type {{ repo: string, slot: number }[]} */ (data.projects ?? []).map((project) => [project.repo, project.slot]));
    slotFor = (/** @type {string} */ repo) => slots.get(repo) ?? 0;
    root.setAttribute("data-card", "activity");
    if (Number(data.members_sharing ?? 0) === 0) {
      body.appendChild(emptyPod());
    } else {
      append(body, [nowCard(), boardCard(), timelineCard()]);
    }
    if (!charted) {
      charted = true;
      const main = /** @type {HTMLElement | null} */ (document.getElementById("main"));
      if (main !== null) observeCharts(main, main);
      setTimeout(() => root.setAttribute("data-settled", ""), 1600);
    }
  }

  /** @param {unknown} error */
  function fail(error) {
    clear(body);
    const card = el("section", "card aml-fail");
    card.appendChild(el("h2", undefined, "The pod's activity could not be read"));
    card.appendChild(el("p", "hint", plainReason(error)));
    const retry = buttonOf("Retry", "primary");
    retry.addEventListener("click", () => void start());
    card.appendChild(retry);
    body.appendChild(card);
  }

  async function start() {
    clear(body);
    if (!root.contains(status)) root.insertBefore(status, body);
    status.textContent = "Reading the pod's activity…";
    const needActivity = data === null;
    try {
      if (needActivity) {
        data = await api.podActivity(pod.id);
      }
      if (initialMember !== "" && Array.isArray(data.members_order) && data.members_order.includes(initialMember)) {
        view.member = initialMember;
      }
      page = await fetchPage("");
      status.remove();
      render();
    } catch (error) {
      status.remove();
      fail(error);
    }
  }

  void start();
  return root;
}
