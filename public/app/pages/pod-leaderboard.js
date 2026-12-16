// @ts-check
/**
 * The Leaderboard tab (FEAT-AML, L1-L4): this week's live strip, the nine-week rank chart and
 * the season table. The owner's pick of direction B - "who keeps showing up, not just who had
 * a big week".
 *
 * The season is read from the frozen snapshots (score only; how weeks freeze does not change)
 * plus this week's live score the route already computes. Equal points share a rank and are
 * drawn on their own row in name order, so no two lines or labels stack. A quiet Monday is one
 * slim strip, never the whole tab.
 */

import { append, buttonOf, clear, el } from "../dom.js";
import { api } from "../api.js";
import { observeCharts } from "../effects.js";
import { plainReason } from "../errors.js";
import { seasonSort } from "./pod-aml-logic.js";
import { memberColors, nobodySharing, ordinal, paintMember, whoChip } from "./pod-aml-ui.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const SORTS = /** @type {[string, string][]} */ ([
  ["total", "Season total"],
  ["won", "Weeks won"],
  ["streak", "Current streak"],
]);

/**
 * @param {string} tag
 * @param {Record<string, string | number>} attrs
 * @returns {SVGElement}
 */
function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

/**
 * The Leaderboard tab.
 * @param {any} pod
 * @param {any} initial the /leaderboard answer when the page already read it, or null (reads itself)
 * @param {{ reload?: () => void }} ctx
 * @returns {HTMLElement}
 */
export function leaderboardTabView(pod, initial, ctx) {
  const root = el("div", "aml aml-leaderboard");
  root.setAttribute("data-card", "leaderboard");

  /** @type {any} */
  let data = initial ?? null;
  const view = { focus: /** @type {string | null} */ (null), sort: "total" };
  /** @type {ReturnType<typeof memberColors>} */
  let colors = memberColors([]);
  let me = "";
  let charted = false;

  const status = el("p", "aml-loading", "Reading the pod's leaderboard…");
  status.setAttribute("role", "status");
  const body = el("div", "aml-body");
  append(root, [status, body]);

  /** @type {HTMLElement | null} */
  let chartWrap = null;
  /** @type {HTMLElement | null} */
  let chartCard = null;

  /* ---- L1: the live strip ------------------------------------------------- */

  function liveCard() {
    const card = el("section", "card aml-live");
    const head = el("div", "aml-live-h");
    append(head, [
      el("span", "aml-wk-chip live", `This week · day ${data.day_of_week} of ${data.days_in_week}`),
      el("span", "hint", `since ${data.week_start_display}`),
    ]);
    card.appendChild(head);
    const strip = el("ol", "aml-live-strip");
    const rows = /** @type {any[]} */ (data.rows ?? []);
    for (const row of rows) {
      const li = el("li", `${row.score === 0 ? "zero" : ""}${row.you === true ? " me" : ""}`);
      paintMember(li, row.login, colors);
      li.dataset.login = row.login;
      li.setAttribute("title", `${row.login}: ${row.score}`);
      append(li, [whoChip(row.login, row.you === true, colors), el("b", undefined, String(row.score_display ?? row.score))]);
      strip.appendChild(li);
    }
    card.appendChild(strip);
    const onBoard = Number(data.season?.on_board ?? 0);
    card.appendChild(
      el(
        "p",
        "hint",
        onBoard > 0
          ? `${onBoard} of ${rows.length} on the board so far. The season table counts this week too, as it stands.`
          : "Nobody has scored yet this week; the season below still counts every frozen week.",
      ),
    );
    return card;
  }

  /* ---- L2: the nine-week rank chart --------------------------------------- */

  function buildChartSvg() {
    const chart = /** @type {any[]} */ (data.season?.chart ?? []);
    const order = /** @type {string[]} */ (data.members_order ?? []);
    const n = chart.length;
    const people = order.length;
    const W = 900;
    const H = 250;
    const padL = 30;
    const padR = 78;
    const padT = 14;
    const padB = 34;
    const x = (/** @type {number} */ index) => (n > 1 ? padL + (index / (n - 1)) * (W - padL - padR) : padL + (W - padL - padR) / 2);
    const y = (/** @type {number} */ place) => (people > 1 ? padT + ((place - 1) / (people - 1)) * (H - padT - padB) : padT + (H - padT - padB) / 2);
    /**
     * The row a member is drawn on: their place in that week's name-ordered rows, never their shared rank.
     * @param {any} week
     * @param {string} login
     */
    const posOf = (week, login) => week.rows.findIndex((/** @type {any} */ row) => row.login === login) + 1;

    const svg = svgEl("svg", {
      class: "aml-bump-svg",
      viewBox: `0 0 ${W} ${H}`,
      role: "img",
      "aria-label": "Each member's place in each of the last nine weeks",
    });
    for (let place = 1; place <= people; place += 1) {
      const grid = svgEl("text", { class: "aml-bump-r", x: 4, y: y(place) + 4 });
      grid.textContent = String(place);
      svg.appendChild(grid);
      const line = svgEl("line", { class: "aml-bump-g", x1: padL, x2: W - padR, y1: y(place), y2: y(place) });
      svg.appendChild(line);
    }
    chart.forEach((week, index) => {
      const label = svgEl("text", {
        class: `aml-bump-w${week.live === true ? " live" : ""}`,
        x: x(index),
        y: H - 10,
        "text-anchor": "middle",
      });
      label.textContent = week.live === true ? "Now" : String(week.label ?? "");
      svg.appendChild(label);
    });
    if (n > 0) {
      svg.appendChild(
        svgEl("rect", {
          class: "aml-bump-live",
          x: x(n - 1) - 18,
          y: padT - 10,
          width: 36,
          height: H - padT - padB + 20,
          rx: 6,
        }),
      );
    }

    const drawOrder = order.slice().sort((a, b) => {
      const focusOrder = Number(a === view.focus) - Number(b === view.focus);
      if (focusOrder !== 0) return focusOrder;
      return Number(a === me) - Number(b === me);
    });
    for (const login of drawOrder) {
      const dim = view.focus !== null && view.focus !== login;
      /** @type {[number, number][]} */
      const points = chart.map((week, index) => [x(index), y(posOf(week, login))]);
      if (points.length === 0) continue;
      const d = points.map((point, index) => `${index ? "L" : "M"}${point[0].toFixed(1)} ${point[1].toFixed(1)}`).join(" ");
      const path = svgEl("path", {
        class: `aml-bump-l${dim ? " dim" : ""}${login === me ? " you" : ""}`,
        d,
        stroke: colors.color(login),
        pathLength: 1,
        "data-login": login,
      });
      const dash = colors.dash(login);
      if (dash !== null) path.setAttribute("stroke-dasharray", dash);
      svg.appendChild(path);

      points.forEach((point, index) => {
        const week = chart[index];
        if (week === undefined) return;
        const row = week.rows.find((/** @type {any} */ entry) => entry.login === login);
        if (row === undefined) return;
        const tied = week.rows.filter((/** @type {any} */ entry) => entry.score === row.score).length > 1;
        const place = `${ordinal(Number(row.rank))}${tied ? " (tied)" : ""}`;
        const dot = svgEl("circle", {
          class: `aml-bump-p${dim ? " dim" : ""}${row.score > 0 ? "" : " none"}`,
          cx: point[0].toFixed(1),
          cy: point[1].toFixed(1),
          r: row.score > 0 ? 6 : 5,
          fill: colors.color(login),
          "data-login": login,
          "data-week": index,
        });
        dot.style.color = colors.color(login);
        const title = svgEl("title", {});
        title.textContent = `${login}, ${week.live === true ? "this week so far" : `week of ${week.label}`}: ${place} with ${row.score}`;
        dot.appendChild(title);
        svg.appendChild(dot);
      });

      const last = points[points.length - 1];
      if (last === undefined) continue;
      const name = svgEl("text", {
        class: `aml-bump-name${dim ? " dim" : ""}`,
        x: (last[0] + 14).toFixed(1),
        y: (last[1] + 4).toFixed(1),
        fill: colors.color(login),
        "data-login": login,
      });
      name.textContent = login;
      name.addEventListener("click", () => setFocus(view.focus === login ? null : login));
      svg.appendChild(name);
    }
    return svg;
  }

  function applyFocus() {
    if (chartWrap !== null) {
      chartWrap.replaceChildren(buildChartSvg());
    }
    if (chartCard !== null) {
      chartCard.querySelectorAll(".aml-leg-b").forEach((node) => {
        const button = /** @type {HTMLElement} */ (node);
        button.setAttribute("aria-pressed", String(button.dataset.login === view.focus));
        const item = button.closest("li");
        if (item !== null) item.classList.toggle("dim", view.focus !== null && view.focus !== button.dataset.login);
      });
    }
  }

  /** @param {string | null} login */
  function setFocus(login) {
    view.focus = login;
    applyFocus();
  }

  function chartCardNode() {
    const card = el("section", "card aml-bump");
    chartCard = card;
    const head = el("div", "ch");
    head.appendChild(el("h2", undefined, "Rank, week by week"));
    const legend = el("ul", "legend aml-legend");
    for (const login of /** @type {string[]} */ (data.members_order ?? [])) {
      const li = el("li", view.focus !== null && view.focus !== login ? "dim" : "");
      const button = buttonOf("", "aml-leg-b");
      button.dataset.login = login;
      button.setAttribute("aria-pressed", String(view.focus === login));
      const swatch = el("i");
      swatch.style.background = colors.color(login);
      append(button, [swatch, document.createTextNode(login)]);
      button.addEventListener("click", () => setFocus(view.focus === login ? null : login));
      li.appendChild(button);
      legend.appendChild(li);
    }
    head.appendChild(legend);
    card.appendChild(head);
    chartWrap = el("div", "aml-bump-wrap");
    chartWrap.appendChild(buildChartSvg());
    card.appendChild(chartWrap);
    card.appendChild(
      el(
        "p",
        "hint",
        "A filled dot means points that week; a ring means none. Members on equal points share a place and are ordered by name. The shaded column is this week so far. Pick a name to follow one person.",
      ),
    );
    return card;
  }

  /* ---- L3: the season table ----------------------------------------------- */

  function seasonRows() {
    const weeks = /** @type {any[]} */ (data.season?.weeks ?? []);
    const rows = seasonSort(/** @type {any[]} */ (data.season?.members ?? []), /** @type {"total" | "won" | "streak"} */ (view.sort));
    const max = Math.max(1, ...rows.flatMap((row) => row.cells.map((/** @type {any} */ cell) => Number(cell.score))));
    const box = el("div", "aml-srows");
    box.setAttribute("data-part", "season");
    const head = el("div", "aml-srow aml-shead");
    for (const title of ["", "Member", "Each week", "Total", "Won", "Best", "Streak"]) head.appendChild(el("span", undefined, title));
    box.appendChild(head);
    rows.forEach((row, index) => {
      const line = el("div", `aml-srow${row.you === true ? " me" : ""}`);
      line.dataset.key = `s-${row.login}`;
      const cells = el("span", "aml-cells");
      /** @type {any[]} */ (row.cells).forEach((cell, at) => {
        const cellNode = el("i", `${at === row.cells.length - 1 ? "live" : ""}${cell.won === true ? " won" : ""}`);
        cellNode.style.setProperty("--a", (Number(cell.score) / max).toFixed(2));
        cellNode.style.setProperty("--mc", colors.color(row.login));
        const week = weeks[at];
        cellNode.setAttribute(
          "title",
          `${cell.live === true ? "This week" : `Week of ${week?.label ?? ""}`}: ${cell.score}${cell.rank === 1 && cell.score > 0 ? " (first)" : ""}`,
        );
        cells.appendChild(cellNode);
      });
      append(line, [
        el("span", "aml-lb-rank", String(index + 1)),
        whoChip(row.login, row.you === true, colors),
        cells,
        el("b", "aml-s-total", String(row.total_display ?? row.total)),
        el("span", undefined, Number(row.weeks_won) > 0 ? `${row.weeks_won}×` : "–"),
        el("span", "aml-s-best", Number(row.best) > 0 ? `${row.best} (${row.best_week})` : "–"),
        el("span", `aml-streak${Number(row.streak) >= 3 ? " hot" : ""}`, Number(row.streak) > 0 ? `${row.streak} wk${Number(row.streak) === 1 ? "" : "s"}` : "–"),
      ]);
      box.appendChild(line);
    });
    return box;
  }

  function swapSeason() {
    const card = root.querySelector(".aml-season");
    const old = card?.querySelector('[data-part="season"]');
    if (old !== null && old !== undefined) old.replaceWith(seasonRows());
  }

  function seasonCard() {
    const weeks = /** @type {any[]} */ (data.season?.weeks ?? []);
    const card = el("section", "card aml-season");
    const head = el("div", "aml-board-h");
    head.appendChild(el("h2", undefined, `The season: ${weeks.length} weeks`));
    head.appendChild(
      segmentedSort(),
    );
    card.appendChild(head);
    card.appendChild(seasonRows());
    const weights = data.weights ?? {};
    const details = el("details", "cr-fold aml-how");
    const summary = el("summary");
    summary.appendChild(el("span", "cr-fold-t", "How the season is counted"));
    details.appendChild(summary);
    const foldBody = el("div", "cr-fold-body");
    foldBody.appendChild(
      el(
        "p",
        "hint",
        `Each week scores ${weights.merged} per merge into someone else's repo, ${weights.first_time} more for a first-try pass and ${weights.lesson} per approved lesson; merges into your own repos never count. The season adds the last eight frozen weeks and this week as it stands. "Weeks won" counts weeks you finished first, ties included. A streak is weeks in a row with any points, ending with the latest finished week.`,
      ),
    );
    details.appendChild(foldBody);
    card.appendChild(details);
    return card;
  }

  function segmentedSort() {
    const group = el("div", "aml-seg");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Sort");
    for (const [key, text] of SORTS) {
      const button = buttonOf(text, "aml-seg-b");
      button.dataset.value = key;
      button.setAttribute("aria-pressed", String(view.sort === key));
      button.addEventListener("click", () => {
        group.querySelectorAll(".aml-seg-b").forEach((node) => {
          const other = /** @type {HTMLElement} */ (node);
          other.setAttribute("aria-pressed", String(other.dataset.value === key));
        });
        view.sort = key;
        swapSeason();
      });
      group.appendChild(button);
    }
    return group;
  }

  /* ---- the read and the page --------------------------------------------- */

  function render() {
    clear(body);
    colors = memberColors(/** @type {string[]} */ (data.members_order ?? []));
    const you = /** @type {any[]} */ (data.season?.members ?? []).find((member) => member.you === true);
    me = you?.login ?? "";
    if ((/** @type {string[]} */ (data.members_order ?? [])).length === 0) {
      const card = el("section", "card aml-empty");
      append(card, [
        el("h2", undefined, "The season starts with your first merge"),
        el("p", "hint", "Every finished week is kept, so the season builds up week by week. A merge into another member's repo is the first way onto the board."),
      ]);
      const link = el("a", "hint", "Open Members to share this pod's activity");
      link.setAttribute("href", `#/pods/members?pod=${pod.id}`);
      if ((/** @type {string[]} */ (data.members_order ?? [])).length === 0) card.appendChild(nobodySharing(pod, ctx, false));
      card.appendChild(link);
      body.appendChild(card);
    } else {
      append(body, [liveCard(), chartCardNode(), seasonCard()]);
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
    card.appendChild(el("h2", undefined, "The pod's leaderboard could not be read"));
    card.appendChild(el("p", "hint", plainReason(error)));
    const retry = buttonOf("Retry", "primary");
    retry.addEventListener("click", () => void start());
    card.appendChild(retry);
    body.appendChild(card);
  }

  async function start() {
    clear(body);
    if (!root.contains(status)) root.insertBefore(status, body);
    status.textContent = "Reading the pod's leaderboard…";
    try {
      if (data === null) data = await api.podLeaderboard(pod.id);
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
