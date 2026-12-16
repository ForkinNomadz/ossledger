// @ts-check
/**
 * The Rotation tab (FEAT-CR, CR-9 to CR-17).
 *
 * Who's next is computed on the server: this file draws the next six offers the rule would make, so
 * the picture and the offer cannot disagree. Each card is built once and replaced only when an action
 * changes what it says, so pausing a member never re-animates a forecast that has not moved.
 */

import { append, buttonOf, clear, el } from "../dom.js";
import { api } from "../api.js";
import { observeCharts } from "../effects.js";
import { plainReason } from "../errors.js";

/** @typedef {{ [key: string]: any }} Row */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** @param {string} iso @returns {string} */
const whenLabel = (iso) => {
  const date = new Date(String(iso));
  return Number.isNaN(date.getTime()) ? "" : `${DAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
};

/** @param {string} iso @returns {string} */
const shortDay = (iso) => {
  const date = new Date(String(iso));
  return Number.isNaN(date.getTime()) ? "" : `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
};

/** `1-week turn`, `2-week turns`, `4-week project`. @param {number} days @returns {string} */
const lengthLabel = (days) => (days >= 28 ? "4-week project" : days >= 14 ? "2-week turns" : "1-week turn");

/**
 * A ring that drains over the turn's own span. The number and the caption come from one measurement,
 * so they cannot disagree (CR-9).
 * @param {number} fraction @param {string} text @returns {HTMLElement}
 */
function ring(fraction, text) {
  const tone = fraction <= 1 / 7 ? "low" : fraction <= 3 / 7 ? "mid" : "ok";
  const wrap = el("span", `rt-ring rt-ring-${tone}`);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 36 36");
  svg.setAttribute("width", "92");
  svg.setAttribute("height", "92");
  svg.setAttribute("aria-hidden", "true");
  for (const [name, dash] of /** @type {[string, string][]} */ ([["t", ""], ["v", `${(Math.max(0.02, fraction) * 100).toFixed(1)} 100`]])) {
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("class", name);
    circle.setAttribute("cx", "18");
    circle.setAttribute("cy", "18");
    circle.setAttribute("r", "15");
    circle.setAttribute("pathLength", "100");
    if (dash !== "") circle.setAttribute("stroke-dasharray", dash);
    svg.appendChild(circle);
  }
  wrap.appendChild(svg);
  wrap.appendChild(el("b", undefined, text));
  return wrap;
}

/** @param {string} title @param {(box: HTMLElement) => void} build @returns {HTMLElement} */
function foldOut(title, build) {
  const details = el("details", "rt-fold");
  const summary = el("summary");
  summary.appendChild(el("span", "rt-fold-t", title));
  details.appendChild(summary);
  const box = el("div", "rt-fold-body");
  build(box);
  details.appendChild(box);
  return details;
}

/** The page's toast, imported lazily so this module has no cycle with the chrome. @param {string} message */
function toast(message) {
  if (message !== "") void import("../chrome.js").then((module) => module.toast(message));
}

/**
 * @param {any} pod
 * @param {any} rotation the route's answer, or null when the tab reads for itself
 * @param {{ reload?: () => void }} ctx
 * @returns {HTMLElement}
 */
export function rotationView(pod, rotation, ctx) {
  const root = el("div", "rt");
  root.setAttribute("data-card", "rotation");
  /** @type {any} */
  let data = rotation ?? null;
  const view = { mode: "list", busy: false };

  const status = el("p", "rt-loading", "Reading this pod's rotation…");
  status.setAttribute("role", "status");
  root.appendChild(status);
  const body = el("div", "rt-body");
  root.appendChild(body);

  /** @type {HTMLElement | null} */ let standingNode = null;
  /** @type {HTMLElement | null} */ let turnNode = null;
  /** @type {HTMLElement | null} */ let nextNode = null;
  /** @type {HTMLElement | null} */ let progressNode = null;

  const hour = () => `${String(data.limits.offer_hour_utc).padStart(2, "0")}:00 UTC`;

  /**
   * Run one route, then redraw only the cards the action can change: a pause cannot move the queue,
   * so the forecast is left exactly as it is (CR-17).
   * @param {() => Promise<any>} run @param {"standing" | "queue"} touches @param {string} done
   */
  const act = async (run, touches, done) => {
    if (view.busy) return;
    view.busy = true;
    try {
      await run();
      data = await api.rotation(pod.id);
      const next = standingCard();
      standingNode?.replaceWith(next);
      standingNode = next;
      if (touches === "queue") {
        for (const [node, build] of /** @type {[HTMLElement | null, () => HTMLElement][]} */ ([
          [turnNode, turnCard],
          [progressNode, progressCard],
          [nextNode, nextCard],
        ])) {
          const fresh = build();
          node?.replaceWith(fresh);
        }
        turnNode = /** @type {HTMLElement} */ (body.querySelector('[data-section="my-turn"]') ?? el("div", "rt-myturn-empty"));
        progressNode = /** @type {HTMLElement} */ (body.querySelector('[data-section="progress"]'));
        nextNode = /** @type {HTMLElement} */ (body.querySelector('[data-section="next"]'));
      }
      toast(done);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      /** @type {Record<string, string>} */
      const friendly = {
        not_now_capped: "You have passed as many turns as the window allows. Take this one, or skip the repository.",
        no_member: "Nobody can take a turn right now.",
        not_owner: "Only the repository's owner sets how long a turn on it lasts.",
        no_pull_request: "Open a pull request first (a draft is fine): an extension needs visible work.",
        limit: "You have used both extensions.",
        not_taken: "Take the turn first, then you can extend it.",
      };
      toast(friendly[message] ?? message ?? "That did not go through.");
    } finally {
      view.busy = false;
    }
  };

  /** @returns {HTMLElement} */
  const standingCard = () => {
    const card = el("section", "card rt-stand");
    card.setAttribute("data-section", "standing");
    const state = data.opted_in !== true ? "out" : data.paused === true ? "paused" : "in";
    const label = state === "in" ? "You're in the rotation" : state === "paused" ? "You're paused" : "You're not in the rotation";
    const dot = el("span", `rt-dot rt-dot-${state}`);
    dot.setAttribute("aria-hidden", "true");
    const me = el("div", "rt-stand-me");
    append(me, [dot, el("b", undefined, label)]);
    card.appendChild(me);

    if (state !== "out") {
      const used = Number(data.not_now_used ?? 0);
      const cap = Number(data.limits.not_now_cap);
      const passes = el("span", "rt-passes");
      passes.setAttribute("title", `"Not now" passes left in this ${data.limits.window_days}-day window`);
      for (let index = 0; index < cap; index += 1) passes.appendChild(el("i", index < cap - used ? "on" : ""));
      const stats = el("div", "rt-stats");
      append(stats, [
        el("span", undefined, `${data.turns_in_window} turn${Number(data.turns_in_window) === 1 ? "" : "s"} in the last ${data.limits.window_days} days`),
        passes,
        el("span", "hint", `${cap - used} of ${cap} "not now" left`),
      ]);
      card.appendChild(stats);
    }

    const acts = el("div", "rt-acts");
    if (state === "out") {
      const join = buttonOf("Join the rotation", "primary");
      join.setAttribute("data-act", "join");
      join.addEventListener("click", () => void act(() => api.rotationMe(pod.id, { opted_in: true, paused: false }), "standing", "You're in. Turns come to you in order, by the rules below."));
      acts.appendChild(join);
    } else {
      const pause = buttonOf(state === "paused" ? "Resume" : "Pause");
      pause.setAttribute("data-act", "pause");
      pause.addEventListener("click", () =>
        void act(() => api.rotationMe(pod.id, { paused: state !== "paused" }), "standing", state === "paused" ? "Resumed. You're back in the queue." : "Paused. No turn is offered to you until you resume."),
      );
      const leave = buttonOf("Leave");
      leave.setAttribute("data-act", "leave");
      leave.addEventListener("click", () => void act(() => api.rotationMe(pod.id, { opted_in: false }), "queue", "You've left the rotation. Join again any time."));
      append(acts, [pause, leave]);
    }
    card.appendChild(acts);

    const skipped = /** @type {Row[]} */ (data.skipped ?? []);
    if (skipped.length > 0) {
      const line = el("p", "rt-skipped");
      line.appendChild(document.createTextNode("You skipped: "));
      for (const repo of skipped) {
        const chip = buttonOf("", "rt-rejoin");
        append(chip, [el("span", "rt-repo", String(repo.full_name)), el("span", undefined, "rejoin")]);
        chip.setAttribute("data-act", "rejoin");
        chip.addEventListener("click", () => void act(() => api.rotationMe(pod.id, { opted_in: true }), "queue", `You're back in ${repo.full_name}'s rotation.`));
        line.appendChild(chip);
      }
      card.appendChild(line);
    }
    return card;
  };

  /** @returns {HTMLElement} */
  const turnCard = () => {
    const mine = (/** @type {Row[]} */ (data.turns)).find((turn) => turn.you === true);
    if (mine === undefined) {
      const blank = el("div", "rt-myturn-empty");
      blank.setAttribute("data-section", "my-turn");
      return blank;
    }
    const card = el("section", `card rt-myturn ${String(mine.state)}`);
    card.setAttribute("data-section", "my-turn");
    const main = el("div", "rt-myturn-main");
    main.appendChild(el("span", "rt-cap", mine.state === "offered" ? "A turn is offered to you" : "Your turn"));
    const title = el("p", "rt-myturn-t");
    append(title, [el("span", "rt-repo", String(mine.full_name)), el("span", undefined, mine.issue === null ? "" : `#${mine.issue.number} ${mine.issue.title}`)]);
    main.appendChild(title);

    if (mine.state === "offered") {
      main.appendChild(
        el("p", "hint", `Taking it claims this issue, the repository's oldest open one, so nobody else starts it. A turn here runs ${lengthLabel(Number(mine.days))}: yours ends ${whenLabel(String(mine.deadline_at))}.`),
      );
      const acts = el("div", "row rt-myturn-acts");
      const take = buttonOf("Take it", "primary");
      take.setAttribute("data-act", "take");
      take.addEventListener("click", () => void act(() => api.rotationAccept(pod.id), "queue", "Taken. The issue is claimed for you."));
      const left = Number(data.limits.not_now_cap) - Number(data.not_now_used ?? 0);
      const notNow = buttonOf(`Not now (${left} left)`);
      notNow.setAttribute("data-act", "not-now");
      notNow.disabled = left <= 0;
      notNow.addEventListener("click", () => void act(() => api.rotationNotNow(pod.id), "queue", "Passed. It goes to the next person; you stay in the rotation."));
      const skip = buttonOf("Skip this repo");
      skip.setAttribute("data-act", "skip");
      skip.addEventListener("click", () => void act(() => api.rotationSkip(pod.id), "queue", `You've left ${mine.full_name}'s rotation. Rejoin it any time.`));
      append(acts, [take, notNow, skip]);
      main.appendChild(acts);
    } else {
      main.appendChild(
        el("p", "hint", "It counts when its pull request is merged, or when you finish a pod review in this repository, and earns credits like any task. If the time runs out it goes back to the queue, with no penalty."),
      );
      const acts = el("div", "row rt-myturn-acts");
      if (mine.issue !== null) {
        const link = el("a", "rt-link", `Open issue #${mine.issue.number} on GitHub`);
        // The URL the sync stored, never one built here: the interface holds no absolute address (M2u).
        link.setAttribute("href", String(mine.issue.url));
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener");
        acts.appendChild(link);
      }
      const extend = buttonOf(`Extend ${data.limits.extension_days} days (${mine.extensions_left} left)`, "primary");
      extend.setAttribute("data-act", "extend");
      extend.disabled = mine.can_extend !== true;
      if (mine.can_extend !== true) extend.setAttribute("title", "Needs an open pull request (a draft is fine)");
      extend.addEventListener("click", () => void act(() => api.extendTurn(pod.id), "queue", "Extended by a week. The forecast has moved to match."));
      acts.appendChild(extend);
      main.appendChild(acts);
    }

    const span = Math.max(1, Number(mine.span_days));
    const leftDays = Math.max(0, (Date.parse(String(mine.deadline_at)) - Date.now()) / 86_400_000);
    const number = leftDays >= 1 ? `${Math.floor(leftDays)}d` : `${Math.max(1, Math.round(leftDays * 24))}h`;
    const caption = leftDays >= 1 ? `${Math.floor(leftDays)} day${Math.floor(leftDays) === 1 ? "" : "s"} left` : `${Math.max(1, Math.round(leftDays * 24))} hours left`;
    const right = el("div", "rt-myturn-ring");
    append(right, [ring(leftDays / span, number), el("span", "hint", `${caption} of ${span}`)]);
    append(card, [main, right]);
    return card;
  };

  /** @returns {HTMLElement} */
  const nextCard = () => {
    const card = el("section", "card rt-next");
    card.setAttribute("data-section", "next");
    const head = el("div", "rt-next-h");
    const titles = el("div");
    append(titles, [
      el("h2", undefined, "Who's next"),
      el("p", "hint", `Offers go out automatically at ${hour()} every night, in this order. A forecast: dates are the latest each can happen, assuming open turns run to their last day; an early merge brings them forward.`),
    ]);
    const segmented = el("div", "rt-seg");
    segmented.setAttribute("role", "group");
    segmented.setAttribute("aria-label", "View");
    for (const [value, name] of /** @type {[string, string][]} */ ([["list", "List"], ["calendar", "Calendar"]])) {
      const chip = buttonOf(name, "rt-seg-b");
      chip.setAttribute("aria-pressed", String(view.mode === value));
      chip.dataset.value = value;
      chip.addEventListener("click", () => {
        view.mode = value;
        segmented.querySelectorAll(".rt-seg-b").forEach((node) => {
          const button = /** @type {HTMLElement} */ (node);
          button.setAttribute("aria-pressed", String(button.dataset.value === value));
        });
        const swap = value === "list" ? listView() : calendarView();
        card.querySelector(".rt-next-body")?.replaceWith(swap);
      });
      segmented.appendChild(chip);
    }
    append(head, [titles, segmented]);
    card.appendChild(head);

    if ((/** @type {Row[]} */ (data.repos)).length === 0) {
      const blank = el("div", "rt-empty rt-next-body");
      append(blank, [el("b", undefined, "Nothing to forecast yet"), el("p", undefined, "Once a repository's owner opts it in and members join, the next offers appear here, each with the night it goes out.")]);
      card.appendChild(blank);
      return card;
    }
    card.appendChild(view.mode === "list" ? listView() : calendarView());
    for (const line of poolNote()) card.appendChild(line);
    return card;
  };

  /** @returns {HTMLElement} */
  const listView = () => {
    const box = el("div", "rt-next-body");
    const offers = /** @type {Row[]} */ (data.forecast.offers);
    const list = el("ol", "rt-fc");
    offers.forEach((offer, index) => {
      const tonight = Date.parse(String(offer.at)) - Date.now() < 86_400_000;
      const li = el("li", `rt-fc-row${index === 0 ? " first" : ""}${offer.login === data.you ? " me" : ""}`);
      li.dataset.key = `fc-${index}`;
      const when = el("div", "rt-fc-when");
      append(when, [
        el("b", undefined, tonight ? "Tonight" : whenLabel(String(offer.at))),
        el("span", "hint", tonight ? `${whenLabel(String(offer.at))}, ${hour()}` : `${hour()} at the latest`),
      ]);
      const match = el("div", "rt-fc-match");
      const repo = el("span", "rt-fc-repo");
      append(repo, [el("span", "rt-repo", String(offer.repo)), el("span", `rt-len${Number(offer.days) >= 28 ? " long" : ""}`, lengthLabel(Number(offer.days)))]);
      append(match, [repo, el("span", "rt-fc-arrow", "→"), el("b", "rt-fc-who", String(offer.login))]);
      const why = el("div", "rt-fc-why");
      if (offer.after !== null && offer.after !== undefined) {
        why.appendChild(el("span", "rt-after", `After ${String(offer.after)}${offer.after_at === null ? "" : ` (${shortDay(String(offer.after_at))})`}`));
      }
      why.appendChild(el("span", "rt-why", `Why ${offer.login === data.you ? "you" : String(offer.login)}: ${String(offer.reason)}`));
      const others = /** @type {string[]} */ (offer.others ?? []);
      if (others.length > 0) why.appendChild(el("span", "hint", `If ${offer.login === data.you ? "you pass" : `${offer.login} passes`}: ${others.join(", then ")}`));
      append(li, [el("span", "rt-fc-pos", String(index + 1)), when, match, why]);
      if (index === 0 && tonight) {
        const now = buttonOf("Offer now", "rt-now");
        now.setAttribute("data-act", "offer-now");
        now.setAttribute("title", "Send this offer now instead of waiting for tonight");
        now.addEventListener("click", () => void act(() => api.rotationNext(pod.id), "queue", `Offered ${offer.repo} to ${offer.login} now.`));
        li.appendChild(now);
      }
      list.appendChild(li);
    });
    if (offers.length === 0) list.appendChild(el("li", "rt-none", "Nobody can be offered a turn: everyone is paused, on a turn, or has skipped the free repositories."));
    box.appendChild(list);

    const stuck = /** @type {Row[]} */ (data.forecast.stuck ?? []);
    if (stuck.length > 0) {
      const section = el("div", "rt-stuck");
      section.appendChild(el("span", "rt-cap", "Can't be offered tonight"));
      for (const repo of stuck) {
        const line = el("p", "rt-stuck-row");
        append(line, [
          el("span", "rt-repo", String(repo.full_name)),
          el(
            "span",
            undefined,
            repo.expected === null || repo.expected === undefined
              ? "Nobody in the pod can take it. The pod's owner has been told."
              : `Nobody able is free (owner, skipped, paused or on a turn). Expected to go to ${repo.expected_login} on ${shortDay(String(repo.expected))}.`,
          ),
        ]);
        section.appendChild(line);
      }
      box.appendChild(section);
    }
    return box;
  };

  /** Each member's next five weeks and one week back. @returns {HTMLElement} */
  const calendarView = () => {
    const DAY = 86_400_000;
    const now = Date.now();
    const from = now - 7 * DAY;
    const to = now + 35 * DAY;
    /** @param {number} at @returns {number} */
    const x = (at) => ((Math.min(to, Math.max(from, at)) - from) / (to - from)) * 100;
    const box = el("div", "rt-next-body rt-cal");

    const ruler = el("div", "rt-cal-row rt-cal-ruler");
    ruler.appendChild(el("span", "rt-cal-name"));
    const scale = el("div", "rt-cal-track");
    for (let week = 0; week <= 5; week += 1) {
      const at = from + week * 7 * DAY;
      const tick = el("span", `rt-tick${week === 0 ? " first" : week === 5 ? " last" : ""}${week === 1 ? " today" : ""}`, week === 1 ? "Today" : shortDay(new Date(at).toISOString()));
      tick.style.left = `${x(at)}%`;
      scale.appendChild(tick);
    }
    ruler.appendChild(scale);
    box.appendChild(ruler);

    const offers = /** @type {Row[]} */ (data.forecast.offers);
    for (const member of /** @type {Row[]} */ (data.members)) {
      const row = el("div", `rt-cal-row${member.you === true ? " me" : ""}`);
      const name = el("span", "rt-cal-name");
      name.appendChild(el("span", undefined, String(member.login)));
      if (member.paused === true) name.appendChild(el("span", "hint", "paused"));
      const track = el("div", "rt-cal-track");
      const today = el("span", "rt-today");
      today.setAttribute("title", "Today");
      track.appendChild(today);

      /** @type {Row[]} */
      const bars = [
        ...(/** @type {Row[]} */ (data.turns))
          .filter((turn) => turn.login === member.login)
          .map((turn) => ({
            repo: String(turn.full_name),
            from: Date.parse(String(turn.deadline_at)) - Number(turn.span_days) * DAY,
            to: Date.parse(String(turn.deadline_at)),
            kind: turn.state === "accepted" ? "accepted" : "offered",
            label: `${turn.full_name}: ${turn.state === "accepted" ? "working on it" : "deciding"} until ${shortDay(String(turn.deadline_at))}`,
          })),
        ...offers
          .filter((offer) => offer.login === member.login)
          .map((offer) => ({
            repo: String(offer.repo),
            from: Date.parse(String(offer.at)),
            to: Date.parse(String(offer.at)) + Number(offer.days) * DAY,
            kind: "forecast",
            label: `${offer.repo}: expected from ${shortDay(String(offer.at))} for ${lengthLabel(Number(offer.days))}`,
          })),
      ];
      bars.forEach((bar, index) => {
        const node = el("span", `rt-cal-bar k-${String(bar.kind)}`);
        node.style.left = `${x(Number(bar.from))}%`;
        node.style.width = `${Math.max(2, x(Number(bar.to)) - x(Number(bar.from)))}%`;
        node.setAttribute("title", String(bar.label));
        node.setAttribute("tabindex", "0");
        node.dataset.key = `cal-${member.login}-${index}`;
        const label = el("span", "rt-cal-l", String(bar.repo).split("/")[1] ?? String(bar.repo));
        // A bar that started before today puts its label after the today line, so the line never cuts it.
        if (Number(bar.from) < now && Number(bar.to) > now) {
          label.style.marginLeft = `calc(${Math.round(((x(now) - x(Number(bar.from))) / Math.max(1, x(Number(bar.to)) - x(Number(bar.from)))) * 100)}% + 2px)`;
        }
        if (Number(bar.from) < from) node.classList.add("cont");
        node.appendChild(label);
        track.appendChild(node);
      });
      if (member.paused === true) {
        const chip = el("span", "rt-cal-paused");
        chip.appendChild(el("span", undefined, "Paused"));
        track.appendChild(chip);
      }
      append(row, [name, track]);
      box.appendChild(row);
    }

    const legend = el("ul", "legend rt-legend");
    for (const [kind, label] of /** @type {[string, string][]} */ ([
      ["accepted", "On a turn now"],
      ["offered", "Offered, deciding"],
      ["forecast", "Expected next (forecast)"],
    ])) {
      const li = el("li");
      append(li, [el("i", `rt-sw k-${kind}`), document.createTextNode(label)]);
      legend.appendChild(li);
    }
    box.appendChild(legend);
    return box;
  };

  /** What long work does to the queue, said plainly. @returns {HTMLElement[]} */
  const poolNote = () => {
    const members = /** @type {Row[]} */ (data.members);
    const inQueue = members.filter((member) => member.opted_in === true && member.paused !== true);
    const bits = (/** @type {Row[]} */ (data.turns))
      .filter((turn) => Number(turn.span_days) >= 14)
      .map((turn) => `${turn.login} is on a ${lengthLabel(Number(turn.days))} on ${turn.full_name} until ${shortDay(String(turn.deadline_at))}`);
    for (const member of members) if (member.paused === true) bits.push(`${member.login} is paused`);
    if (bits.length === 0) return [];
    return [el("p", "rt-pool", `${inQueue.length} of ${members.length} members are in the queue. ${bits.join("; ")}, so repositories come round to the same people more often until then.`)];
  };

  /** @returns {HTMLElement} */
  const progressCard = () => {
    const card = el("section", "card rt-prog");
    card.setAttribute("data-section", "progress");
    const head = el("div", "ch");
    head.appendChild(el("h2", undefined, "Turns in progress"));
    card.appendChild(head);
    const turns = /** @type {Row[]} */ (data.turns);
    if (turns.length === 0) {
      card.appendChild(el("p", "hint", "No turns are open."));
      return card;
    }
    const list = el("ul", "rt-prog-list");
    for (const turn of turns) {
      const span = Math.max(1, Number(turn.span_days));
      const li = el("li", `rt-prog-row${turn.you === true ? " me" : ""}${span >= 14 ? " long" : ""}`);
      li.dataset.key = `prog-${turn.id}`;
      const top = el("div", "rt-prog-top");
      append(top, [
        el("span", "rt-repo", String(turn.full_name)),
        el("b", undefined, String(turn.login)),
        el("span", `rt-badge rt-state-${turn.state === "accepted" ? "working" : "deciding"}`, turn.state === "accepted" ? "Working on it" : "Deciding"),
        el("span", "rt-prog-issue", turn.issue === null ? "" : `#${turn.issue.number} ${turn.issue.title}`),
      ]);
      li.appendChild(top);

      const track = el("div", "rt-track");
      track.setAttribute("role", "img");
      track.setAttribute("aria-label", `Day ${turn.day_of} of ${span}`);
      const fill = el("i", "rt-track-fill");
      fill.style.width = `${Math.min(100, (Number(turn.day_of) / span) * 100)}%`;
      track.appendChild(fill);
      for (let week = 7; week < span; week += 7) {
        const tick = el("span", "rt-track-tick");
        tick.style.left = `${(week / span) * 100}%`;
        track.appendChild(tick);
      }
      if (Number(turn.extensions_used) > 0) {
        const extension = el("span", "rt-track-ext");
        extension.style.left = `${(Number(turn.days) / span) * 100}%`;
        track.appendChild(extension);
      }
      li.appendChild(track);

      const facts = el("div", "rt-prog-facts");
      append(facts, [
        el("span", undefined, `Day ${turn.day_of} of ${span} · ends ${whenLabel(String(turn.deadline_at))}`),
        el("span", `rt-ext${Number(turn.extensions_used) > 0 ? " on" : ""}`, `Extended ${turn.extensions_used} of ${data.limits.max_extensions}`),
        turn.pull_request === null
          ? el("span", "hint", "No pull request yet")
          : el("span", undefined, `${turn.pull_request.draft === true ? "Draft" : "Open"} pull request #${turn.pull_request.number}`),
        turn.state !== "accepted"
          ? el("span", "hint", "Waiting for an answer")
          : turn.quiet === true
            ? el("span", "rt-warn", `Quiet for ${turn.activity_days} days`)
            : el("span", "rt-active", Number(turn.activity_days) === 0 ? "Active today" : `Active ${turn.activity_days} day${Number(turn.activity_days) === 1 ? "" : "s"} ago`),
      ]);
      li.appendChild(facts);
      list.appendChild(li);
    }
    card.appendChild(list);
    return card;
  };

  /** Recently, and a repository owner's turn lengths. @returns {HTMLElement} */
  const lowerCards = () => {
    const wrapper = el("div", "rt-lower");
    const feed = el("section", "card rt-feed");
    feed.setAttribute("data-section", "recent");
    feed.appendChild(el("h2", undefined, "Recently"));
    const recent = /** @type {Row[]} */ (data.recent);
    if (recent.length === 0) {
      feed.appendChild(el("p", "hint", "Nothing yet."));
    } else {
      const list = el("ul", "rt-feed-list");
      for (const row of recent) {
        const li = el("li", `k-${String(row.state)}`);
        li.dataset.key = `feed-${row.full_name}-${row.at}`;
        append(li, [
          el("span", "rt-feed-i", row.state === "completed" ? "✓" : "⧗"),
          el("span", "rt-repo", String(row.full_name)),
          el("span", undefined, String(row.login)),
          el("span", undefined, row.state === "completed" ? "finished their turn" : "went back to the queue"),
          el("span", "hint", String(row.at)),
        ]);
        list.appendChild(li);
      }
      feed.appendChild(list);
    }
    wrapper.appendChild(feed);

    const mine = (/** @type {Row[]} */ (data.repos)).filter((repo) => repo.can_set_length === true);
    if (mine.length > 0) {
      const own = el("section", "card rt-own");
      own.setAttribute("data-section", "your-repos");
      own.appendChild(el("h2", undefined, "Your repos in the rotation"));
      own.appendChild(el("p", "hint", "As a repository's owner you set how long a turn on it lasts. Use four weeks for long projects; the forecast above updates straight away."));
      for (const repo of mine) {
        const row = el("div", "rt-own-row");
        const id = `len-${String(repo.id).replace(/\W/g, "-")}`;
        const label = el("label", "rt-own-l", "Turn length");
        label.setAttribute("for", id);
        const select = document.createElement("select");
        select.id = id;
        select.className = "rt-select";
        select.setAttribute("data-repo", String(repo.id));
        for (const days of /** @type {number[]} */ (data.limits.turn_lengths)) {
          const option = document.createElement("option");
          option.value = String(days);
          option.textContent = lengthLabel(days);
          option.selected = Number(repo.turn_days) === Number(days);
          select.appendChild(option);
        }
        select.addEventListener("change", () => {
          const days = Number(select.value);
          void act(() => api.setTurnLength(pod.id, String(repo.id), days), "queue", `Turns on ${repo.full_name} now last ${lengthLabel(days)}. Turns already running keep their length.`);
        });
        append(row, [el("span", "rt-repo", String(repo.full_name)), label, select, el("span", "hint", `${repo.turns} turns so far${Number(repo.skips) > 0 ? ` · skipped ${repo.skips}×` : ""}`)]);
        own.appendChild(row);
      }
      wrapper.appendChild(own);
    }
    return wrapper;
  };

  /** @returns {HTMLElement} */
  const rulesCard = () => {
    const card = el("section", "card rt-rules");
    card.setAttribute("data-section", "rules");
    card.appendChild(
      foldOut("How the rotation decides", (box) => {
        const list = el("ol", "rt-rule-list");
        for (const [title, detail] of /** @type {[string, string][]} */ ([
          ["When offers go out", `Automatically every night at ${hour()}. Any member can send tonight's offer early.`],
          ["Which repository is next", "The free repository served longest ago. Nobody can jump the queue."],
          ["Who it's offered to", `Whoever has had the fewest turns in the last ${data.limits.window_days} days, then whoever has waited longest. Never the repository's owner, anyone paused, anyone who skipped that repository, or anyone already on a turn.`],
          ["How long a turn lasts", "Set by each repository's owner: one week, two weeks, or four weeks for a long project."],
          ["Needing more time", `With an open pull request (a draft is fine) you can extend by ${data.limits.extension_days} days, up to ${data.limits.max_extensions} times.`],
          ["Gone quiet", `If a turn shows no activity for ${data.limits.quiet_days} days the pod sees it flagged; at ${data.limits.quiet_return_days} days it goes back to the queue, so a long project can't block a repository.`],
          ["Not now and Skip", `"Not now" passes one turn and keeps your place (${data.limits.not_now_cap} per ${data.limits.window_days} days). "Skip" leaves that repository's rotation until you rejoin.`],
          ["When it counts", "When its pull request is merged, or you finish a pod review in that repository. It earns credits like any task."],
        ])) {
          const li = el("li");
          append(li, [el("b", undefined, title), el("span", undefined, detail)]);
          list.appendChild(li);
        }
        box.appendChild(list);
      }),
    );
    return card;
  };

  const render = () => {
    clear(body);
    standingNode = standingCard();
    turnNode = turnCard();
    nextNode = nextCard();
    progressNode = progressCard();
    append(body, [standingNode, turnNode, nextNode, progressNode, lowerCards(), rulesCard()]);
    const main = /** @type {HTMLElement | null} */ (document.getElementById("main"));
    if (main !== null) observeCharts(main, main);
    root.setAttribute("data-settled", "");
  };

  /** @param {unknown} error */
  const fail = (error) => {
    clear(body);
    const card = el("section", "card rt-fail");
    card.appendChild(el("h2", undefined, "The rotation could not be read"));
    card.appendChild(el("p", "hint", plainReason(error)));
    const retry = buttonOf("Try again", "primary");
    retry.addEventListener("click", () => void start());
    card.appendChild(retry);
    body.appendChild(card);
  };

  async function start() {
    if (data === null) {
      clear(body);
      status.textContent = "Reading this pod's rotation…";
      root.appendChild(status);
      try {
        data = await api.rotation(pod.id);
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
