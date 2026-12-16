// @ts-check
/**
 * The shared pieces of the Activity, Metrics and Leaderboard tabs (FEAT-AML): the member colour
 * palette, dropdown and segmented controls, project chips, avatars, the sparkline and the ring.
 *
 * Colours: the six-colour set per look is in the theme files (`--m1`..`--m6`, from the approved
 * mock's pa.css). A member's colour is their slot in the pod's own member order; a seventh
 * member cycles back to the first hue and carries a pattern (a dashed chart line, a striped
 * avatar and card edge) so two members in the same hue are still told apart, and so on for each
 * further six.
 */

import { append, buttonOf, el } from "../dom.js";
import { api } from "../api.js";
import { toast } from "../chrome.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SVG_NS = "http://www.w3.org/2000/svg";

/** @param {string} iso */
export function parseIso(iso) {
  const at = Date.parse(String(iso));
  return Number.isNaN(at) ? null : new Date(at);
}

/** `2026-12-15T…` -> `Mon, 15 Dec` (UTC). @param {string} iso @returns {string} */
export function fmtLong(iso) {
  const date = parseIso(iso);
  if (date === null) return "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()] ?? "";
  return `${weekday}, ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()] ?? ""}`;
}

/** `2026-12-15T14:05:…` -> `14:05` (UTC). @param {string} iso @returns {string} */
export function clock(iso) {
  const date = parseIso(iso);
  if (date === null) return "";
  return date.toISOString().slice(11, 16);
}

/** `2026-12-15T…` -> `2026-12-15`. @param {string} iso @returns {string} */
export function dayKey(iso) {
  return String(iso).slice(0, 10);
}

/**
 * The fixed palette lookup for a pod's members, in the pod's own member order.
 * @param {string[]} order
 */
export function memberColors(order) {
  const index = new Map(order.map((login, at) => [login, at]));
  const slot = (/** @type {string} */ login) => ((index.get(login) ?? 0) % 6) + 1;
  return {
    /** The CSS colour for a member. @param {string} login @returns {string} */
    color: (login) => `var(--m${slot(login)})`,
    /** How many times the six-colour set has been cycled for this member. @param {string} login @returns {number} */
    cycle: (login) => Math.floor((index.get(login) ?? 0) / 6),
    /** The pattern that tells a cycled member from the one before them, or null on the first pass. @param {string} login @returns {string | null} */
    dash: (login) => {
      const turn = Math.floor((index.get(login) ?? 0) / 6);
      if (turn === 0) return null;
      if (turn === 1) return "5 3";
      if (turn === 2) return "2 3";
      return "9 3 2 3";
    },
  };
}

/**
 * Paint a node with a member's colour (and its cycle pattern, when the palette has wrapped).
 * @param {HTMLElement} node
 * @param {string} login
 * @param {ReturnType<typeof memberColors>} colors
 */
export function paintMember(node, login, colors) {
  node.style.setProperty("--mc", colors.color(login));
  const turn = colors.cycle(login);
  if (turn > 0) node.setAttribute("data-cycle", String(turn));
}

/**
 * A member's avatar: their initial in their own colour.
 * @param {string} login
 * @param {ReturnType<typeof memberColors>} colors
 * @returns {HTMLElement}
 */
export function avatar(login, colors) {
  const node = el("span", "aml-av", String(login).slice(0, 1).toUpperCase());
  node.style.background = colors.color(login);
  node.setAttribute("aria-hidden", "true");
  const turn = colors.cycle(login);
  if (turn > 0) node.setAttribute("data-cycle", String(turn));
  return node;
}

/**
 * A member chip: avatar and name, and the "you" hint when it is the viewer.
 * @param {string} login
 * @param {boolean} you
 * @param {ReturnType<typeof memberColors>} colors
 * @returns {HTMLElement}
 */
export function whoChip(login, you, colors) {
  const node = el("span", `aml-who${you ? " me" : ""}`);
  append(node, [avatar(login, colors), el("span", "aml-who-n", login)]);
  if (you) node.appendChild(el("span", "aml-you", "you"));
  return node;
}

/**
 * The FEAT-R project colour slot as a CSS custom property.
 * @param {number} slot
 * @returns {string}
 */
export function projectColor(slot) {
  return slot >= 1 && slot <= 5 ? `var(--project-${slot})` : "var(--line2)";
}

/**
 * A project chip with the project's own colour (the FEAT-R palette, by the pod's repo order).
 * @param {string} repo
 * @param {number} slot
 * @returns {HTMLElement}
 */
export function projectChip(repo, slot) {
  const node = el("span", `rev-proj aml-proj p${slot >= 1 && slot <= 5 ? slot : "none"}`);
  append(node, [el("i"), el("span", undefined, repo)]);
  return node;
}

/**
 * A labelled dropdown: a button that opens a list; arrows move, Enter picks, Escape closes.
 * @param {string} label
 * @param {{ value: string, text: string, slot?: number }[]} options
 * @param {string} value
 * @param {(value: string) => void} onPick
 * @returns {HTMLElement}
 */
export function dropdown(label, options, value, onPick) {
  const wrap = el("div", "aml-dd");
  const current = options.find((option) => option.value === value) ?? options[0];
  const btn = buttonOf("", "aml-dd-btn");
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  btn.appendChild(el("span", "aml-dd-lab", label));
  const shown = el("span", "aml-dd-val");
  if (current !== undefined && current.slot !== undefined) shown.appendChild(projectChip(current.text, current.slot));
  else shown.appendChild(document.createTextNode(current?.text ?? ""));
  btn.appendChild(shown);
  btn.appendChild(el("span", "aml-chev"));
  const list = el("ul", "aml-dd-list");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", label);
  list.hidden = true;
  for (const option of options) {
    const li = el("li", "aml-dd-opt");
    li.setAttribute("role", "option");
    li.tabIndex = -1;
    li.setAttribute("aria-selected", String(option.value === value));
    if (option.slot !== undefined) li.appendChild(projectChip(option.text, option.slot));
    else li.appendChild(el("span", undefined, option.text));
    li.addEventListener("click", () => {
      close();
      onPick(option.value);
    });
    li.addEventListener("keydown", (event) => {
      const items = /** @type {HTMLElement[]} */ ([...list.children]);
      const at = items.indexOf(li);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[Math.min(items.length - 1, at + 1)]?.focus();
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        items[Math.max(0, at - 1)]?.focus();
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        li.click();
      }
      if (event.key === "Escape") {
        close();
        btn.focus();
      }
    });
    list.appendChild(li);
  }
  const close = () => {
    list.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  };
  const open = () => {
    document.querySelectorAll(".aml-dd-list:not([hidden])").forEach((node) => {
      /** @type {HTMLElement} */ (node).hidden = true;
      /** @type {HTMLElement | null} */ (node.previousElementSibling)?.setAttribute("aria-expanded", "false");
    });
    list.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    const selected = list.querySelector('[aria-selected="true"]');
    /** @type {HTMLElement | null} */ (selected ?? list.firstElementChild)?.focus();
  };
  btn.addEventListener("click", () => (list.hidden ? open() : close()));
  btn.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      open();
    }
  });
  append(wrap, [btn, list]);
  return wrap;
}

if (typeof document !== "undefined") {
  document.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest(".aml-dd") !== null) return;
    document.querySelectorAll(".aml-dd-list:not([hidden])").forEach((node) => {
      /** @type {HTMLElement} */ (node).hidden = true;
      /** @type {HTMLElement | null} */ (node.previousElementSibling)?.setAttribute("aria-expanded", "false");
    });
  });
}

/**
 * A row of pressed buttons, one chosen at a time.
 * @param {[string, string][]} options
 * @param {string} value
 * @param {(value: string) => void} onPick
 * @param {string} [label]
 * @returns {HTMLElement}
 */
export function segmented(options, value, onPick, label) {
  const group = el("div", "aml-seg");
  group.setAttribute("role", "group");
  if (label !== undefined) group.setAttribute("aria-label", label);
  for (const [key, text] of options) {
    const button = buttonOf(text, "aml-seg-b");
    button.dataset.value = key;
    button.setAttribute("aria-pressed", String(value === key));
    button.addEventListener("click", () => {
      group.querySelectorAll(".aml-seg-b").forEach((node) => {
        /** @type {HTMLElement} */ (node).setAttribute("aria-pressed", String(/** @type {HTMLElement} */ (node).dataset.value === key));
      });
      onPick(key);
    });
    group.appendChild(button);
  }
  return group;
}

/**
 * An inline SVG sparkline (no innerHTML: every node is built with createElementNS).
 * @param {number[]} values
 * @param {string} color
 * @param {{ w?: number, h?: number }} [options]
 * @returns {SVGElement}
 */
export function sparkline(values, color, options = {}) {
  const w = options.w ?? 150;
  const h = options.h ?? 40;
  const max = Math.max(1, ...values);
  const step = values.length > 1 ? w / (values.length - 1) : w;
  /** @type {[number, number][]} */
  const points = values.map((value, index) => [index * step, h - 2 - (value / max) * (h - 4)]);
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.setAttribute("width", String(w));
  svg.setAttribute("height", String(h));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "aml-spark");
  const line = points.map((point, index) => `${index ? "L" : "M"}${point[0].toFixed(1)} ${point[1].toFixed(1)}`).join(" ");
  const area = document.createElementNS(SVG_NS, "path");
  area.setAttribute("d", `${line} L${w} ${h} L0 ${h} Z`);
  area.setAttribute("fill", color);
  area.setAttribute("opacity", "0.16");
  svg.appendChild(area);
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("class", "aml-spark-line");
  path.setAttribute("d", line);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", color);
  path.setAttribute("stroke-width", "2");
  path.setAttribute("pathLength", "1");
  svg.appendChild(path);
  const last = points[points.length - 1];
  if (last !== undefined) {
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", last[0].toFixed(1));
    dot.setAttribute("cy", last[1].toFixed(1));
    dot.setAttribute("r", "3");
    dot.setAttribute("fill", color);
    svg.appendChild(dot);
  }
  return svg;
}

/**
 * A filled ring for a ratio (0..1), or an empty ring when the member has no finished work.
 * @param {number | null} rate
 * @param {string} text
 * @param {number} [size]
 * @returns {HTMLElement}
 */
export function ring(rate, text, size = 46) {
  const wrap = el("span", "aml-rate");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 36 36");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  const track = document.createElementNS(SVG_NS, "circle");
  track.setAttribute("cx", "18");
  track.setAttribute("cy", "18");
  track.setAttribute("r", "15");
  track.setAttribute("fill", "none");
  track.setAttribute("stroke", "var(--line)");
  track.setAttribute("stroke-width", "4");
  svg.appendChild(track);
  const value = document.createElementNS(SVG_NS, "circle");
  value.setAttribute("class", "aml-rate-v");
  value.setAttribute("cx", "18");
  value.setAttribute("cy", "18");
  value.setAttribute("r", "15");
  value.setAttribute("fill", "none");
  value.setAttribute("stroke", "var(--merged)");
  value.setAttribute("stroke-width", "4");
  value.setAttribute("stroke-linecap", "round");
  value.setAttribute("pathLength", "100");
  value.setAttribute("stroke-dasharray", `${((rate ?? 0) * 100).toFixed(1)} 100`);
  value.setAttribute("transform", "rotate(-90 18 18)");
  svg.appendChild(value);
  append(wrap, [svg, el("b", undefined, text)]);
  return wrap;
}

/**
 * The empty state when nobody in the pod is sharing, with the one action that changes it for
 * the caller. Sharing is opt-in, so an empty pod is the normal first state rather than a
 * fault - the page says so and offers the switch instead of looking broken. Shared by the
 * Activity, Metrics and Leaderboard tabs (it used to live in pods.js).
 * @param {any} pod
 * @param {{ reload?: () => void }} ctx
 * @param {boolean} alreadySharing
 * @returns {HTMLElement}
 */
export function nobodySharing(pod, ctx, alreadySharing) {
  const box = el("div", "empty");
  box.appendChild(el("p", undefined, "Nobody is sharing yet."));
  box.appendChild(
    el(
      "p",
      "hint",
      alreadySharing
        ? "You are sharing, so your work appears as soon as you have some in the pod's repositories."
        : "A pod shows the work of the members who choose to share it. That choice is yours.",
    ),
  );
  if (!alreadySharing) {
    const button = buttonOf("Share my activity with this pod");
    button.addEventListener("click", async () => {
      try {
        await api.setPodSharing(pod.id, true);
        toast("You are sharing with this pod.");
        ctx.reload?.();
      } catch (error) {
        toast(error instanceof Error ? error.message : "That did not go through.");
      }
    });
    box.appendChild(button);
  }
  return box;
}

/**
 * A short ordinal for a place: 1st, 2nd, 3rd, 4th.
 * @param {number} value
 * @returns {string}
 */
export function ordinal(value) {
  const rest = value % 100;
  if (rest >= 11 && rest <= 13) return `${value}th`;
  const suffix = ({ 1: "st", 2: "nd", 3: "rd" })[value % 10] ?? "th";
  return `${value}${suffix}`;
}
