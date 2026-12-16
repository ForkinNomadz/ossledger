// @ts-check
/**
 * The Lessons page: your own lessons, newest first, each one either private or offered to the
 * Standard; and, for the instance owner only, the approval queue of anonymised drafts.
 *
 * Two rules the page keeps visible in its own words:
 *   - a lesson is private until its author offers it, and offering sends an anonymised draft;
 *   - the owner approves the method, never the person: the queue shows the draft and nothing
 *     about who wrote it.
 *
 * Every figure is the server's. The page never counts anything itself.
 */

import { buttonOf, el, empty, table } from "../dom.js";
import { toast } from "../chrome.js";
import { api } from "../api.js";
import { pageHeader } from "./common.js";

/**
 * @typedef {object} LessonsCtx
 * @property {() => void} reload
 * @property {() => void} signOut
 */

/**
 * @param {any} payload
 * @param {LessonsCtx} ctx
 * @returns {HTMLElement[]}
 */
export function render(payload, ctx) {
  const lessons = payload.lessons ?? {};
  const queue = payload.queue ?? null;
  const cards = [pageHeader("Lessons", "Short notes on what you would do differently, saved from your own pull requests. They are private unless you choose to share one.")];

  if (queue !== null && Array.isArray(queue.rows)) cards.push(queueCard(queue, ctx));
  cards.push(ownCard(lessons, ctx));
  cards.push(standardCard());
  return cards;
}

/**
 * The member's own lessons, with the offer switch on each row.
 * @param {any} lessons
 * @param {LessonsCtx} ctx
 * @returns {HTMLElement}
 */
function ownCard(lessons, ctx) {
  const card = el("section", "card");
  // The guided tour points at it (T2-4, step "lessons").
  card.setAttribute("data-card", "lessons");
  const head = el("div", "ch");
  head.appendChild(el("h2", undefined, "Your lessons"));
  head.appendChild(el("span", "hint", lessons.total_display ?? "0"));
  card.appendChild(head);

  /** @type {any[]} */
  const rows = lessons.rows ?? [];
  if (rows.length === 0) {
    card.appendChild(
      empty("No lessons yet. Open any pull request and choose \"Save a lesson\", for example after a maintainer asks for changes."),
    );
    return card;
  }

  const body = rows.map((row) => {
    const first = el("div");
    first.appendChild(el("span", undefined, row.text));
    first.appendChild(el("span", "hint blk", `${row.from} · ${row.created_display}`));

    const where = el("div");
    where.appendChild(el("span", "hint", row.target === "app" ? "This platform" : "Contributing well"));
    if (row.approved === true) where.appendChild(el("span", "hint blk", `Approved ${row.approved_display}`));
    if (typeof row.publish_display === "string" && row.publish_display !== "") {
      const status = el("span", "hint blk", row.publish_display);
      if (typeof row.upstream_pr_url === "string" && row.upstream_pr_url !== "") {
        const link = el("a", undefined, " the pull request");
        link.setAttribute("href", row.upstream_pr_url);
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener");
        status.appendChild(link);
      }
      where.appendChild(status);
    }

    // The offer switch. Approved lessons cannot be taken back: the draft has been read.
    const offer = el("div");
    if (row.approved === true) {
      offer.appendChild(el("span", "hint", "Offered and approved"));
    } else {
      const label = el("label", "check");
      const box = /** @type {HTMLInputElement} */ (el("input"));
      box.type = "checkbox";
      box.checked = row.opt_in === true;
      box.setAttribute("data-share", row.id);
      box.addEventListener("change", () => {
        void setOffer(row.id, box.checked, ctx);
      });
      label.appendChild(box);
      label.appendChild(document.createTextNode(" Offer it to the Standard"));
      offer.appendChild(label);
    }
    return [first, where, offer];
  });

  card.appendChild(table(["Lesson", "Where it goes", "Share"], body));
  card.appendChild(
    el(
      "p",
      "hint",
      "Offering a lesson sends an anonymised draft to the project owner. Nothing is published unless they approve it.",
    ),
  );
  return card;
}

/**
 * The owner's queue: anonymised drafts, one button each.
 * @param {any} queue
 * @param {LessonsCtx} ctx
 * @returns {HTMLElement}
 */
function queueCard(queue, ctx) {
  const card = el("section", "card");
  const head = el("div", "ch");
  head.appendChild(el("h2", undefined, "Waiting for your decision"));
  head.appendChild(el("span", "hint", queue.total_display ?? "0"));
  card.appendChild(head);
  const note = String(queue.note ?? "");
  /** @type {any[]} */
  const rows = queue.rows ?? [];
  if (rows.length === 0) {
    // FP-6: the server's own sentence for an empty queue is the empty state itself. It used to be
    // drawn once as the hint above and again as the empty line, so the member read it twice.
    card.appendChild(empty(note === "" ? "Nothing is waiting for a decision." : note));
  } else {
    if (note !== "") card.appendChild(el("p", "hint", note));
    for (const row of rows) {
      const block = el("div", "card-inner");
      const title = el("div", "ch");
      title.appendChild(el("h3", undefined, row.target === "app" ? "A platform lesson" : "A contributor-practice lesson"));
      title.appendChild(el("span", "hint", row.created_display));
      block.appendChild(title);

      const draft = el("pre", "draft");
      draft.appendChild(document.createTextNode(String(row.draft ?? "")));
      block.appendChild(draft);

      const actions = el("div", "row");
      const approve = buttonOf("Approve and open it", "primary");
      approve.setAttribute("data-approve", row.id);
      approve.addEventListener("click", () => {
        void approveDraft(row.id, ctx);
      });
      actions.appendChild(approve);
      block.appendChild(actions);
      card.appendChild(block);
    }
  }

  const recent = queue.approved_recently ?? [];
  if (recent.length > 0) {
    card.appendChild(el("h3", undefined, "Decided recently"));
    const list = el("ul", "events");
    for (const row of recent) {
      const item = el("li");
      item.appendChild(el("b", undefined, `${row.target === "app" ? "A platform lesson" : "A contributor-practice lesson"}: ${row.publish_display}`));
      item.appendChild(el("span", undefined, row.approved_display));
      if (typeof row.pr_url === "string" && row.pr_url !== "") {
        const link = el("a", undefined, " the pull request");
        link.setAttribute("href", row.pr_url);
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener");
        item.appendChild(link);
      }
      list.appendChild(item);
    }
    card.appendChild(list);
  }

  return card;
}

/**
 * What the Standard is, in the page's own words (the reference's right-hand card).
 * @returns {HTMLElement}
 */
function standardCard() {
  const card = el("section", "card");
  card.appendChild(el("h2", undefined, "The Contributor Standard"));
  card.appendChild(
    el(
      "p",
      "hint",
      "The set of skills and rules this project publishes for contributing well. The repository's own rules " +
        "always come first; these fill the gaps. Lessons that are approved are added to the Standard so the " +
        "whole group benefits.",
    ),
  );
  return card;
}

/**
 * @param {string} id
 * @param {boolean} optIn
 * @param {LessonsCtx} ctx
 * @returns {Promise<void>}
 */
async function setOffer(id, optIn, ctx) {
  try {
    const result = await api.lessonOptIn(id, optIn);
    toast(
      optIn === true
        ? "Offered to the Standard. The owner reviews it before anything is published."
        : "No longer offered.",
    );
    // The draft itself is worth showing the member: it is exactly what would leave their account.
    if (optIn === true && typeof result.draft === "string") ctx.reload();
    else ctx.reload();
  } catch (error) {
    toast(error instanceof Error ? error.message : "That did not go through.");
    ctx.reload();
  }
}

/**
 * @param {string} id
 * @param {LessonsCtx} ctx
 * @returns {Promise<void>}
 */
async function approveDraft(id, ctx) {
  try {
    const result = await api.approveLesson(id);
    if (result.publish_status === "opened") toast("Approved. The pull request is open.");
    else if (result.publish_status === "manual") toast("Approved. Open the draft by hand when you are ready.");
    else toast(`Approved, but opening it failed: ${String(result.reason ?? "see the row")}`);
    ctx.reload();
  } catch (error) {
    toast(error instanceof Error ? error.message : "That did not go through.");
  }
}
