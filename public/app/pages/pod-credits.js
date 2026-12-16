// @ts-check
/**
 * The Credits tab (FEAT-CR, CR-1 to CR-8): where a member's credits came from, how they are worked
 * out, where the pod stands, their whole statement, and the last eight weeks.
 *
 * The owner's order is the page's order, and there is nothing else on it: your balance with its two
 * fold-outs, the pod, your statement (folded until you open it), then week by week.
 *
 * Two rules shape the code rather than only the copy:
 *  - every number and every sentence comes from the route, so the page cannot state a rule the
 *    server does not keep (CR-6);
 *  - a fold, a filter, an opened entry or a picked week replaces only the part that changed, and the
 *    pod card and the week chart are built once per visit (CR-8) - the same bug the owner reported on
 *    the Reviews tab.
 */

import { append, buttonOf, clear, el } from "../dom.js";
import { api } from "../api.js";
import { observeCharts } from "../effects.js";
import { plainReason } from "../errors.js";

/** @typedef {{ [key: string]: any }} Row */

/** The three ways to earn, in the order the server lists them. */
const SOURCES = /** @type {[string, string][]} */ ([
  ["tasks", "Tasks"],
  ["reviews", "Pod reviews"],
  ["turns", "Rotation turns"],
]);

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * `2026-12-14T…` as `14 Dec`, in UTC, the way every other date on this page is shown.
 * @param {string} iso
 * @returns {string}
 */
function shortDay(iso) {
  const date = new Date(String(iso));
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getUTCDate()} ${(MONTHS[date.getUTCMonth()] ?? "").slice(0, 3)}`;
}

/**
 * `2026-12-14T…` as `December 2026`, for the statement's month headings.
 * @param {string} iso
 * @returns {string}
 */
function monthOf(iso) {
  const date = new Date(String(iso));
  if (Number.isNaN(date.getTime())) return "";
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/**
 * `1st`, `2nd`, `3rd`, `4th` - the rank's own wording.
 * @param {number} n
 * @returns {string}
 */
function ordinal(n) {
  const rest = n % 100;
  if (rest >= 11 && rest <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" })[n % 10] ?? "th"}`;
}

/**
 * Count a figure up to its value. Off under reduced motion, and it never leaves the number it was
 * asked for: the tab's balance is the number the route answered, and this only draws it arriving.
 * @param {HTMLElement} node
 * @param {number} value
 */
function countUp(node, value) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    node.textContent = String(value);
    return;
  }
  const from = Number(node.textContent ?? "0") || 0;
  if (from === value) return;
  const started = performance.now();
  const step = () => {
    const elapsed = Math.min(1, (performance.now() - started) / 700);
    const eased = 1 - (1 - elapsed) * (1 - elapsed);
    node.textContent = String(Math.round(from + (value - from) * eased));
    if (elapsed < 1) requestAnimationFrame(step);
    else node.textContent = String(value);
  };
  requestAnimationFrame(step);
}

/**
 * A `<details>` fold-out, closed unless asked otherwise: one place for both of them.
 * @param {string} title
 * @param {(box: HTMLElement) => void} build
 * @returns {HTMLElement}
 */
function foldOut(title, build) {
  const details = el("details", "cr-fold");
  const summary = el("summary");
  summary.appendChild(el("span", "cr-fold-t", title));
  details.appendChild(summary);
  const body = el("div", "cr-fold-body");
  build(body);
  details.appendChild(body);
  return details;
}

/**
 * The Credits tab.
 * @param {any} pod
 * @param {any} credits the route's answer, or null when the tab reads for itself
 * @param {{ reload?: () => void }} ctx
 * @returns {HTMLElement}
 */
export function creditsView(pod, credits, ctx) {
  const root = el("div", "cr");
  root.setAttribute("data-card", "credits");

  /** @type {any} */
  let data = credits ?? null;
  const view = { open: false, show: "all", from: "all", week: 7, pick: "", opened: "" };

  const status = el("p", "cr-loading", "Reading your credits…");
  status.setAttribute("role", "status");
  root.appendChild(status);

  const body = el("div", "cr-body");
  root.appendChild(body);

  /** @type {HTMLElement | null} */
  let statementNode = null;

  /**
   * The working only (points and rounds), for a row that already shows the result beside it.
   * @param {Row} entry
   * @returns {HTMLElement}
   */
  const working = (entry) => {
    const box = el("span", "cr-work");
    if (entry.kind === "review") {
      box.appendChild(el("span", "cr-work-t", "pod review"));
      return box;
    }
    append(box, [
      el("span", "cr-work-t", `${entry.points} pts`),
      el("span", "cr-work-op", "−"),
      el("span", "cr-work-t", `${entry.rounds} round${Number(entry.rounds) === 1 ? "" : "s"}`),
    ]);
    return box;
  };

  /**
   * Why an entry earned nothing, in the server's own words.
   * @param {Row} entry
   * @returns {string}
   */
  const whyZero = (entry) => {
    const reasons = data?.rules?.never_counts ?? [];
    const found = reasons.find((/** @type {Row} */ reason) => reason.code === entry.reason);
    if (found !== undefined) return String(found.why);
    return `${entry.rounds} review rounds used up all ${entry.points} points.`;
  };

  /* ---- 1. your credits -------------------------------------------------- */

  /** @returns {HTMLElement} */
  const balanceCard = () => {
    const card = el("section", "card cr-bal");
    card.setAttribute("data-section", "balance");
    card.appendChild(el("h2", undefined, "Your credits"));

    const top = el("div", "cr-bal-top");
    const mine = el("div", "cr-bal-mine");
    mine.appendChild(el("span", "cr-cap", `Your credits in ${pod?.name ?? "this pod"}`));
    const row = el("div", "cr-bal-row");
    const big = el("b", "cr-big", "0");
    // The balance as a figure, like every other number the browser compares with the API. The
    // count-up animates textContent; data-count carries the settled value, as the other figures do.
    big.setAttribute("data-figure", "credits");
    big.setAttribute("data-count", String(data.balance));
    const thisWeek = Number(data.weekly[data.weekly.length - 1]?.earned ?? 0);
    const meta = el("div", "cr-bal-meta");
    append(meta, [
      el("span", "cr-delta", thisWeek > 0 ? `+${thisWeek} this week` : "Nothing new this week"),
      el("span", "hint", data.rank === null ? "share with the pod to be ranked" : `${ordinal(Number(data.rank.place))} of ${data.rank.of} in the pod`),
    ]);
    append(row, [big, meta]);
    mine.appendChild(row);
    mine.appendChild(el("p", "hint", "Credits are per pod. They start at zero, never go below it, and nothing is spent between members."));

    const split = el("div", "cr-split");
    split.appendChild(el("span", "cr-cap", "Where yours came from"));
    const total = Math.max(1, Number(data.balance));
    for (const [key, label] of SOURCES) {
      const value = Number(data.sources[key] ?? 0);
      const line = el("div", "cr-split-row");
      const bar = el("span", "cr-split-bar");
      const fill = el("i", `cr-src-${key}`);
      fill.style.width = `${Math.round((value / total) * 100)}%`;
      bar.appendChild(fill);
      append(line, [el("span", undefined, label), bar, el("b", undefined, String(value))]);
      split.appendChild(line);
    }
    const go = buttonOf("See your full statement ↓", "primary");
    go.setAttribute("data-act", "open-statement");
    go.addEventListener("click", () => {
      setStatement(true);
      statementNode?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    });
    split.appendChild(go);
    append(top, [mine, split]);
    card.appendChild(top);

    card.appendChild(
      foldOut("How each credit is worked out", (box) => {
        const strip = el("div", "cr-strip");
        append(strip, [
          el("span", "cr-chip cr-chip-task", `Task points (${data.rules.points_min}–${data.rules.points_max})`),
          el("span", "cr-op", "−"),
          el("span", "cr-chip", "Review rounds"),
          el("span", "cr-op", "="),
          el("span", "cr-chip cr-chip-result", "Credits (never below 0)"),
          el("span", "cr-or", "or"),
          el("span", "cr-chip cr-chip-result", `Pod review = ${data.rules.review_points}`),
        ]);
        box.appendChild(strip);
        box.appendChild(
          el(
            "p",
            "hint",
            "A task's points come from a points label on its issue, or a number the repository's owner sets. A review round is one round of changes a reviewer asked for.",
          ),
        );
        const ways = el("ul", "cr-ways");
        for (const [title, detail] of [
          ["A merged pull request", "in a pod repository you do not own: its task's points minus its review rounds."],
          [`A finished pod review: ${data.rules.review_points}`, "once per pull request, and never for your own request."],
          ["A rotation turn", "earns like any task when its pull request is merged."],
        ]) {
          const li = el("li");
          append(li, [el("b", undefined, String(title)), el("span", undefined, String(detail))]);
          ways.appendChild(li);
        }
        box.appendChild(ways);
        box.appendChild(workedExample());
      }),
    );

    card.appendChild(
      foldOut("What never counts", (box) => {
        box.appendChild(el("p", undefined, "These earn nothing. Each one still shows in your statement, with its reason."));
        const list = el("ul", "cr-never");
        for (const reason of data.rules.never_counts) {
          const li = el("li");
          append(li, [el("b", undefined, String(reason.label)), el("span", undefined, String(reason.why))]);
          list.appendChild(li);
        }
        box.appendChild(list);
      }),
    );

    countUp(/** @type {HTMLElement} */ (big), Number(data.balance));

    // The audit view is the pod owner's drill-down from this tab, not a seventh tab (A8): `#/pods/audit`
    // is a page the router knows, and the strip keeps showing Credits as current while it is open.
    if (data.role === "owner") {
      const link = el("a", "hint cr-audit", "Open the audit view");
      link.setAttribute("href", `#/pods/audit?pod=${pod.id}`);
      card.appendChild(link);
    }
    return card;
  };

  /** One of the viewer's entries, its sum in words, then drawn as bars. Replaced in place on a pick. */
  /** @returns {HTMLElement} */
  const workedExample = () => {
    const box = el("div", "cr-calc");
    const entries = /** @type {Row[]} */ (data.entries);
    if (entries.length === 0) {
      box.appendChild(el("p", "hint", "Your first entry will show its working here."));
      return box;
    }
    box.appendChild(el("p", "cr-cap", "Pick one of your entries to see its working"));
    const chips = el("div", "cr-calc-pick");
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", "Pick an entry");
    const chosen = entries.find((entry) => String(entry.id) === String(view.pick)) ?? entries[0];
    for (const entry of entries.slice(0, 8)) {
      const chip = buttonOf("", `cr-pick${Number(entry.earned) === 0 ? " zero" : ""}`);
      chip.dataset.id = String(entry.id);
      chip.setAttribute("aria-pressed", String(entry.id === chosen?.id));
      append(chip, [
        el("span", "cr-pick-repo", String(entry.repo)),
        el("span", undefined, `#${entry.number}`),
        el("b", undefined, Number(entry.earned) > 0 ? `+${entry.earned}` : "0"),
      ]);
      chip.addEventListener("click", () => {
        view.pick = String(entry.id);
        chips.querySelectorAll(".cr-pick").forEach((node) => {
          const button = /** @type {HTMLElement} */ (node);
          button.setAttribute("aria-pressed", String(button.dataset.id === String(entry.id)));
        });
        box.querySelector(".cr-calc-body")?.replaceWith(workedBody(entry));
      });
      chips.appendChild(chip);
    }
    box.appendChild(chips);
    if (chosen !== undefined) box.appendChild(workedBody(chosen));
    return box;
  };

  /**
   * @param {Row} entry
   * @returns {HTMLElement}
   */
  const workedBody = (entry) => {
    const box = el("div", "cr-calc-body");
    const title = el("p", "cr-calc-title");
    append(title, [
      el("span", "cr-pick-repo", String(entry.repo)),
      el("span", undefined, `#${entry.number}`),
      el("span", undefined, String(entry.title)),
    ]);
    box.appendChild(title);
    const sentence =
      entry.kind === "review"
        ? `A finished pod review is always ${data.rules.review_points} credits.`
        : entry.reason !== "earned"
          ? `${whyZero(entry)} This earned 0 credits.`
          : Number(entry.earned) === 0
            ? `${entry.points} points − ${entry.rounds} review rounds would go below zero, so it stops at 0.`
            : `${entry.points} points − ${entry.rounds} review round${Number(entry.rounds) === 1 ? "" : "s"} = ${entry.earned} credits.`;
    box.appendChild(el("p", "cr-calc-sum", sentence));

    const max = Math.max(1, Number(data.rules.points_max));
    /**
     * @param {string} label
     * @param {number} value
     * @param {string} kind
     * @param {string} note
     * @returns {HTMLElement}
     */
    const lane = (label, value, kind, note) => {
      const line = el("div", `cr-lane ${kind}`);
      const bar = el("span", "cr-lane-bar");
      const fill = el("i");
      fill.style.setProperty("--w", `${Math.round((Math.max(0, value) / max) * 100)}%`);
      bar.appendChild(fill);
      append(line, [el("span", "cr-lane-l", label), bar, el("b", undefined, String(value)), el("span", "cr-lane-n", note)]);
      return line;
    };
    if (entry.kind === "review") box.appendChild(lane("Pod review", Number(data.rules.review_points), "plus", "fixed, once per pull request"));
    else if (entry.reason === "earned") {
      box.appendChild(lane("Task points", Number(entry.points), "plus", "from the task's label or its owner"));
      box.appendChild(lane("Review rounds", Number(entry.rounds), "minus", Number(entry.rounds) > 0 ? "each round asked for changes" : "merged first time"));
    }
    box.appendChild(
      lane("Credits", Number(entry.earned), `result${Number(entry.earned) === 0 ? " zero" : ""}`, Number(entry.earned) > 0 ? "added to your balance" : "nothing added"),
    );
    return box;
  };

  /* ---- 2. where the pod stands ------------------------------------------ */

  /** @returns {HTMLElement} */
  const podCard = () => {
    const card = el("section", "card cr-pod");
    card.setAttribute("data-section", "pod");
    const head = el("div", "ch");
    head.appendChild(el("h2", undefined, "Where the pod stands"));
    card.appendChild(head);

    const sum = el("div", "cr-pod-sum");
    const figure = el("div", "cr-pod-fig");
    const members = /** @type {Row[]} */ (data.pod.members);
    append(figure, [
      el("span", "cr-cap", `Credits earned in ${data.pod.name}`),
      el("b", "cr-big", String(data.pod.total)),
      el("span", "hint", `by ${members.length} member${members.length === 1 ? "" : "s"} who share`),
    ]);
    const mix = el("div", "cr-pod-mix");
    const stack = el("div", "stackbar cr-stack");
    stack.setAttribute("role", "img");
    stack.setAttribute("aria-label", SOURCES.map(([key, label]) => `${label} ${data.pod.by_source[key]}`).join(", "));
    const totalAll = Math.max(1, Number(data.pod.total));
    for (const [key] of SOURCES) {
      const slice = el("i", `cr-src-${key}`);
      slice.style.width = `${Math.round((Number(data.pod.by_source[key] ?? 0) / totalAll) * 100)}%`;
      stack.appendChild(slice);
    }
    const legend = el("ul", "legend cr-legend");
    for (const [key, label] of SOURCES) {
      const li = el("li");
      append(li, [el("i", `cr-src-${key}`), document.createTextNode(`${label} `), el("b", undefined, String(data.pod.by_source[key] ?? 0))]);
      legend.appendChild(li);
    }
    append(mix, [stack, legend]);
    append(sum, [figure, mix]);
    card.appendChild(sum);

    if (Number(data.pod.total) === 0) {
      const blank = el("div", "cr-empty");
      append(blank, [el("b", undefined, "No credits earned in this pod yet"), el("p", undefined, "Members who share appear here as they earn.")]);
      card.appendChild(blank);
    } else {
      card.appendChild(el("span", "cr-cap cr-sub", "Member by member"));
      const standings = el("div", "cr-stand");
      const top = Math.max(1, ...members.map((member) => Number(member.total)));
      for (const member of members) {
        const line = el("div", `cr-stand-row${member.you === true ? " me" : ""}`);
        line.dataset.key = `stand-${member.login}`;
        const name = el("span", "cr-stand-name");
        name.appendChild(el("span", "cr-av", String(member.login).slice(0, 1)));
        name.appendChild(el("span", undefined, `${member.login}${member.you === true ? " (you)" : ""}`));
        const track = el("span", "cr-stand-track");
        const bar = el("span", "stackbar cr-stand-bar");
        bar.style.width = `${Math.max(4, Math.round((Number(member.total) / top) * 100))}%`;
        for (const [key] of SOURCES) {
          const slice = el("i", `cr-src-${key}`);
          slice.style.width = Number(member.total) === 0 ? "0%" : `${Math.round((Number(member[key]) / Number(member.total)) * 100)}%`;
          slice.setAttribute("title", `${key}: ${member[key]}`);
          bar.appendChild(slice);
        }
        track.appendChild(bar);
        append(line, [name, track, el("b", "cr-stand-n", String(member.total))]);
        standings.appendChild(line);
      }
      card.appendChild(standings);
    }

    const notSharing = Number(data.pod.not_sharing ?? 0);
    card.appendChild(
      el(
        "p",
        "hint",
        `Only members who share with the pod are shown${
          notSharing > 0 ? `; ${notSharing} member${notSharing === 1 ? "" : "s"} ${notSharing === 1 ? "does" : "do"} not share and appear nowhere` : ""
        }. Totals only: each person's entries stay private to them.`,
      ),
    );
    return card;
  };

  /* ---- 3. your full statement ------------------------------------------- */

  /** @returns {HTMLElement} */
  const statement = () => {
    const card = el("section", `card cr-st${view.open ? " open" : ""}`);
    card.setAttribute("data-section", "statement");
    const entries = /** @type {Row[]} */ (data.entries);
    const zero = entries.filter((entry) => Number(entry.earned) === 0).length;
    const head = buttonOf("", "cr-st-head");
    head.setAttribute("aria-expanded", String(view.open));
    head.setAttribute("data-act", "statement");
    const label = el("span", "cr-st-t");
    append(label, [
      el("h2", undefined, "Your full statement"),
      el("span", "hint", entries.length === 0 ? "Nothing yet" : `${entries.length} entries · ${data.balance} credits · ${zero} didn't count`),
    ]);
    append(head, [label, el("span", "cr-st-a", view.open ? "Hide" : "Show"), el("span", "cr-chev")]);
    head.addEventListener("click", () => setStatement(!view.open));
    card.appendChild(head);
    if (view.open) card.appendChild(statementBody());
    return card;
  };

  /** @param {boolean} open */
  function setStatement(open) {
    if (view.open === open) return;
    view.open = open;
    const next = statement();
    statementNode?.replaceWith(next);
    statementNode = next;
  }

  /** @returns {HTMLElement} */
  const statementBody = () => {
    const box = el("div", "cr-st-body");
    if ((/** @type {Row[]} */ (data.entries)).length === 0) {
      const blank = el("div", "cr-empty");
      append(blank, [
        el("b", undefined, "No entries yet"),
        el(
          "p",
          undefined,
          "Your first credits come from a merged pull request in a pod repository you do not own, a finished pod review, or your rotation turn.",
        ),
      ]);
      box.appendChild(blank);
      return box;
    }

    const filters = el("div", "cr-filters");
    /**
     * @param {string} label
     * @param {[string, string][]} options
     * @param {"show" | "from"} key
     * @returns {HTMLElement}
     */
    const group = (label, options, key) => {
      const wrapper = el("div", "cr-filter");
      const segmented = el("div", "cr-seg");
      segmented.setAttribute("role", "group");
      segmented.setAttribute("aria-label", label);
      for (const [value, name] of options) {
        const chip = buttonOf(name, "cr-seg-b");
        chip.setAttribute("aria-pressed", String(view[key] === value));
        chip.dataset.value = value;
        chip.addEventListener("click", () => {
          view[key] = value;
          segmented.querySelectorAll(".cr-seg-b").forEach((node) => {
            const button = /** @type {HTMLElement} */ (node);
            button.setAttribute("aria-pressed", String(button.dataset.value === value));
          });
          box.querySelector(".cr-rows")?.replaceWith(rowsList());
        });
        segmented.appendChild(chip);
      }
      append(wrapper, [el("span", "cr-filter-l", label), segmented]);
      return wrapper;
    };
    append(filters, [
      group("Show", [["all", "All"], ["counted", "Counted"], ["zero", "Didn't count"]], "show"),
      group("From", [["all", "Anywhere"], ["task", "Tasks"], ["review", "Reviews"], ["turn", "Rotation"]], "from"),
    ]);
    box.appendChild(filters);
    box.appendChild(rowsList());
    return box;
  };

  /** @returns {HTMLElement} */
  const rowsList = () => {
    const entries = (/** @type {Row[]} */ (data.entries)).filter((entry) => {
      const byShow = view.show === "all" || (view.show === "counted" ? Number(entry.earned) > 0 : Number(entry.earned) === 0);
      const byFrom = view.from === "all" || entry.kind === view.from;
      return byShow && byFrom;
    });
    const list = el("ol", "cr-rows");
    let month = "";
    for (const entry of entries) {
      const label = monthOf(String(entry.at));
      if (label !== month) {
        month = label;
        list.appendChild(el("li", "cr-month", label));
      }
      list.appendChild(entryRow(entry));
    }
    if (entries.length === 0) list.appendChild(el("li", "cr-none", "Nothing matches these filters."));
    return list;
  };

  /**
   * @param {Row} entry
   * @returns {HTMLElement}
   */
  const entryRow = (entry) => {
    const open = String(view.opened) === String(entry.id);
    const li = el("li", `cr-row${Number(entry.earned) === 0 ? " zero" : ""}${open ? " open" : ""}`);
    li.dataset.key = String(entry.id);
    const line = buttonOf("", "cr-line");
    line.setAttribute("aria-expanded", String(open));
    const what = el("span", "cr-what");
    const top = el("span", "cr-what-top");
    append(top, [
      el("span", "cr-repo", String(entry.repo)),
      el("span", "cr-num", `#${entry.number}`),
      el("span", "cr-tag", tagOf(String(entry.kind))),
    ]);
    append(what, [top, el("span", "cr-title", String(entry.title))]);
    append(line, [
      el("span", "cr-date", shortDay(String(entry.at))),
      what,
      working(entry),
      el("b", `cr-amt${Number(entry.earned) === 0 ? " zero" : ""}`, Number(entry.earned) > 0 ? `+${entry.earned}` : "0"),
      el("span", "cr-chev"),
    ]);
    line.addEventListener("click", () => {
      view.opened = open ? "" : String(entry.id);
      li.replaceWith(entryRow(entry));
    });
    li.appendChild(line);
    if (Number(entry.earned) === 0) li.appendChild(el("p", "cr-why", whyZero(entry)));
    if (open) {
      const detail = el("div", "cr-detail");
      const facts = el("dl", "cr-facts");
      /**
       * @param {string} key
       * @param {string} value
       */
      const add = (key, value) => append(facts, [el("dt", undefined, key), el("dd", undefined, value)]);
      add("How it reached you", entry.kind === "review" ? "Pod review" : entry.kind === "turn" ? "Rotation turn" : "Find work");
      if (entry.kind !== "review") {
        add("Points", `${entry.points}${Number(entry.points) === 0 ? " (none set)" : " (from the task)"}`);
        add("Review rounds", String(entry.rounds));
      }
      add("Recorded", String(entry.at).slice(0, 10));
      detail.appendChild(facts);
      const link = el("a", "cr-link", "Open the pull request on GitHub");
      link.setAttribute("href", String(entry.url));
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener");
      detail.appendChild(link);
      li.appendChild(detail);
    }
    return li;
  };

  /**
   * @param {string} kind
   * @returns {string}
   */
  const tagOf = (kind) => (kind === "review" ? "Review" : kind === "turn" ? "Rotation turn" : "Task");

  /* ---- 4. week by week --------------------------------------------------- */

  /** @returns {HTMLElement} */
  const weeksCard = () => {
    const card = el("section", "card cr-weeks");
    card.setAttribute("data-section", "weeks");
    const head = el("div", "ch");
    head.appendChild(el("h2", undefined, "Week by week"));
    head.appendChild(el("span", "hint", "Pick a week to see what came in"));
    card.appendChild(head);

    const weekly = /** @type {Row[]} */ (data.weekly);
    const max = Math.max(1, ...weekly.map((week) => Number(week.earned)));
    const chart = el("div", "chart cr-chart");
    chart.style.gridTemplateColumns = `repeat(${weekly.length}, minmax(0, 1fr))`;
    chart.setAttribute("role", "group");
    chart.setAttribute("aria-label", "Credits per week");
    weekly.forEach((week, index) => {
      const column = buttonOf("", "col cr-wk");
      column.dataset.index = String(index);
      column.setAttribute("aria-pressed", String(index === view.week));
      column.setAttribute(
        "aria-label",
        `${week.label}: ${week.earned} credits${Number(week.zero) > 0 ? `, ${week.zero} that didn't count` : ""}`,
      );
      column.appendChild(el("span", "num", String(week.earned)));
      const bar = el("span", "bar-v cr-bar");
      bar.style.height = `${Math.round((Number(week.earned) / max) * 80)}px`;
      if (Number(week.earned) === 0) bar.classList.add("cr-zero");
      column.appendChild(bar);
      column.appendChild(el("span", "lab", index === weekly.length - 1 ? "This wk" : String(week.label ?? "")));
      if (Number(week.zero) > 0) column.appendChild(el("span", "cr-wk-z", `${week.zero}× 0`));
      column.addEventListener("click", () => {
        view.week = index;
        chart.querySelectorAll(".cr-wk").forEach((node) => {
          const button = /** @type {HTMLElement} */ (node);
          button.setAttribute("aria-pressed", String(button.dataset.index === String(index)));
        });
        card.querySelector(".cr-wk-list")?.replaceWith(weekList());
      });
      chart.appendChild(column);
    });
    card.appendChild(chart);
    card.appendChild(
      el(
        "p",
        "hint cr-chart-note",
        Number(data.weekly_total) === Number(data.balance)
          ? `These eight weeks add up to your ${data.balance}.`
          : `${data.weekly_total} of your ${data.balance} came in these eight weeks.`,
      ),
    );
    card.appendChild(weekList());
    return card;
  };

  /** @returns {HTMLElement} */
  const weekList = () => {
    const box = el("div", "cr-wk-list");
    const week = /** @type {Row} */ (data.weekly[view.week]);
    const entries = (/** @type {Row[]} */ (data.entries)).filter((entry) => String(entry.week) === String(week?.key));
    if (week !== undefined) {
      box.appendChild(
        el(
          "p",
          "cr-wk-h",
          `${view.week === data.weekly.length - 1 ? "This week" : `Week of ${week.label}`}: ${week.earned} credit${Number(week.earned) === 1 ? "" : "s"}`,
        ),
      );
    }
    if (entries.length === 0) {
      box.appendChild(el("p", "hint", "Nothing recorded this week."));
      return box;
    }
    const list = el("ul", "cr-mini");
    for (const entry of entries) {
      const li = el("li", Number(entry.earned) === 0 ? "zero" : "");
      append(li, [
        el("span", "cr-date", shortDay(String(entry.at))),
        el("span", "cr-repo", String(entry.repo)),
        el("span", "cr-title", String(entry.title)),
        working(entry),
      ]);
      list.appendChild(li);
    }
    box.appendChild(list);
    return box;
  };

  /* ---- the read, and the four sections ---------------------------------- */

  const render = () => {
    clear(body);
    statementNode = statement();
    append(body, [balanceCard(), podCard(), statementNode, weeksCard()]);
    const main = /** @type {HTMLElement | null} */ (document.getElementById("main"));
    if (main !== null) observeCharts(main, main);
    root.setAttribute("data-settled", "");
  };

  /** @param {unknown} error */
  const fail = (error) => {
    clear(body);
    const card = el("section", "card cr-fail");
    card.appendChild(el("h2", undefined, "Your credits could not be read"));
    card.appendChild(el("p", "hint", plainReason(error)));
    const retry = buttonOf("Try again", "primary");
    retry.addEventListener("click", () => {
      void start();
    });
    card.appendChild(retry);
    body.appendChild(card);
  };

  async function start() {
    if (data === null) {
      clear(body);
      status.textContent = "Reading your credits…";
      root.appendChild(status);
      try {
        data = await api.credits(pod.id);
      } catch (error) {
        status.remove();
        fail(error);
        return;
      }
      status.remove();
    }
    render();
  }

  void ctx;
  void start();
  return root;
}
