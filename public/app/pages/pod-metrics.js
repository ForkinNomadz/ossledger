// @ts-check
/**
 * The Metrics tab (FEAT-AML, M1-M4): the pod line with a period, the compare chart, and one
 * card per sharing member. The owner's pick of direction B.
 *
 * Every figure is the server's (including the twelve weekly counts and the medians); the page
 * draws it and does no arithmetic. A period change, a compare measure or a new sort updates the
 * nodes that changed in place: the cards are built once per visit and the sparklines never
 * replay.
 */

import { append, buttonOf, clear, el } from "../dom.js";
import { api } from "../api.js";
import { observeCharts } from "../effects.js";
import { plainReason } from "../errors.js";
import { compareNote, compareSort, compareValue } from "./pod-aml-logic.js";
import {
  dropdown,
  memberColors,
  nobodySharing,
  paintMember,
  projectChip,
  ring,
  segmented,
  sparkline,
  whoChip,
} from "./pod-aml-ui.js";

const MEASURES = /** @type {[string, string][]} */ ([
  ["merged", "Merged"],
  ["opened", "Opened"],
  ["rate", "Merge rate"],
  ["median", "Time to merge"],
]);

const PERIODS = /** @type {{ value: string, text: string }[]} */ ([
  { value: "30", text: "Last 30 days" },
  { value: "90", text: "Last 90 days" },
  { value: "all", text: "All time" },
]);

const STATUSES = /** @type {[string, string, string][]} */ ([
  ["waiting", "Waiting on maintainers", "aml-st-wait"],
  ["review", "In review", "aml-st-rev"],
  ["your_move", "Their move", "aml-st-move"],
]);

/**
 * The Metrics tab.
 * @param {any} pod
 * @param {any} initial the /metrics answer when the page already read it, or null (reads itself)
 * @param {{ reload?: () => void }} ctx
 * @returns {HTMLElement}
 */
export function metricsTabView(pod, initial, ctx) {
  const root = el("div", "aml aml-metrics");
  root.setAttribute("data-card", "metrics");

  /** @type {any} */
  let data = initial ?? null;
  const view = { window: "30", measure: "merged" };
  /** @type {ReturnType<typeof memberColors>} */
  let colors = memberColors([]);
  let charted = false;

  const status = el("p", "aml-loading", "Reading the pod's figures…");
  status.setAttribute("role", "status");
  const body = el("div", "aml-body");
  append(root, [status, body]);

  /** @type {{ mergedEl: HTMLElement, openedEl: HTMLElement, openEl: HTMLElement, membersEl: HTMLElement } | null} */
  let podRefs = null;
  /** @type {Map<string, { li: HTMLElement, pos: HTMLElement, fill: HTMLElement, value: HTMLElement }>} */
  const barRefs = new Map();
  /** @type {HTMLOListElement | null} */
  let barsList = null;
  /** @type {HTMLElement | null} */
  let compareNoteNode = null;
  /** @type {Map<string, any>} */
  const cardRefs = new Map();
  /** @type {HTMLElement | null} */
  let cardsGrid = null;

  /** The window's figures: the answer for the chosen period. */
  function figures() {
    return data.windows[view.window];
  }

  /* ---- M1: the pod line ---------------------------------------------------- */

  function podCard() {
    const card = el("section", "card aml-podline");
    const head = el("div", "aml-board-h");
    const line = el("p", "aml-podsum");
    const merged = el("b");
    merged.setAttribute("data-fig", "pod-merged");
    const opened = el("b");
    opened.setAttribute("data-fig", "pod-opened");
    const open = el("b");
    open.setAttribute("data-fig", "pod-open");
    const members = el("b");
    members.setAttribute("data-fig", "pod-members");
    append(line, [
      merged,
      document.createTextNode(" merged, "),
      opened,
      document.createTextNode(" opened, "),
      open,
      document.createTextNode(" open now, across "),
      members,
      document.createTextNode(" members who share."),
    ]);
    head.appendChild(line);
    head.appendChild(
      dropdown("Period", PERIODS, view.window, (value) => {
        view.window = value;
        applyWindow();
      }),
    );
    card.appendChild(head);
    podRefs = { mergedEl: merged, openedEl: opened, openEl: open, membersEl: members };
    return card;
  }

  /* ---- M2: compare ---------------------------------------------------------- */

  /** @param {any} member @returns {string} */
  function compareDisplay(member) {
    if (view.measure === "opened") return String(member.opened_display ?? member.opened);
    if (view.measure === "rate") return String(member.rate_display ?? "–");
    if (view.measure === "median") return String(member.median_display ?? "–");
    return String(member.merged_display ?? member.merged);
  }

  function applyCompare() {
    if (barsList === null || compareNoteNode === null) return;
    const list = barsList;
    const members = /** @type {any[]} */ (figures().members ?? []);
    for (const member of members) {
      if (!barRefs.has(member.login)) {
        const li = el("li");
        li.dataset.key = `c-${member.login}`;
        const pos = el("span", "aml-cmp-pos");
        const track = el("span", "aml-cmp-track");
        const fill = el("i");
        track.appendChild(fill);
        const value = el("b");
        append(li, [pos, whoChip(member.login, member.you === true, colors), track, value]);
        barRefs.set(member.login, { li, pos, fill, value });
        list.appendChild(li);
      }
    }
    const sorted = compareSort(members, /** @type {"merged" | "opened" | "rate" | "median"} */ (view.measure));
    const values = sorted.map((member) => compareValue(member, /** @type {"merged" | "opened" | "rate" | "median"} */ (view.measure)));
    const max = Math.max(view.measure === "rate" ? 1 : 0.0001, ...values.map((value) => (value === null ? 0 : value)));
    sorted.forEach((member, index) => {
      const refs = barRefs.get(member.login);
      if (refs === undefined) return;
      refs.pos.textContent = String(index + 1);
      refs.li.classList.toggle("me", member.you === true);
      const value = compareValue(member, /** @type {"merged" | "opened" | "rate" | "median"} */ (view.measure));
      refs.fill.style.width = `${value === null ? 0 : Math.max(0, (value / max) * 100)}%`;
      refs.fill.style.background = colors.color(member.login);
      refs.value.textContent = compareDisplay(member);
      list.appendChild(refs.li);
    });
    compareNoteNode.textContent = compareNote(/** @type {"merged" | "opened" | "rate" | "median"} */ (view.measure));
  }

  function compareCard() {
    const card = el("section", "card aml-compare");
    const head = el("div", "aml-board-h");
    head.appendChild(el("h2", undefined, "Compare"));
    head.appendChild(
      segmented(MEASURES, view.measure, (value) => {
        view.measure = value;
        applyCompare();
      }, "Measure"),
    );
    card.appendChild(head);
    const box = el("div");
    box.dataset.part = "bars";
    barsList = /** @type {HTMLOListElement} */ (el("ol", "aml-cmp"));
    compareNoteNode = el("p", "hint");
    append(box, [barsList, compareNoteNode]);
    card.appendChild(box);
    return card;
  }

  /* ---- M3: a card per member ------------------------------------------------ */

  /** @param {HTMLElement} node @param {number | null} rate @param {string} text */
  function setRing(node, rate, text) {
    const value = node.querySelector(".aml-rate-v");
    if (value !== null) value.setAttribute("stroke-dasharray", `${((rate ?? 0) * 100).toFixed(1)} 100`);
    const label = node.querySelector("b");
    if (label !== null) label.textContent = text;
  }

  /** @param {any} member */
  function buildCard(member) {
    const card = el("article", `card aml-mcard${member.you === true ? " me" : ""}`);
    card.dataset.key = `mc-${member.login}`;
    paintMember(card, member.login, colors);
    card.appendChild(whoChip(member.login, member.you === true, colors));

    const top = el("div", "aml-mcard-top");
    const big = el("div", "aml-mcard-big");
    const bigValue = el("b");
    append(big, [bigValue, el("span", "hint", "merged")]);
    const sparkWrap = el("div", "aml-spark-w");
    const values = (data.weekly ?? []).map((/** @type {any} */ week) => Number(week.by?.[member.login] ?? 0));
    const spark = sparkline(values, colors.color(member.login), { w: 150, h: 40 });
    spark.setAttribute("title", "Merges per week, last 12 weeks");
    append(sparkWrap, [spark, el("span", "hint", "12 weeks")]);
    append(top, [big, sparkWrap]);
    card.appendChild(top);

    const stats = el("div", "aml-mcard-stats");
    const stat = (/** @type {string} */ label, /** @type {HTMLElement} */ node) => {
      const cell = el("div", "aml-st");
      append(cell, [el("span", "aml-cap", label), node]);
      stats.appendChild(cell);
      return cell;
    };
    const rateBox = el("div", "aml-rate-box");
    const ringNode = ring(null, "–");
    const rateSentence = el("span", "aml-rate-s");
    append(rateBox, [ringNode, rateSentence]);
    stat("Merge rate", rateBox);
    const medianValue = el("b", "aml-st-n", "–");
    stat("Median to merge", medianValue);
    const firstTry = el("b", "aml-st-n", "–");
    stat("First try", firstTry);
    card.appendChild(stats);

    const openBox = el("div", "aml-mcard-open");
    const openLabel = el("span", "aml-cap");
    const openBar = el("span", "stackbar aml-openbar");
    openBar.setAttribute("role", "img");
    const openNote = el("span", "hint");
    append(openBox, [openLabel, openBar, openNote]);
    card.appendChild(openBox);

    const projectsBox = el("div", "aml-mcard-proj");
    card.appendChild(projectsBox);

    const refs = {
      card,
      bigValue,
      ringNode,
      rateSentence,
      medianValue,
      firstTry,
      openLabel,
      openBar,
      openNote,
      projectsBox,
    };
    cardRefs.set(member.login, refs);
    return refs;
  }

  /** @param {any} refs @param {any} member @param {number} maxOpen */
  function updateCard(refs, member, maxOpen) {
    refs.bigValue.textContent = String(member.merged_display ?? member.merged);
    setRing(refs.ringNode, member.rate, String(member.rate_display ?? "–"));
    refs.rateSentence.textContent = `${member.rate_numerator} merged of ${member.rate_denominator} finished (merged or closed)`;
    refs.medianValue.textContent = String(member.median_display ?? "–");
    refs.firstTry.textContent = String(member.first_try_display ?? member.first_try);
    refs.openLabel.textContent = `${member.open_now_display ?? member.open_now} open`;
    refs.openBar.style.width = `${(Number(member.open_now ?? 0) / maxOpen) * 100}%`;
    refs.openBar.dataset.open = String(member.open_now ?? 0);
    refs.openBar.dataset.maxOpen = String(maxOpen);
    refs.openBar.replaceChildren();
    const breakdown = member.open_breakdown ?? {};
    const openTotal = Number(member.open_now ?? 0);
    const parts = [];
    for (const [key, label, cls] of STATUSES) {
      const count = Number(breakdown[key] ?? 0);
      if (count > 0 && openTotal > 0) {
        const slice = el("i", cls);
        slice.style.width = `${(count / openTotal) * 100}%`;
        slice.setAttribute("title", `${count} ${label.toLowerCase()}`);
        refs.openBar.appendChild(slice);
        parts.push(`${count} ${label.toLowerCase()}`);
      }
    }
    refs.openNote.textContent = openTotal === 0 ? "nothing open" : parts.join(" · ");
    refs.projectsBox.replaceChildren();
    const projects = /** @type {{ repo: string, slot: number }[]} */ (member.projects ?? []);
    for (const project of projects.slice(0, 4)) refs.projectsBox.appendChild(projectChip(project.repo, project.slot));
    if (projects.length > 0) {
      refs.projectsBox.appendChild(el("span", "hint", `${projects.length} project${projects.length === 1 ? "" : "s"}`));
    }
  }

  function cardsWrap() {
    const wrap = el("div", "aml-mcards-wrap");
    const key = el("ul", "legend aml-legend aml-status-key");
    key.appendChild(el("li", "aml-cap", "Open pull requests:"));
    for (const [, label, cls] of STATUSES) {
      const li = el("li");
      append(li, [el("i", cls), document.createTextNode(label)]);
      key.appendChild(li);
    }
    key.appendChild(el("li", "hint", "The bar's length is how many are open, against the member with the most."));
    wrap.appendChild(key);
    cardsGrid = el("div", "aml-mcards");
    wrap.appendChild(cardsGrid);
    return wrap;
  }

  function applyCards() {
    if (cardsGrid === null) return;
    const members = /** @type {any[]} */ (figures().members ?? []);
    const maxOpen = Math.max(1, ...members.map((member) => Number(member.open_now ?? 0)));
    for (const member of members.slice().sort((a, b) => Number(b.merged) - Number(a.merged) || String(a.login).localeCompare(String(b.login)))) {
      const refs = cardRefs.get(member.login) ?? buildCard(member);
      updateCard(refs, member, maxOpen);
      cardsGrid.appendChild(refs.card);
    }
  }

  function applyWindow() {
    if (podRefs === null) return;
    const window = figures();
    podRefs.mergedEl.textContent = String(window.pod.merged_display);
    podRefs.openedEl.textContent = String(window.pod.opened_display);
    podRefs.openEl.textContent = String(window.pod.open_now_display);
    podRefs.membersEl.textContent = String(window.pod.members_sharing_display);
    applyCompare();
    applyCards();
  }

  /* ---- the read and the page --------------------------------------------- */

  function render() {
    clear(body);
    colors = memberColors(/** @type {string[]} */ (data.members_order ?? []));
    if (Number(data.members_sharing ?? 0) === 0) {
      const card = el("section", "card aml-empty");
      append(card, [
        el("h2", undefined, "No figures yet"),
        el("p", "hint", "Each member who shares gets a card here once the sync has read their pull requests."),
      ]);
      const link = el("a", "hint", "Open Members to share this pod's activity");
      link.setAttribute("href", `#/pods/members?pod=${pod.id}`);
      if (Number(data.members_sharing ?? 0) === 0) card.appendChild(nobodySharing(pod, ctx, false));
      card.appendChild(link);
      body.appendChild(card);
    } else {
      append(body, [podCard(), compareCard(), cardsWrap()]);
      applyWindow();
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
    card.appendChild(el("h2", undefined, "The pod's figures could not be read"));
    card.appendChild(el("p", "hint", plainReason(error)));
    const retry = buttonOf("Retry", "primary");
    retry.addEventListener("click", () => void start());
    card.appendChild(retry);
    body.appendChild(card);
  }

  async function start() {
    clear(body);
    if (!root.contains(status)) root.insertBefore(status, body);
    status.textContent = "Reading the pod's figures…";
    try {
      if (data === null) data = await api.podMetrics(pod.id);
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
