// @ts-check
/**
 * Overview: what needs me now, and what should I pick up next (D21).
 *
 * The two questions are answered in that order. Every figure on the page arrives in the
 * payload; this module lays it out and wires the actions. Full issue, pod and alert
 * journeys live on their own pages.
 */

import { append, el, empty, figure, table, text } from "../dom.js";
import { actionCell, pageHeader, prLink, tileRow } from "./common.js";

/**
 * @typedef {import("./common.js").ActionHandlers} ActionHandlers
 * @typedef {{ openDetail: (id: string) => void, handlers: ActionHandlers, sync: () => HTMLButtonElement, onRetry: () => void }} Ctx
 */

/**
 * @param {any} payload
 * @param {Ctx} ctx
 * @returns {HTMLElement[]}
 */
export function render(payload, ctx) {
  const children = [];

  children.push(
    pageHeader(
      "Overview",
      `Where your open-source work stands today. Public GitHub activity for ${payload.login}, ` +
        `last synced ${payload.generated_at_display}.`,
      [ctx.sync()],
    ),
  );

  children.push(tileRow(payload.tiles));

  // T2-2: the pod features are reachable from Overview, not only from inside a pod. A member in
  // a pod gets three ways straight in; a member without one gets the same card pointing at the
  // Pods page, which explains what a pod gives them.
  children.push(podCard(payload));

  // The CI check runs a few calls a tick across the day, so after a first import some pull
  // requests are still waiting. Said in one plain line, and only while it is true.
  const ci = payload.ci_checks;
  if (ci && ci.waiting > 0) {
    children.push(
      el(
        "p",
        "hint",
        `${ci.waiting_display} of ${ci.open} open pull ${ci.open === 1 ? "request is" : "requests are"} still waiting for today's CI check. ` +
          "The checks run a few at a time through the day.",
      ),
    );
  }

  // Needs you: the most blocking problem first, five of them, in a table.
  const needsCard = el("section", "card");
  // The guided tour points at this card (FEAT-T, step "overview").
  needsCard.setAttribute("data-tour", "overview-needs");
  const needsHead = el("div", "ch");
  needsHead.appendChild(el("h2", undefined, "Needs you"));
  const needsLink = el("a", undefined, "Open the list");
  needsLink.setAttribute("href", "#/prs/needs");
  needsHead.appendChild(needsLink);
  needsCard.appendChild(needsHead);
  needsCard.appendChild(
    el("p", "hint", "These pull requests cannot move until you act. Most blocking problem first."),
  );

  if (payload.needs.rows.length === 0) {
    needsCard.appendChild(empty("Nothing needs you right now."));
  } else {
    const rows = payload.needs.rows.map((/** @type {any} */ item) => [
      prLink(item, ctx.openDetail),
      {
        node: append(el("div"), [
          el("b", undefined, item.reason),
          el("span", "hint blk", item.next_step),
        ]),
      },
      { node: figure("span", "r", `needs.${item.id}.waited`, item.waited), className: "r" },
      actionCell(item, { handle: true, snooze: false, restore: false, followUp: false }, ctx.handlers),
    ]);
    needsCard.appendChild(table(["Pull request", "Problem and next step", "Waiting", ""], rows, {
      headClassName: ["", "", "r", ""],
    }));
    if (payload.needs.more !== null) needsCard.appendChild(el("p", "hint", payload.needs.more));
  }
  children.push(needsCard);

  // FEAT-2 (F2-R3): the pod review requests other members asked of the pods you share. Only
  // drawn while there are any: an empty list would be a dead panel on most days.
  const reviews = payload.reviews;
  if (reviews !== null && reviews !== undefined && reviews.total > 0) {
    const reviewCard = el("section", "card");
    const reviewHead = el("div", "ch");
    reviewHead.appendChild(el("h2", undefined, "Reviews requested from you"));
    const firstPod = reviews.rows[0];
    const reviewLink = el("a", undefined, "Open the pod's Reviews tab");
    reviewLink.setAttribute("href", `#/pods/reviews?pod=${firstPod.pod_id}`);
    reviewHead.appendChild(reviewLink);
    reviewCard.appendChild(reviewHead);
    reviewCard.appendChild(
      el("p", "hint", "A pod member asked you to look over their pull request. A request waits seven days for a reviewer."),
    );
    const rows = reviews.rows.map(
      /** @param {any} row */ (row) => [
        { node: githubLink(row.url, `${row.repo} #${row.number}`) },
        { node: text(row.requester) },
        { node: text(row.note === "" ? "" : row.note) },
        { node: figure("span", "r", `reviews.${row.id}.time_left`, row.time_left), className: "r" },
      ],
    );
    reviewCard.appendChild(table(["Pull request", "Asked by", "Note", "Time left"], rows, { headClassName: ["", "", "", "r"] }));
    children.push(reviewCard);
  }

  // Two cards: how the open pull requests split, and what changed recently.
  const splitCard = el("section", "card");
  const splitHead = el("div", "ch");
  splitHead.appendChild(el("h2", undefined, "Your open pull requests"));
  const splitLink = el("a", undefined, "Open the list");
  splitLink.setAttribute("href", "#/prs/waiting");
  splitHead.appendChild(splitLink);
  splitCard.appendChild(splitHead);

  const stack = el("div", "stackbar");
  stack.setAttribute(
    "aria-label",
    payload.split.map((/** @type {any} */ part) => `${part.label} ${part.display}`).join(", "),
  );
  const total = payload.split.reduce((/** @type {number} */ sum, /** @type {any} */ part) => sum + part.count, 0);
  for (const part of payload.split) {
    const slice = el("i", part.colour);
    slice.style.width = total === 0 ? "0%" : `${((part.count / total) * 100).toFixed(2)}%`;
    slice.setAttribute("data-figure", `split.${part.key}`);
    slice.setAttribute("data-count", String(part.count));
    stack.appendChild(slice);
  }
  splitCard.appendChild(stack);

  const legend = el("ul", "legend");
  for (const part of payload.split) {
    const item = el("li");
    item.appendChild(el("i", part.colour));
    item.appendChild(document.createTextNode(`${part.label} `));
    item.appendChild(el("b", undefined, part.display));
    legend.appendChild(item);
  }
  splitCard.appendChild(legend);

  splitCard.appendChild(
    el("p", "hint", `Why the ${payload.split[1]?.display ?? "0"} are waiting on maintainers:`),
  );
  const reasonRows = payload.waiting_reasons.map((/** @type {any} */ reason) => [
    reason.label,
    { node: el("b", undefined, String(reason.count)), className: "r" },
  ]);
  reasonRows.push([
    payload.long_waiting.note,
    { node: el("b", undefined, payload.long_waiting.display), className: "r" },
  ]);
  splitCard.appendChild(table([], reasonRows));

  const recentCard = el("section", "card");
  const recentHead = el("div", "ch");
  recentHead.appendChild(el("h2", undefined, "What changed recently"));
  recentCard.appendChild(recentHead);
  if (payload.recent.length === 0) {
    recentCard.appendChild(empty("Nothing has changed since your last sync."));
  } else {
    recentCard.appendChild(
      table(
        [],
        payload.recent.map((/** @type {any} */ event) => [
          {
            node: append(el("div"), [
              el("b", undefined, event.text),
              el("span", "hint blk", `${event.title} · ${event.repo} #${event.number}`),
            ]),
          },
          { node: el("span", undefined, event.ago), className: "r" },
        ]),
      ),
    );
  }
  children.push(append(el("div", "two"), [splitCard, recentCard]));

  // Your numbers: the four figures and the twelve-week spark.
  const numbersCard = el("section", "card");
  const numbersHead = el("div", "ch");
  numbersHead.appendChild(el("h2", undefined, "Your numbers"));
  const statsLink = el("a", undefined, "All stats");
  statsLink.setAttribute("href", "#/stats");
  numbersHead.appendChild(statsLink);
  numbersCard.appendChild(numbersHead);

  const figures = el("dl", "kv");
  for (const row of [
    { label: "Pull requests sent", display: payload.numbers.sent_display, figure: "numbers.sent" },
    { label: "Merged", display: payload.numbers.merged_display, figure: "numbers.merged" },
    { label: "Merge rate (merged out of finished)", display: payload.numbers.rate, figure: "numbers.rate" },
    { label: "Typical time to merge", display: payload.numbers.typical, figure: "numbers.typical" },
  ]) {
    const pair = el("div");
    pair.appendChild(el("dt", undefined, row.label));
    pair.appendChild(figure("dd", undefined, row.figure, row.display));
    figures.appendChild(pair);
  }
  numbersCard.appendChild(figures);

  const sparkLine = el("p", "hint");
  sparkLine.appendChild(document.createTextNode(`${payload.numbers.spark.label} `));
  const spark = el("span", "spark");
  spark.setAttribute("role", "img");
  spark.setAttribute("aria-label", payload.numbers.spark.aria);
  const sparkMax = Math.max(1, ...payload.numbers.spark.values);
  for (const value of payload.numbers.spark.values) {
    const pip = el("i");
    pip.style.height = `${Math.max(2, Math.round((value / sparkMax) * 28))}px`;
    pip.setAttribute("title", String(value));
    spark.appendChild(pip);
  }
  sparkLine.appendChild(spark);
  numbersCard.appendChild(sparkLine);
  children.push(numbersCard);

  return children;
}

/**
 * "Your pod": three ways into the pod's own pages, from the page a member opens first (T2-2).
 *
 * FP-4 (B4): each line now shows the pod's real state, not a label saying what the tab is for -
 * the review requests asked of the member (a count), the rotation turn they hold in the pod
 * (none, offered on a repository with its days left, or taken) and their credit balance there.
 * Every one of those figures is the server's, in the Overview read; the page only lays them out.
 * @param {any} payload
 * @returns {HTMLElement}
 */
function podCard(payload) {
  const card = el("section", "card");
  card.setAttribute("data-tour", "overview-pod");
  card.appendChild(el("h2", undefined, "Your pod"));

  const pod = payload.pod ?? null;
  if (payload.has_pod !== true || pod === null) {
    card.appendChild(
      el(
        "p",
        "hint",
        "You are not in a pod yet. Create one or join one with a code on the Pods page. A pod keeps a leaderboard, shares the repositories you work in, and lets you review each other's pull requests.",
      ),
    );
    const link = el("a", "btn", "See what a pod gives you");
    link.setAttribute("href", "#/pods");
    card.appendChild(link);
    return card;
  }

  const podQuery = `?pod=${encodeURIComponent(String(pod.id))}`;
  /** @param {string} path */
  const tabHref = (path) => `${path}${podQuery}`;
  const askedCount = Number(payload.reviews?.total ?? 0);
  const list = el("ul", "mine");

  const asked = el("li");
  const askedLink = el("a", undefined, "Reviews requested from you");
  askedLink.setAttribute("href", tabHref("#/pods/reviews"));
  asked.appendChild(askedLink);
  const askedValue = el("b", undefined, String(askedCount));
  askedValue.setAttribute("data-figure", "pod.reviews");
  asked.appendChild(askedValue);
  list.appendChild(asked);

  const turn = el("li");
  const turnLink = el("a", undefined, "Your rotation turn");
  turnLink.setAttribute("href", tabHref("#/pods/rotation"));
  turn.appendChild(turnLink);
  const turnValue = el("b", undefined, String(pod.rotation?.display ?? "No turn right now"));
  turnValue.setAttribute("data-figure", "pod.rotation");
  turn.appendChild(turnValue);
  list.appendChild(turn);

  const credits = el("li");
  const creditsLink = el("a", undefined, "Your credit balance");
  creditsLink.setAttribute("href", tabHref("#/pods/credits"));
  credits.appendChild(creditsLink);
  const creditsValue = el("b", undefined, String(pod.credits?.display ?? "0"));
  creditsValue.setAttribute("data-figure", "pod.credits");
  credits.appendChild(creditsValue);
  list.appendChild(credits);

  card.appendChild(list);
  return card;
}

/**
 * A link to GitHub, opened in a new tab.
 * @param {string} href
 * @param {string} label
 * @returns {HTMLElement}
 */
function githubLink(href, label) {
  const link = el("a", undefined, label);
  link.setAttribute("href", href);
  link.setAttribute("target", "_blank");
  link.setAttribute("rel", "noopener noreferrer");
  return link;
}
