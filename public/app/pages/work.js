// @ts-check
/**
 * Find work: the open issues across a pod's repositories, with who has claimed what (D16, D22).
 *
 * The design's page, to the parts this platform can feed: the issue list with its labels and
 * claim action, the caller's own claims with their day count, and the pod's repos with their
 * open-issue counts and whose connection refreshed them.
 *
 * Two rules are visible here rather than only in the server: a claimed issue shows who holds it
 * and cannot be claimed twice (the second attempt is a 409), and a claim says how long it has
 * to run - fourteen days, released by itself if no pull request is linked.
 */

import { buttonOf, el, empty, table, text } from "../dom.js";
import { api } from "../api.js";
import { toast } from "../chrome.js";
import { pageHeader } from "./common.js";
// FEAT-1 (D22): the followed-repos section, which is the member's own and not the pod's.
import { followedSection } from "./followed.js";

/** @typedef {{ reload: () => void }} WorkCtx */

/**
 * @param {any} payload
 * @param {WorkCtx} ctx
 * @returns {HTMLElement[]}
 */
export function render(payload, ctx) {
  const children = [];

  if ((payload.pods?.spaces ?? []).length === 0) {
    children.push(
      pageHeader(
        "Find work",
        "Open issues, with nobody assigned, in the repos you follow - and, when your pod tracks one, what the pod has claimed.",
      ),
      // FEAT-1: a member with no pod still has their own followed repositories, so the page is
      // never empty for a reason that has nothing to do with them.
      ...followedSection(payload, ctx, "work"),
      noPodCard(),
    );
    return children;
  }

  children.push(
    pageHeader(
      "Find work",
      "Open issues in the repositories your pod tracks. Claim one to tell the pod you are on it; a claim lasts 14 days and is released by itself if no pull request is linked.",
      [reposNav(payload)],
    ),
  );

  children.push(issuesCard(payload, ctx));
  children.push(claimsCard(payload, ctx));
  children.push(reposCard(payload));
  // FEAT-1: the member's own followed repositories, beside the pod's work and separate from it.
  children.push(...followedSection(payload, ctx, "work"));

  return children;
}

/** @param {any} payload */
function reposNav(payload) {
  const strip = el("div", "tabs");
  const tabs = [
    { key: "all", label: "All repos" },
    { key: "mine", label: "My claims" },
  ];
  for (const tab of tabs) {
    const link = el("a", (payload.filter ?? "all") === tab.key ? "on" : "", tab.label);
    link.setAttribute("href", tab.key === "mine" ? "#/work/mine" : "#/work");
    if ((payload.filter ?? "all") === tab.key) link.setAttribute("aria-current", "page");
    strip.appendChild(link);
  }
  return strip;
}

/**
 * The issue list. A claimed row names its holder and offers Release only to the holder or the
 * pod owner; everything else offers Claim.
 * @param {any} payload
 * @param {WorkCtx} ctx
 */
function issuesCard(payload, ctx) {
  const card = el("section", "card");
  card.setAttribute("data-card", "issues");
  card.appendChild(el("h2", undefined, "Open issues"));
  card.appendChild(
    el("p", "hint", `${payload.tasks_display ?? "0"} open · ${payload.free_display ?? "0"} free · ${payload.claimed_display ?? "0"} claimed`),
  );

  const tasks = payload.tasks ?? [];
  if (tasks.length === 0) {
    card.appendChild(
      empty(
        payload.nobody_sharing === true
          ? "Nobody is sharing yet."
          : "No open issues are stored for this pod's repositories yet. They arrive with the nightly refresh.",
      ),
    );
    return card;
  }

  // FP-3 (B3): what a task is worth, where that number came from, what finishes it, and a way to
  // put the most valuable first. Every figure is the server's: the page never works out points.
  let sortBy = "issue";
  const tools = el("div", "tools");
  const sortLabel = el("label", undefined, "Sort by ");
  const sort = /** @type {HTMLSelectElement} */ (el("select"));
  sort.setAttribute("data-work-sort", "");
  sort.setAttribute("aria-label", "Sort the open issues");
  for (const option of [
    { value: "issue", label: "Issue order" },
    { value: "points", label: "Points, high to low" },
  ]) {
    const item = /** @type {HTMLOptionElement} */ (el("option", undefined, option.label));
    item.value = option.value;
    item.selected = sortBy === option.value;
    sort.appendChild(item);
  }
  sortLabel.appendChild(sort);
  tools.appendChild(sortLabel);
  card.appendChild(tools);

  const HEAD = ["Issue", "Labels", "Points", "Claim", ""];
  const ordered = () => {
    if (sortBy !== "points") return tasks;
    // Ties keep the server's order (the sort is stable), and a task with no points sits last.
    return [...tasks].sort(
      /** @param {any} left @param {any} right */
      (left, right) => Number(right.points ?? -1) - Number(left.points ?? -1),
    );
  };
  const draw = () => table(HEAD, ordered().map(/** @param {any} task */ (task) => cellsFor(task, payload, ctx)), {
    headClassName: ["", "", "", "", "a"],
  });
  let grid = draw();
  card.appendChild(grid);
  sort.addEventListener("change", () => {
    sortBy = sort.value;
    const next = draw();
    grid.replaceWith(next);
    grid = next;
  });

  return card;
}

/** Where a task's points came from, in the member's words (FP-3). The server sends the key. */
const POINTS_SOURCE = {
  owner: "set by the pod owner",
  label: "from a points label",
  claim: "the points agreed when it was claimed",
};

/**
 * One open issue's row: the issue with its done-when line, its labels, what it is worth and where
 * that came from, who holds it, and the one action the caller may take.
 * @param {any} task
 * @param {any} payload
 * @param {WorkCtx} ctx
 * @returns {(Node | { node: Node, className?: string })[]}
 */
function cellsFor(task, payload, ctx) {
  const issue = el("div");
  const link = el("a", undefined, task.title);
  link.setAttribute("href", task.url);
  link.setAttribute("target", "_blank");
  link.setAttribute("rel", "noopener");
  issue.appendChild(link);
  issue.appendChild(el("span", "hint blk", `${task.repo} #${task.issue_number}`));
  if (typeof task.done_when === "string" && task.done_when !== "") {
    const done = el("span", "hint blk", `Done when: ${task.done_when}`);
    done.setAttribute("data-done-when", "");
    issue.appendChild(done);
  }

  const labels = el("span");
  labels.appendChild(
    text((task.labels ?? []).length === 0 ? "none" : (task.labels ?? []).slice(0, 2).join(", ")),
  );

  const points = el("div");
  if (task.points === null || task.points === undefined || task.points_source === "none") {
    points.appendChild(el("span", "hint", "No points"));
  } else {
    points.appendChild(el("b", undefined, String(task.points_display ?? "")));
    const note = POINTS_SOURCE[/** @type {keyof typeof POINTS_SOURCE} */ (String(task.points_source ?? ""))] ?? "";
    if (note !== "") points.appendChild(el("span", "hint blk", note));
  }

  const claim = el("span");
  if (task.claimed_by === null) claim.appendChild(el("span", "hint", "Unclaimed"));
  else {
    claim.appendChild(text(task.claimed_by));
    if (task.mine === true) claim.appendChild(el("span", "hint", " (you)"));
    claim.appendChild(el("span", "hint blk", task.claim_days_display ?? ""));
  }

  const action = el("span");
  if (task.claimed_by === null) {
    const button = buttonOf("Claim");
    button.addEventListener("click", async () => {
      try {
        await api.claimTask(payload.pod.id, task.repo, task.issue_number);
        toast("Claimed. The pod can see you are on it.");
        ctx.reload();
      } catch (error) {
        const message = error instanceof Error ? error.message : "That issue could not be claimed.";
        toast(message === "already_claimed" ? "Somebody is already on that issue." : message);
      }
    });
    action.appendChild(button);
  } else if (task.mine === true || payload.can_release === true) {
    const button = buttonOf("Release claim");
    button.addEventListener("click", async () => {
      try {
        await api.releaseTask(payload.pod.id, task.claim_id);
        toast("Released. The issue is free for somebody else.");
        ctx.reload();
      } catch (error) {
        toast(error instanceof Error ? error.message : "That claim could not be released.");
      }
    });
    action.appendChild(button);
  }

  return [{ node: issue }, { node: labels }, { node: points }, { node: claim }, { node: action, className: "a" }];
}

/**
 * The caller's own claims, with their day count. This is the card the design puts beside the
 * list: what you said you would do, and how long you have.
 * @param {any} payload
 * @param {WorkCtx} ctx
 */
function claimsCard(payload, ctx) {
  const card = el("section", "card");
  card.setAttribute("data-card", "claims");
  const mine = (payload.tasks ?? []).filter(/** @param {any} task */ (task) => task.mine === true);

  card.appendChild(el("h2", undefined, "Your claims"));
  card.appendChild(el("p", "hint", `${mine.length}`));
  if (mine.length === 0) {
    card.appendChild(empty("You have not claimed anything yet."));
    return card;
  }

  card.appendChild(
    table(
      [],
      mine.map(/** @param {any} task */ (task) => {
        const label = el("div");
        label.appendChild(el("b", undefined, task.title));
        label.appendChild(el("span", "hint blk", `${task.repo} #${task.issue_number} · ${task.claim_days_display}`));
        // FP-3: a claimed row shows the terms it was claimed on (the server's frozen points).
        if (typeof task.points_display === "string" && task.points_display !== "") {
          label.appendChild(el("span", "hint blk", task.points_display));
        }
        const release = buttonOf("Release");
        release.addEventListener("click", async () => {
          try {
            await api.releaseTask(payload.pod.id, task.claim_id);
            toast("Released.");
            ctx.reload();
          } catch (error) {
            toast(error instanceof Error ? error.message : "That claim could not be released.");
          }
        });
        return [{ node: label }, { node: release, className: "a" }];
      }),
    ),
  );
  return card;
}

/**
 * The pod's repos, with the open-issue count and the sentence about whose connection refreshed
 * them. That sentence is the owner decision made visible: a member can see whose token was
 * spent.
 * @param {any} payload
 */
function reposCard(payload) {
  const card = el("section", "card");
  card.setAttribute("data-card", "repos");
  card.appendChild(el("h2", undefined, "Repos this pod tracks"));
  card.appendChild(el("p", "hint", payload.issue_refresh?.note ?? "Open issues have not been refreshed yet."));

  const repos = payload.repos ?? [];
  if (repos.length === 0) {
    card.appendChild(empty("The pod owner has not added a repository yet."));
    return card;
  }

  card.appendChild(
    table(
      ["Repository", "Open issues"],
      repos.map(/** @param {any} repo */ (repo) => [
        { node: text(repo.full_name) },
        { node: text(String(repo.open_issues ?? 0)), className: "r" },
      ]),
      { headClassName: ["", "r"] },
    ),
  );
  return card;
}

/** No pod yet. */
function noPodCard() {
  const card = el("section", "card");
  card.appendChild(el("h2", undefined, "A pod shares the work"));
  card.appendChild(
    el(
      "p",
      "hint",
      "Find work lists the open issues of the repositories your pod tracks. Start or join a pod first - it takes a moment on the Pods page, which is in the menu on the left.",
    ),
  );
  const link = el("a", "btn", "Go to Pods");
  link.setAttribute("href", "#/pods");
  card.appendChild(link);
  return card;
}