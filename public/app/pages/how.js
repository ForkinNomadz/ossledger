// @ts-check
// How it works (A1, D27): tour picker, reader, Previous/Next, #/how/<topic> deep links.
// Static: draws only what howFacts.js gives it.

import { append, buttonOf, clear, el, text } from "../dom.js";
import { HOW_FACTS, HOW_GROUPS, HOW_ORDER, agentGuideLines, howTopic } from "../howFacts.js";
import { MCP_EXAMPLE_ORIGIN, mcpEndpoint } from "../mcpGuide.js";
import { parse } from "../router.js";
import { startTour } from "../tour.js";
import { TOURS } from "../tourSteps.js";
import { tourFinished } from "../tourState.js";
import { pageHeader } from "./common.js";

/** @typedef {{ reload: () => void }} HowCtx */

/** @returns {boolean} whether the reader has asked for reduced motion */
const motionOff = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * @param {string} title
 * @param {HTMLElement[]} children
 * @returns {HTMLElement}
 */
function block(title, children) {
  const box = el("div", "hw-block");
  box.appendChild(el("h3", "hw-sub", title));
  for (const child of children) box.appendChild(child);
  return box;
}

/**
 * @param {import("../howFacts.js").HowTopic} topic
 * @param {number} index
 * @param {string} endpoint
 * @returns {HTMLElement}
 */
function readerCard(topic, index, endpoint) {
  const f = HOW_FACTS;
  const card = el("article", "card hw-read hw-rich");
  card.setAttribute("data-part", "reader");
  card.setAttribute("data-topic", topic.id);
  card.setAttribute("aria-live", "polite");

  const group = HOW_GROUPS.find((entry) => entry.sections.includes(topic.id));
  const top = el("div", "hw-read-top");
  append(top, [el("span", "hw-eyebrow", group?.title ?? ""), el("span", "hint", `Topic ${index + 1} of ${HOW_ORDER.length}`)]);
  card.appendChild(top);

  const head = el("div", "hw-read-head");
  const h = el("h2", "hw-read-h");
  append(h, [el("span", "hw-ico big", topic.icon), text(topic.title)]);
  const go = el("a", "btn hw-go", `Go to ${topic.page.split(" · ").pop() ?? topic.page} →`);
  go.setAttribute("href", topic.href);
  go.setAttribute("title", topic.page);
  append(head, [h, go]);
  card.appendChild(head);

  card.appendChild(el("p", "hw-lead", topic.lead(f)));

  const chips = el("ul", "hw-facts tight");
  for (const [value, unit, label] of topic.facts(f)) {
    const li = el("li");
    const big = el("b", undefined, String(value));
    if (unit !== "") big.appendChild(el("small", undefined, ` ${unit}`));
    append(li, [big, el("span", undefined, label)]);
    chips.appendChild(li);
  }
  card.appendChild(block("Key numbers", [chips]));

  const steps = el("ol", "hw-steps");
  topic.steps(f).forEach(([title, body], n) => {
    const li = el("li");
    li.style.setProperty("--i", String(n));
    append(li, [el("span", "hw-step-n", String(n + 1)), el("b", undefined, title), el("p", undefined, body)]);
    steps.appendChild(li);
  });
  card.appendChild(block("How it works", [steps]));

  const example = topic.example(f);
  const ex = el("aside", "hw-example");
  append(ex, [el("span", "hw-ex-tag", "Example"), el("b", "hw-ex-t", example.title)]);
  const exLines = el("ol", "hw-ex-lines");
  for (const line of example.lines) exLines.appendChild(el("li", undefined, line));
  ex.appendChild(exLines);
  card.appendChild(ex);

  if (topic.id === "agent") {
    // H3: the agent topic keeps the connection guide (FEAT-MCP2, MCP2-7) inside its card.
    const guide = el("div", "agent-guide how-guide");
    guide.setAttribute("data-agent-guide", "");
    let list = null;
    for (const line of agentGuideLines(endpoint)) {
      const toolLine = /^[a-z0-9_]+ \((?:read|read and write)\): /.test(line);
      if (line.includes("\n") || line.startsWith("claude ")) {
        const pre = el("pre", "code guide-code");
        pre.textContent = line;
        guide.appendChild(pre);
      } else if (toolLine) {
        if (list === null) {
          list = el("ul", "guide-tool-list");
          guide.appendChild(list);
        }
        list.appendChild(el("li", undefined, line));
      } else {
        guide.appendChild(el("p", "hint", line));
      }
    }
    card.appendChild(block("Connect your agent", [guide]));
  }

  const knowList = el("ul", "hw-points");
  for (const line of topic.know(f)) knowList.appendChild(el("li", undefined, line));
  const faq = el("div", "hw-faq");
  faq.appendChild(el("h3", "hw-sub", "Questions people ask"));
  for (const [q, a] of topic.faq(f)) {
    const details = el("details", "hw-q");
    details.setAttribute("open", "");
    append(details, [el("summary", undefined, q), el("p", undefined, a)]);
    faq.appendChild(details);
  }
  const pair = el("div", "hw-pair");
  pair.appendChild(block("Good to know", [knowList]));
  pair.appendChild(faq);
  card.appendChild(pair);

  const foot = el("div", "hw-read-foot");
  const prevTopic = index > 0 ? howTopic(HOW_ORDER[index - 1] ?? "") : undefined;
  const nextTopic = index < HOW_ORDER.length - 1 ? howTopic(HOW_ORDER[index + 1] ?? "") : undefined;
  const prev = buttonOf(prevTopic === undefined ? "← Start" : `← ${prevTopic.title}`, "hw-prev");
  prev.disabled = index === 0;
  const next = buttonOf(nextTopic === undefined ? "End →" : `${nextTopic.title} →`, "hw-next");
  next.disabled = index === HOW_ORDER.length - 1;
  append(foot, [prev, next]);
  card.appendChild(foot);
  // The buttons find their callbacks once the card is on the page (see drawReader).
  prev.addEventListener("click", () => readerShow(HOW_ORDER[index - 1] ?? ""));
  next.addEventListener("click", () => readerShow(HOW_ORDER[index + 1] ?? ""));
  return card;
}

/** @type {{ root: HTMLElement | null, id: string, endpoint: string }} */
const state = { root: null, id: "prs", endpoint: "" };

/**
 * Show one topic in place: mark the index, swap the card, put the topic in the hash.
 * @param {string} id
 * @returns {void}
 */
function readerShow(id) {
  if (!HOW_ORDER.includes(id) || state.root === null) return;
  state.id = id;
  history.replaceState(null, "", `#/how/${id}`);
  for (const button of state.root.querySelectorAll(".hw-index-b")) {
    if (button.getAttribute("data-id") === id) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
  const old = state.root.querySelector('[data-part="reader"]');
  const card = readerCard(/** @type {any} */ (howTopic(id)), HOW_ORDER.indexOf(id), state.endpoint);
  if (old === null) return;
  if (!motionOff()) card.classList.add("hw-swap");
  old.replaceWith(card);
  if (window.innerWidth < 760) card.scrollIntoView({ behavior: motionOff() ? "auto" : "smooth", block: "start" });
}

/**
 * The picker: four cards, each starting its tour; a finished tour is marked.
 * @returns {HTMLElement}
 */
function tourPicker() {
  const box = el("section", "card hw-tours");
  box.setAttribute("aria-label", "Guided tours");
  box.setAttribute("data-tour-picker", "");
  const head = el("div", "hw-tours-h");
  append(head, [el("h2", undefined, "Take a tour"), el("p", "hint", "Short guided walks through the real screens. Pick one; each takes about a minute.")]);
  box.appendChild(head);
  const row = el("div", "hw-tour-row");
  TOURS.forEach((tour, i) => {
    const b = buttonOf("", "hw-tour");
    b.style.setProperty("--i", String(i));
    b.setAttribute("data-tour-start", tour.id);
    const finished = tourFinished(tour.id);
    if (finished) b.setAttribute("data-finished", "true");
    append(b, [
      el("span", "hw-tour-n", String(i + 1)),
      el("b", undefined, tour.title),
      el("span", "hint", tour.blurb),
      el("span", "hw-tour-steps", finished ? "Finished · Take again →" : `${tour.steps.length} steps · Start →`),
    ]);
    b.addEventListener("click", () => startTour(tour.id));
    row.appendChild(b);
  });
  box.appendChild(row);
  return box;
}

/**
 * The grouped, searchable index. Arrow keys move through the entries while focus is inside.
 * @returns {HTMLElement}
 */
function topicIndex() {
  const nav = el("nav", "card hw-index");
  nav.setAttribute("aria-label", "Topics");
  const search = /** @type {HTMLInputElement} */ (el("input"));
  search.type = "search";
  search.placeholder = "Search the rules…";
  search.setAttribute("aria-label", "Search the rules");
  nav.appendChild(search);
  const list = el("div", "hw-index-list");
  nav.appendChild(list);

  const drawList = () => {
    clear(list);
    const q = search.value.trim().toLowerCase();
    let shown = 0;
    for (const group of HOW_GROUPS) {
      const topics = group.sections
        .map((id) => howTopic(id))
        .filter((topic) => topic !== undefined)
        .filter((topic) => q === "" || `${topic.title} ${topic.lead(HOW_FACTS)} ${topic.steps(HOW_FACTS).map((s) => s.join(" ")).join(" ")}`.toLowerCase().includes(q));
      if (topics.length === 0) continue;
      list.appendChild(el("p", "hw-index-g", group.title));
      for (const topic of topics) {
        const b = buttonOf("", "hw-index-b");
        b.setAttribute("data-id", topic.id);
        if (topic.id === state.id) b.setAttribute("aria-current", "true");
        append(b, [el("span", "hw-ico", topic.icon), el("span", undefined, topic.title)]);
        b.addEventListener("click", () => readerShow(topic.id));
        list.appendChild(b);
        shown += 1;
      }
    }
    if (shown === 0) list.appendChild(el("p", "hint", "Nothing matches. Try another word, like \"claim\" or \"week\"."));
  };
  search.addEventListener("input", drawList);
  drawList();

  nav.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...nav.querySelectorAll(".hw-index-b")];
    const at = items.indexOf(/** @type {Element} */ (document.activeElement));
    if (at < 0) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(items.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)));
    const node = items[next];
    if (node instanceof HTMLElement) node.focus();
  });
  return nav;
}

/**
 * @param {any} _payload
 * @param {HowCtx} _ctx
 * @returns {HTMLElement[]}
 */
export function render(_payload, _ctx) {
  const endpoint = mcpEndpoint(typeof location === "undefined" ? MCP_EXAMPLE_ORIGIN : location.origin);
  const wanted = typeof location === "undefined" ? "" : parse(location.hash).tab;
  state.id = howTopic(wanted) !== undefined ? wanted : "prs";
  state.endpoint = endpoint;

  const wrap = el("div", "hw-body");
  wrap.setAttribute("data-card", "how");
  wrap.appendChild(tourPicker());

  const reader = el("div", "hw-reader");
  reader.appendChild(topicIndex());
  reader.appendChild(readerCard(/** @type {any} */ (howTopic(state.id)), HOW_ORDER.indexOf(state.id), endpoint));
  wrap.appendChild(reader);
  state.root = reader;
  // A deep link can open a topic whose index row is below the index's own fold: bring its
  // current row into view inside the index, so the reader can see where the topic sits.
  const current = reader.querySelector(".hw-index-b[aria-current]");
  if (current instanceof HTMLElement) current.scrollIntoView({ block: "nearest" });

  return [
    pageHeader("How it works", "Every rule in OSSledger, in plain words, with the page it is about."),
    wrap,
  ];
}
