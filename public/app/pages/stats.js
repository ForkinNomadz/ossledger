// @ts-check
/**
 * Stats: every chart the design has that this platform's data can feed.
 *
 * The design's charts are: how the pull requests ended, how long merging took, the last
 * twelve months opened and merged, when they were opened (26 weeks of days), and a table
 * by repository. All five are here, plus the review-history card the design's own draft
 * had to leave out ("it needs the full review history that the real sync collects") -
 * the sync collects it, so first-time pass rate and review rounds are shown rather than
 * left as a gap.
 *
 * Every series, label and axis maximum is computed by the server. The client scales bars
 * against the maximum it was given and draws nothing else.
 */

import { append, el, figure, table } from "../dom.js";
import { pageHeader, tileRow } from "./common.js";

/**
 * @typedef {{ sync: () => HTMLButtonElement, reload: () => void }} StatsCtx
 */

/**
 * @param {any} payload
 * @param {StatsCtx} ctx
 * @returns {HTMLElement[]}
 */
export function render(payload, ctx) {
  const children = [];

  children.push(
    pageHeader(
      "Stats",
      "How your pull requests have gone. Every figure is counted from your public GitHub activity.",
      [ctx.sync()],
    ),
  );

  children.push(tileRow(payload.tiles));

  /* ---- how they ended, and how long merging took ---- */
  const endedCard = el("section", "card");
  // The guided tour points at the charts (T2-4, step "stats").
  endedCard.setAttribute("data-tour", "stats-charts");
  const endedHead = el("div", "ch");
  endedHead.appendChild(el("h2", undefined, "How they ended"));
  const endedTotal = payload.ended.reduce((/** @type {number} */ sum, /** @type {any} */ part) => sum + part.count, 0);
  endedHead.appendChild(el("span", "hint", `All ${endedTotal.toLocaleString("en-GB")}`));
  endedCard.appendChild(endedHead);

  const stack = el("div", "stackbar");
  stack.setAttribute(
    "aria-label",
    payload.ended.map((/** @type {any} */ part) => `${part.label} ${part.display}`).join(", "),
  );
  for (const part of payload.ended) {
    const slice = el("i", part.colour);
    slice.style.width = endedTotal === 0 ? "0%" : `${((part.count / endedTotal) * 100).toFixed(2)}%`;
    slice.setAttribute("data-figure", `ended.${part.key}`);
    slice.setAttribute("data-count", String(part.count));
    stack.appendChild(slice);
  }
  endedCard.appendChild(stack);

  const legend = el("ul", "legend");
  for (const part of payload.ended) {
    const item = el("li");
    item.appendChild(el("i", part.colour));
    item.appendChild(document.createTextNode(`${part.label} `));
    item.appendChild(el("b", undefined, part.display));
    legend.appendChild(item);
  }
  endedCard.appendChild(legend);

  const mergeTimeCard = el("section", "card");
  const mergeTimeHead = el("div", "ch");
  mergeTimeHead.appendChild(el("h2", undefined, "How long merging took"));
  mergeTimeHead.appendChild(el("span", "hint", `${payload.merge_time.total_display} merged pull requests`));
  mergeTimeCard.appendChild(mergeTimeHead);
  mergeTimeCard.appendChild(
    columns(
      payload.merge_time.buckets.map((/** @type {any} */ bucket) => bucket.count),
      payload.merge_time.buckets.map((/** @type {any} */ bucket) => bucket.label),
      payload.merge_time.max,
      80,
      [],
      "merge-time",
    ),
  );

  children.push(append(el("div", "two"), [endedCard, mergeTimeCard]));

  /* ---- last twelve months ---- */
  const monthsCard = el("section", "card");
  const monthsHead = el("div", "ch");
  monthsHead.appendChild(el("h2", undefined, "Last 12 months"));
  monthsHead.appendChild(el("span", "hint", "Opened each month, with how many were merged that month"));
  monthsCard.appendChild(monthsHead);
  monthsCard.appendChild(
    columns(payload.months.opened, payload.months.labels, Math.max(1, ...payload.months.opened), 120, payload.months.merged_note, "months", payload.months.opened_aria),
  );
  children.push(monthsCard);

  /* ---- when you opened them ---- */
  const heatCard = el("section", "card");
  const heatHead = el("div", "ch");
  heatHead.appendChild(el("h2", undefined, "When you opened them"));
  heatHead.appendChild(el("span", "hint", "Last 26 weeks"));
  heatCard.appendChild(heatHead);
  const heat = el("div", "heat");
  heat.setAttribute("role", "img");
  heat.setAttribute("aria-label", payload.heat.aria);
  for (const week of payload.heat.weeks) {
    const column = el("span");
    for (const count of week) {
      const cell = el("i");
      cell.setAttribute("title", `${count} opened`);
      cell.style.opacity = count === 0 ? "0.07" : (0.25 + (0.75 * count) / payload.heat.max).toFixed(2);
      column.appendChild(cell);
    }
    heat.appendChild(column);
  }
  heatCard.appendChild(heat);
  heatCard.appendChild(el("p", "hint", payload.heat.note));
  children.push(heatCard);

  /* ---- by repository ---- */
  const repoCard = el("section", "card");
  const repoHead = el("div", "ch");
  repoHead.appendChild(el("h2", undefined, "By repository"));
  repoHead.appendChild(el("span", "hint", `${payload.by_repo.length} repositories`));
  repoCard.appendChild(repoHead);

  const repoRows = payload.by_repo.map((/** @type {any} */ repo) => {
    const barCell = el("td");
    const bar = el("span", "bar");
    bar.style.width = `${repo.bar_percent}%`;
    barCell.appendChild(bar);
    return [
      { node: el("span", undefined, repo.repo) },
      { node: el("span", undefined, String(repo.sent)), className: "r" },
      barCell,
      { node: el("span", undefined, String(repo.merged)), className: "r" },
      { node: el("span", undefined, String(repo.open)), className: "r" },
      { node: el("span", undefined, String(repo.closed)), className: "r" },
      { node: el("span", undefined, repo.rate), className: "r" },
      { node: el("span", undefined, repo.typical), className: "r" },
    ];
  });
  repoCard.appendChild(
    table(
      ["Repository", "Sent", "", "Merged", "Open", "Closed, not merged", "Merge rate", "Typical time to merge"],
      repoRows,
      { headClassName: ["", "r", "", "r", "r", "r", "r", "r"] },
    ),
  );
  if (payload.by_repo_note !== null) repoCard.appendChild(el("p", "hint", payload.by_repo_note));
  children.push(repoCard);

  /* ---- the review history: first-time passes and rounds ---- */
  const qualityCard = el("section", "card");
  const qualityHead = el("div", "ch");
  qualityHead.appendChild(el("h2", undefined, "First-time passes and review rounds"));
  qualityHead.appendChild(el("span", "hint", payload.quality.window));
  qualityCard.appendChild(qualityHead);

  const qualityFigures = el("dl", "kv");
  for (const row of [
    { label: "First-time pass rate", display: payload.quality.first_time_pass_rate, figure: "quality.rate" },
    { label: "First-time passes", display: payload.quality.first_time_passes, figure: "quality.passes" },
    { label: "Reached review", display: payload.quality.reached_review, figure: "quality.reached" },
    { label: "Review rounds", display: payload.quality.review_rounds, figure: "quality.rounds" },
  ]) {
    const pair = el("div");
    pair.appendChild(el("dt", undefined, row.label));
    pair.appendChild(figure("dd", undefined, row.figure, row.display));
    qualityFigures.appendChild(pair);
  }
  qualityCard.appendChild(qualityFigures);

  if (payload.quality.by_language.length > 0) {
    const rows = payload.quality.by_language.map((/** @type {any} */ bucket) => [
      { node: el("span", undefined, bucket.key) },
      { node: el("span", undefined, bucket.finished), className: "r" },
      { node: el("span", undefined, bucket.rounds), className: "r" },
      { node: el("span", undefined, bucket.rate), className: "r" },
    ]);
    qualityCard.appendChild(el("h3", undefined, "By language"));
    qualityCard.appendChild(
      table(["Language", "Finished", "Rounds", "First-time pass rate"], rows, {
        headClassName: ["", "r", "r", "r"],
      }),
    );
  }
  qualityCard.appendChild(el("p", "hint", payload.quality.note));
  children.push(qualityCard);

  return children;
}

/**
 * A column chart: one bar per value, its count above it, its label below.
 * @param {number[]} values
 * @param {string[]} labels
 * @param {number} max
 * @param {number} height
 * @param {string[]} notes
 * @param {string} key
 * @param {string} [aria]
 * @returns {HTMLElement}
 */
function columns(values, labels, max, height, notes, key, aria) {
  const chart = el("div", "chart");
  chart.style.gridTemplateColumns = `repeat(${Math.max(1, values.length)}, minmax(0, 1fr))`;
  chart.setAttribute("role", "img");
  chart.setAttribute("aria-label", aria ?? values.map((value, index) => `${labels[index] ?? ""} ${value}`).join(", "));

  values.forEach((value, index) => {
    const column = el("div", "col");
    column.appendChild(el("span", "num", String(value)));
    const barElement = el("span", "bar-v");
    barElement.style.height = `${Math.round((value / Math.max(1, max)) * height)}px`;
    barElement.setAttribute("data-figure", `${key}.${index}`);
    barElement.setAttribute("data-count", String(value));
    column.appendChild(barElement);
    column.appendChild(el("span", "lab", labels[index] ?? ""));
    if (notes.length > 0) column.appendChild(el("span", "sm", notes[index] ?? ""));
    chart.appendChild(column);
  });

  return chart;
}
