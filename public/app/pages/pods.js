// @ts-check
/**
 * Pods: the group you contribute alongside (D22's wording for a `space`).
 *
 * Four tabs, from the design reference: Activity (what the pod is working on), Metrics (the
 * pod's combined and per-member figures), Leaderboard (this week's score, and past weeks as
 * they were frozen), and Members (who is in it, who shares, the invite code for the owner).
 *
 * Two rules are visible on the page rather than only in the server:
 *  - a member who has not opted in to sharing is listed in Members and named nowhere else;
 *  - a member's own-repo merges are shown beside their score, not in it.
 *
 * With no pod at all, the page explains what the four pod features give a member - one card
 * each, with a plain example - and then offers create-or-join. The features used to be reachable
 * only as tabs inside a pod, so a member without one could not learn they existed (the owner's
 * finding, 2026-12-13): the card is the fix, and it is why Pods is always in the menu.
 */

import { append, buttonOf, clear, el, empty, table, text } from "../dom.js";
import { api } from "../api.js";
import { closeDrawer, openDrawer, toast } from "../chrome.js";
import { observeCharts } from "../effects.js";
import { plainReason } from "../errors.js";
import { reflowAfterPage } from "../tour.js";
import { HOW_FACTS } from "../howFacts.js";
import { confirmBox, pageHeader } from "./common.js";
import { creditsView } from "./pod-credits.js";
import { rotationView } from "./pod-rotation.js";
// FEAT-AML: the Activity, Metrics and Leaderboard tabs, rebuilt from the approved mock-ups.
import { activityTabView } from "./pod-activity.js";
import { metricsTabView } from "./pod-metrics.js";
import { leaderboardTabView } from "./pod-leaderboard.js";

/** @typedef {{ reload: () => void, role?: string, openDetail: (id: string) => void }} PodsCtx */

/**
 * The tabs, in the order the reference uses them. Every one is drawn for every member: the tab
 * strip never hides a tab behind a role, and only the owner-only controls inside a tab are
 * conditioned on the role (T2-R3).
 */
export const POD_TABS = [
  { key: "activity", label: "Activity", lead: "What the pod is working on right now, and what it merged this week." },
  { key: "metrics", label: "Metrics", lead: "The pod's figures, together and member by member." },
  { key: "leaderboard", label: "Leaderboard", lead: "This week's ranking, and the weeks before it as they were frozen." },
  // M4c: the rotation (D23).
  { key: "rotation", label: "Rotation", lead: "Which repository takes its turn next, and whose turn it is." },
  // FEAT-2: the pod review requests (D22).
  { key: "reviews", label: "Reviews", lead: "Pull requests the pod has been asked to look over before they go upstream." },
  // M8: the credits ledger (D24). The owner's audit view (A8) is a drill-down from that tab
  // rather than a tab of its own, so the strip keeps the design reference's six.
  { key: "credits", label: "Credits", lead: "The points each member has earned here, and the entries behind them." },
  { key: "members", label: "Members", lead: "Who is in the pod, who shares with it, and the invite code for the owner." },
];

/**
 * The four features a pod brings, in the owner's words. Each explanation is one or two short
 * sentences and each example is static text that the card labels "Example": a new member is never
 * shown a number that looks like somebody's real activity.
 */
export const POD_FEATURES = [
  {
    key: "leaderboard",
    title: "Leaderboard",
    body: "A weekly ranking of the members who share with the pod, by what they got merged. It shows the last few weeks as they were frozen, so nobody can go back and change a week that has passed.",
    example: "this week: 1 Sam 9 points, 2 Alex 6 points, 3 you 3 points.",
  },
  {
    key: "rotation",
    title: "Rotation",
    body: `The pod's repositories take turns, so none is left out. A turn lasts ${HOW_FACTS.turnDays} days; take it, pass it, or skip that repository.`,
    example: "your turn: acme/rocket, due in 4 days. Take it, Not now, or Skip this repo.",
  },
  {
    key: "reviews",
    title: "Peer reviews",
    body: `Ask the pod to look over one of your pull requests before it goes upstream, and take someone else's when you have time. A request waits ${HOW_FACTS.reviewLapseDays} days for a reviewer, and nothing is posted to GitHub from here.`,
    example: "Alex asked the pod to review acme/rocket #21. Sam took it.",
  },
  {
    key: "credits",
    title: "Credits",
    body: `Points for work you did in somebody else's repository, from ${HOW_FACTS.pointsMin} to ${HOW_FACTS.pointsMax} a task, and ${HOW_FACTS.reviewPoints} for a review you finish. A balance never goes below zero, and only members who share with a pod see balances.`,
    example: "acme/rocket #21 earned 4 credits; your balance here is 7.",
  },
];

/**
 * @param {any} payload
 * @param {PodsCtx} ctx
 * @returns {HTMLElement[]}
 */
export function render(payload, ctx) {
  const children = [];
  const pods = payload.pods?.spaces ?? [];
  const pod = payload.pod;

  if (pods.length === 0) {
    children.push(
      pageHeader("Pods", "A pod is a small group you share progress with. It keeps a leaderboard, shares the repositories you work in, and lets you ask each other for a review."),
    );
    children.push(explainerCard());
    children.push(noPodCard(ctx));
    return children;
  }

  children.push(
    pageHeader(
      pod?.name ?? "Pods",
      "A pod is a group you contribute alongside. Sharing is each member's own choice, and a member who does not share is listed and shown nowhere else.",
      [tabsNav(payload.tab, pod?.id ?? "")],
    ),
  );

  if (pod === null || pod === undefined) {
    children.push(choosePodCard(pods));
    return children;
  }

  // One sentence saying what this tab is, before its own cards (T2-R3).
  const current = POD_TABS.find((tab) => tab.key === (payload.tab === "audit" ? "credits" : payload.tab));
  if (current !== undefined) children.push(el("p", "lead", current.lead));

  if (payload.tab === "metrics") children.push(metricsTabView(pod, payload.metrics, ctx));
  else if (payload.tab === "leaderboard") children.push(leaderboardTabView(pod, payload.leaderboard, ctx));
  else if (payload.tab === "rotation") children.push(rotationView(pod, payload.rotation, ctx));
  else if (payload.tab === "reviews") children.push(...reviewsView(pod, payload, ctx));
  else if (payload.tab === "credits") children.push(creditsView(pod, payload.credits, ctx));
  else if (payload.tab === "audit") children.push(auditView(pod, payload.audit));
  else if (payload.tab === "members") children.push(membersView(pod, payload.members, ctx, payload.channel ?? null));
  else children.push(activityTabView(pod, payload.activity, ctx, typeof payload.member === "string" ? payload.member : ""));

  return children;
}

/**
 * What a pod gives a member, for the member who has none yet (T2-2). Four cards, each with one
 * plain example that says "Example" in so many words.
 * @returns {HTMLElement}
 */
function explainerCard() {
  const card = el("section", "card");
  card.setAttribute("data-tour", "pod-explainer");
  card.appendChild(el("h2", undefined, "What a pod gives you"));
  card.appendChild(
    el(
      "p",
      "hint",
      "Everything below is here for the members of a pod. Join one and these pages fill in; nothing is shared with a pod until you say so.",
    ),
  );

  const grid = el("div", "explain");
  for (const feature of POD_FEATURES) {
    const box = el("section", "why");
    box.setAttribute("data-tour", `pod-explainer-${feature.key}`);
    box.setAttribute("data-feature", feature.key);
    box.appendChild(el("h3", undefined, feature.title));
    box.appendChild(el("p", undefined, feature.body));
    // The label is the one place the word "Example" is said, and it is said on every card.
    const example = el("p", "example");
    example.appendChild(el("b", undefined, "Example"));
    example.appendChild(document.createTextNode(` ${feature.example}`));
    box.appendChild(example);
    grid.appendChild(box);
  }
  card.appendChild(grid);
  return card;
}

/**
 * The tab strip, as a row of links (the router handles the hash).
 * @param {string} current
 * @param {string} podId
 * @returns {HTMLElement}
 */
function tabsNav(current, podId) {
  const strip = el("div", "tabs");
  // Every tab is drawn for every member (T2-3). The audit view is reached from the credits tab,
  // so that is the tab the strip shows as current while it is open; it is not a tab of its own,
  // and the owner-only condition lives inside the credits card, not here.
  const shown = current === "audit" ? "credits" : current;
  for (const tab of POD_TABS) {
    const link = el("a", tab.key === shown ? "on" : "", tab.label);
    link.setAttribute("href", `#/pods/${tab.key}${podId === "" ? "" : `?pod=${podId}`}`);
    if (tab.key === shown) link.setAttribute("aria-current", "page");
    strip.appendChild(link);
  }
  return strip;
}

/**
 * A pod does not exist yet: the two things a person can do about it.
 *
 * Joining asks two questions in one place - the code, and whether to share your activity with
 * this pod - with nothing pre-selected, because sharing is opt-in (D10, FR6, R5). The answer
 * travels with the join, so a member never ends up sharing because a form was skipped.
 * @param {PodsCtx} ctx
 * @returns {HTMLElement}
 */
function noPodCard(ctx) {
  const card = el("section", "card");
  card.appendChild(el("h2", undefined, "Start a pod, or join one"));

  // --- start one ---
  card.appendChild(el("p", "hint", "A pod needs a name. You will be its owner, and you can share your own activity with it afterwards."));
  const createRow = el("div", "row");
  const nameField = textField("Pod name", "pod-name");
  const create = buttonOf("Create a pod");
  create.addEventListener("click", async () => {
    const name = nameField.value.trim();
    if (name === "") {
      toast("Give the pod a name first.");
      return;
    }
    try {
      await api.createPod(name);
      toast("Pod created. Sharing starts off: turn it on when you are ready.");
      ctx.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : "That pod could not be created.");
    }
  });
  append(createRow, [nameField, create]);
  card.appendChild(createRow);

  // --- join one ---
  card.appendChild(el("h3", undefined, "Or join one with a code"));
  const joinRow = el("div", "row");
  const codeField = textField("Invite code", "pod-code");
  append(joinRow, [codeField]);
  card.appendChild(joinRow);

  // The question, with neither answer chosen. `data-share` stays unset until a click.
  const question = el("div", "row");
  question.appendChild(el("span", "hint", "Share your activity with this pod?"));
  let answer = /** @type {boolean | null} */ (null);
  const yes = buttonOf("Yes, share");
  const no = buttonOf("No, do not share");
  const mark = () => {
    yes.setAttribute("aria-pressed", answer === true ? "true" : "false");
    no.setAttribute("aria-pressed", answer === false ? "true" : "false");
  };
  yes.addEventListener("click", () => {
    answer = true;
    mark();
  });
  no.addEventListener("click", () => {
    answer = false;
    mark();
  });
  mark();
  append(question, [yes, no]);
  card.appendChild(question);
  card.appendChild(
    el(
      "p",
      "hint",
      "You can change this later in Members. Choosing no means the pod's pages never show your work.",
    ),
  );

  const join = buttonOf("Join with this code");
  join.addEventListener("click", async () => {
    const code = codeField.value.trim();
    if (code === "") {
      toast("Paste the invite code first.");
      return;
    }
    if (answer === null) {
      toast("Choose whether to share with the pod before joining.");
      return;
    }
    try {
      await api.joinPod(code, answer);
      toast(answer ? "You joined the pod and are sharing with it." : "You joined the pod. You are not sharing.");
      ctx.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : "That code did not work.");
    }
  });
  card.appendChild(join);
  return card;
}

/**
 * More than one pod: let the member say which one this page is showing.
 * @param {any[]} pods
 */
function choosePodCard(pods) {
  const card = el("section", "card");
  card.appendChild(el("h2", undefined, "Your pods"));
  const rows = pods.map((pod) => {
    const link = el("a", undefined, pod.name);
    link.setAttribute("href", `#/pods/activity?pod=${pod.id}`);
    return [{ node: link }, { node: text(`${pod.member_count_display} members`) }];
  });
  card.appendChild(table([], rows));
  return card;
}

/**
 * The rotation tab is built in ./pod-rotation.js (FEAT-CR): your standing, your turn, Who's next as a
 * forecast, the turns in progress, what happened recently, and a repository owner's turn lengths. It
 * reads for itself, so a failed read is the tab's own note with a Retry.
 */

/**
 * The credits tab is built in ./pod-credits.js (FEAT-CR): four sections in the owner's order, the
 * rule and its worked example, and a statement that opens in place. It reads for itself, so a failed
 * read is the tab's own note with a Retry rather than a failed page.
 */

/**
 * The owner's audit view (A8): every credit entry in the pod, with the member, the pull request,
 * what it was worth, what the rounds took off, why, and the merge commit - the numbers behind the
 * balances, for the one person answerable for them.
 *
 * A member who is not the owner never reaches here: the tab is not offered and the route answers
 * 403. If it somehow arrives anyway, the page says so instead of showing an empty table.
 * @param {any} pod
 * @param {any} audit
 * @returns {HTMLElement}
 */
function auditView(pod, audit) {
  if (audit === "refused") {
    return errorNote("The audit view is the pod owner's. Ask whoever owns the pod for the numbers.");
  }
  if (audit === null || audit === undefined) return errorNote("The audit view could not be read.");

  const card = el("section", "card");
  card.setAttribute("data-card", "audit");
  card.appendChild(el("h2", undefined, "Credits audit"));
  card.appendChild(
    el(
      "p",
      "hint",
      "Every entry in this pod's credit ledger, including the ones that earned nothing and why. " +
        "A balance is the sum of these, so it can be checked line by line.",
    ),
  );

  const back = el("a", "hint", "Back to credits");
  back.setAttribute("href", `#/pods/credits?pod=${pod.id}`);
  card.appendChild(back);

  card.appendChild(
    (audit.rows ?? []).length === 0
      ? empty("Nothing has been counted in this pod yet.")
      : table(
          ["Member", "Pull request", "Worth", "Rounds", "Earned", "Why", "Week", "Merge commit"],
          audit.rows.map(/** @param {any} row */ (row) => {
            const pr = el("div");
            const link = el("a", undefined, `${row.repo} #${row.number}`);
            link.setAttribute("href", row.url);
            link.setAttribute("target", "_blank");
            link.setAttribute("rel", "noopener");
            pr.appendChild(link);
            pr.appendChild(el("span", "hint blk", row.title));
            return [
              { node: text(row.login) },
              { node: pr },
              { node: text(String(row.points)), className: "r" },
              { node: text(String(row.rounds)), className: "r" },
              { node: text(String(row.earned)), className: "r" },
              { node: text(row.reason_display) },
              { node: text(row.week) },
              { node: text(row.merge_commit ?? "not recorded") },
            ];
          }),
          { headClassName: ["", "", "r", "r", "r", "", "", ""] },
        ),
  );
  return card;
}

/**
 * @param {any} pod
 * @param {any} members
 * @param {{ reload: () => void, toast?: (message: string) => void }} ctx
 * @param {any} [channel] FEAT-PDC (D26): the pod's Discord channel state, or null
 * @returns {HTMLElement}
 */
function membersView(pod, members, ctx, channel = null) {
  if (members === null || members === undefined) return errorNote("The member list could not be read.");

  const children = [];
  const card = el("section", "card");
  card.setAttribute("data-tour", "pod-members");
  card.appendChild(el("h2", undefined, "Members"));
  card.appendChild(el("p", "hint", `${members.members_display} people. Sharing is each member's own choice, per pod.`));
  card.appendChild(
    table(
      ["Member", "Role", "Sharing with the pod"],
      members.members.map(/** @param {any} member */ (member) => {
        const who = el("span");
        who.appendChild(text(member.login));
        if (member.you) who.appendChild(el("span", "hint", " (you)"));
        const sharing = el("span");
        if (member.you) {
          const toggle = buttonOf(member.sharing ? "On · turn off" : "Off · turn on");
          toggle.addEventListener("click", async () => {
            try {
              await api.setPodSharing(pod.id, !member.sharing);
              toast(member.sharing ? "You stopped sharing with this pod." : "You are sharing with this pod.");
              ctx.reload();
            } catch (error) {
              toast(error instanceof Error ? error.message : "That did not go through.");
            }
          });
          sharing.appendChild(toggle);
        } else {
          sharing.appendChild(text(member.sharing ? "On" : "Off"));
        }
        return [{ node: who }, { node: text(member.role === "owner" ? "Owner" : "Member") }, { node: sharing }];
      }),
    ),
  );
  children.push(card);

  // FEAT-PDC (D26): the pod's Discord channel, on the Members tab. Every member sees its state;
  // only the owner sees the controls and the field the webhook is pasted into.
  children.push(channelCard(pod, channel, ctx));

  if (members.invite_code !== null) {
    const invite = el("section", "card");
    invite.appendChild(el("h2", undefined, "Invite people"));
    invite.appendChild(el("p", "hint", "Share this code. Anyone who signs in with GitHub and enters it joins the pod. Making a new code switches the old one off."));
    invite.appendChild(el("p", "code", members.invite_code));

    const row = el("div", "row");
    const copy = buttonOf("Copy code");
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(members.invite_code);
        toast("Invite code copied.");
      } catch {
        toast("Select the code and copy it.");
      }
    });
    row.appendChild(copy);

    const rotate = buttonOf("Make a new code");
    rotate.addEventListener("click", () =>
      confirmBox(invite, "The current code stops working at once. Continue?", "Make a new code", async () => {
        await api.rotatePodInvite(pod.id);
        toast("New code made. The old one no longer works.");
        ctx.reload();
      }),
    );
    row.appendChild(rotate);
    invite.appendChild(row);
    children.push(invite);
  }

  return grid2(children);
}

/**
 * FEAT-PDC (D26): the pod's Discord channel card on the Members tab.
 *
 * Every member sees whether the pod has a channel and which kinds of post it sends; never the
 * webhook and never the controls. The owner gets a field to paste the webhook into, four
 * switches, a test post and a remove. Native inputs and buttons only, so the whole path works
 * from the keyboard, and nothing here is wider than its card at 390.
 * @param {any} pod
 * @param {any} data the `{ channel }` answer, or null when it could not be read
 * @param {{ reload: () => void }} ctx
 * @returns {HTMLElement}
 */
function channelCard(pod, data, ctx) {
  const card = el("section", "card");
  card.setAttribute("data-card", "pod-channel");
  card.appendChild(el("h2", undefined, "Discord channel"));

  if (data === null || data === undefined || data.channel === undefined || data.channel === null) {
    card.appendChild(el("p", "hint", "The channel could not be read. Reload the page to try again."));
    return card;
  }
  const ch = data.channel;

  const status = el("p", "hint");
  status.setAttribute("data-channel-status", "");
  status.textContent = ch.configured
    ? "On. The pod's channel posts the kinds below."
    : ch.needs_setup === true
      ? "The channel needs setting up again."
      : "No channel yet. The pod's owner can add one.";
  card.appendChild(status);

  /** @type {[string, string][]} */
  const KIND_LABELS = [
    ["rotation", "Rotation offers"],
    ["review_asked", "Review requests"],
    ["review_done", "Finished reviews"],
    ["weekly", "The weekly result"],
  ];
  const kinds = ch.kinds ?? { rotation: true, review_asked: true, review_done: true, weekly: true };

  if (ch.can_manage !== true) {
    const list = el("ul", "channel-kinds");
    for (const [key, label] of KIND_LABELS) {
      const item = el("li", undefined, `${label}: ${kinds[key] === true ? "On" : "Off"}`);
      item.setAttribute("data-channel-kind-shown", key);
      list.appendChild(item);
    }
    card.appendChild(list);
    card.appendChild(el("p", "hint", "Only the pod's owner can change the channel."));
    return card;
  }

  // The webhook is never shown again after it is saved, so the field starts empty; pasting a new
  // one replaces it. Only Discord's own webhook addresses are accepted.
  const hook = /** @type {HTMLInputElement} */ (el("input"));
  hook.type = "url";
  hook.setAttribute("data-channel-hook", "");
  hook.setAttribute("placeholder", "Paste the channel's webhook address");
  hook.setAttribute("aria-label", "Webhook address");
  hook.value = "";
  const field = el("label", "field col");
  field.appendChild(document.createTextNode("Webhook address"));
  field.appendChild(hook);
  card.appendChild(field);
  card.appendChild(
    el(
      "p",
      "hint",
      ch.configured === true
        ? "A channel is saved. The webhook cannot be shown again; paste a new one to replace it. Only Discord's own webhook addresses are accepted (discord.com/api/webhooks/…)."
        : "Only Discord's own webhook addresses are accepted (discord.com/api/webhooks/…). The pod's owner sets this up once; members see whether it is on.",
    ),
  );

  // The four switches. Changing one saves all four as they stand.
  /** @type {Record<string, HTMLInputElement>} */
  const boxes = {};
  const kindsBox = el("div", "channel-kind-boxes");
  for (const [key, label] of KIND_LABELS) {
    const wrap = el("label", "check");
    const box = /** @type {HTMLInputElement} */ (el("input"));
    box.type = "checkbox";
    box.checked = kinds[key] !== false;
    box.setAttribute("data-channel-kind", key);
    box.addEventListener("change", () => {
      void (async () => {
        try {
          await api.savePodChannel(pod.id, { kinds: currentKinds() });
          toast("Channel settings saved.");
          ctx.reload();
        } catch (error) {
          // Nothing was saved: put the switch back so the page does not show a state the server
          // refused. (There is no channel to switch yet: add the webhook first.)
          box.checked = !box.checked;
          toast(error instanceof Error ? error.message : "Those settings were not saved.");
        }
      })();
    });
    boxes[key] = box;
    wrap.appendChild(box);
    wrap.appendChild(document.createTextNode(` ${label}`));
    kindsBox.appendChild(wrap);
  }
  card.appendChild(el("p", "hint", "What it posts:"));
  card.appendChild(kindsBox);

  const currentKinds = () => {
    /** @type {Record<string, boolean>} */
    const out = {};
    for (const [key] of KIND_LABELS) {
      const box = boxes[key];
      out[key] = box !== undefined && box.checked === true;
    }
    return out;
  };

  const row = el("div", "row");
  const hasStored = ch.configured === true || ch.needs_setup === true;

  const save = buttonOf(ch.configured === true ? "Save channel" : "Add channel");
  save.setAttribute("data-channel-save", "");
  save.addEventListener("click", () => {
    void (async () => {
      try {
        /** @type {{ webhook_url?: string, kinds: Record<string, boolean> }} */
        const body = { kinds: currentKinds() };
        if (hook.value.trim() !== "") body.webhook_url = hook.value.trim();
        await api.savePodChannel(pod.id, body);
        toast(ch.configured === true ? "Channel saved." : "Channel added.");
        ctx.reload();
      } catch (error) {
        toast(error instanceof Error ? error.message : "That webhook was not accepted.");
      }
    })();
  });
  row.appendChild(save);

  if (hasStored) {
    const test = buttonOf("Send a test post");
    test.setAttribute("data-channel-test", "");
    test.addEventListener("click", () => {
      void (async () => {
        try {
          await api.testPodChannel(pod.id);
          toast("Test post sent.");
        } catch (error) {
          toast(error instanceof Error ? error.message : "The test post did not go through.");
          ctx.reload();
        }
      })();
    });
    row.appendChild(test);

    const remove = buttonOf("Remove channel");
    remove.setAttribute("data-channel-remove", "");
    remove.addEventListener("click", () =>
      confirmBox(card, "Remove the channel? Any posts waiting to go out are dropped.", "Remove channel", async () => {
        await api.removePodChannel(pod.id);
        toast("Channel removed.");
        ctx.reload();
      }),
    );
    row.appendChild(remove);
  }

  card.appendChild(row);
  return card;
}

/**
 * A text field. `el()` returns HTMLElement, and the strict client build wants the input's own
 * properties (`value`, `placeholder`), so the cast lives here once.
 * @param {string} placeholder
 * @param {string} fieldName
 * @returns {HTMLInputElement}
 */
function textField(placeholder, fieldName) {
  const field = /** @type {HTMLInputElement} */ (el("input"));
  field.type = "text";
  field.placeholder = placeholder;
  field.setAttribute("aria-label", placeholder);
  field.setAttribute("data-field", fieldName);
  return field;
}

/**
 * @param {HTMLElement[]} children
 * @returns {HTMLElement}
 */
function grid2(children) {
  const wrapper = el("div", "grid2");
  append(wrapper, children);
  return wrapper;
}

/**
 * @param {HTMLElement[]} children
 * @returns {HTMLElement}
 */
function stack(children) {
  const wrapper = el("div");
  append(wrapper, children);
  return wrapper;
}

/**
 * @param {string} message
 * @returns {HTMLElement}
 */
function errorNote(message) {
  const card = el("section", "card");
  card.appendChild(el("p", "hint", message));
  return card;
}

/* --------------------------------------------------------------------------- */
/* FEAT-R: the peer-review screen (D22, items 1-5)                              */
/* --------------------------------------------------------------------------- */

/**
 * The Reviews tab, rebuilt to the approved round-2 design: **two surfaces and nothing else** - one
 * "At a glance" card and one sectioned list.
 *
 * The rules this file is built to, and why each one is written down:
 *
 *  - **The card is built once per visit and updated in place.** Every click used to rebuild the
 *    page, which put the chart back and replayed its fill animation; the owner reported exactly
 *    that ("on every button click the open requests by project chart keeps reloading"). So a
 *    filter, a sort, a search, a fold or an opened row only ever touches the list, and an action
 *    that really changes a number moves the bar to its new size by transition.
 *  - **Nothing here is a second request.** The tab is one read of `GET /spaces/:id/reviews`
 *    (FEAT-R item 7), which carries the counts, the weeks, the typical wait, the viewer's finished
 *    reviews and the pull requests they can ask about. An action re-reads the same route; it never
 *    reloads the page, because a page reload is what replayed the chart.
 *  - **A member who does not share is offered nothing else.** Reviews need sharing, and the server
 *    refuses to take one either way (F2-R1, F2-R4); the tab says so once, with the switch.
 *  - **Every number comes from the server.** The lapse days and the review credits are read from
 *    the route, never typed into the copy (FR-R15).
 *  - **Two lists, one shape.** Another member's request and the viewer's own are drawn from one row
 *    shape, so the sections, the filters and the sort cannot disagree about what a row is.
 */

/** The one key this tab remembers its view under, with a record per pod inside it (item 4). */
const REVIEW_VIEW_KEY = "ossledger.reviews";

/** The four states "Right now" draws, in its order, and the word a member reads for each. */
const REVIEW_STATES = [
  { key: "waiting", label: "Waiting", tone: "need" },
  { key: "in_review", label: "In review", tone: "in" },
  { key: "reviewed", label: "Reviewed", tone: "done" },
  { key: "closed", label: "Closed", tone: "closed" },
];

/** What the Show dropdown offers. */
const SHOW_OPTIONS = [
  { value: "all", text: "Everything" },
  { value: "needs", text: "Needs me" },
  { value: "grabs", text: "Up for grabs" },
  { value: "mine", text: "My requests" },
];

/** What the Group by and Sort dropdowns offer. */
const GROUP_OPTIONS = [
  { value: "status", text: "Status" },
  { value: "project", text: "Project" },
];
const SORT_OPTIONS = [
  { value: "urgent", text: "Most urgent" },
  { value: "newest", text: "Newest" },
];

const reduceQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

/**
 * A card-shaped empty state that always says what to do next.
 * @param {string} title
 * @param {string} line
 * @param {HTMLElement} [action]
 * @returns {HTMLElement}
 */
function reviewEmpty(title, line, action) {
  const box = el("div", "rev-empty");
  box.appendChild(el("b", undefined, title));
  box.appendChild(el("p", undefined, line));
  if (action !== undefined) box.appendChild(action);
  return box;
}

/** @returns {boolean} */
function motionOff() {
  return reduceQuery !== null && reduceQuery.matches;
}

/** @typedef {{ project: string, show: string, group: string, sort: string, folded: string[] }} SavedView */

/**
 * The view this device last used for this pod: the four dropdowns and which sections were folded.
 * The search box is deliberately not remembered - a member who searched once does not want the
 * list still hiding under a filter they have forgotten about.
 * @param {string} podId
 * @returns {SavedView | null}
 */
function readSavedView(podId) {
  try {
    const raw = localStorage.getItem(REVIEW_VIEW_KEY);
    if (raw === null) return null;
    const all = JSON.parse(raw);
    const saved = all?.[podId];
    if (saved === null || typeof saved !== "object") return null;
    return {
      project: typeof saved.project === "string" ? saved.project : "all",
      show: typeof saved.show === "string" ? saved.show : "all",
      group: typeof saved.group === "string" ? saved.group : "status",
      sort: typeof saved.sort === "string" ? saved.sort : "urgent",
      folded: Array.isArray(saved.folded) ? saved.folded.filter((/** @type {unknown} */ key) => typeof key === "string") : ["past"],
    };
  } catch {
    return null;
  }
}

/**
 * @param {string} podId
 * @param {{ project: string, show: string, group: string, sort: string, folded: Set<string> }} view
 */
function saveView(podId, view) {
  try {
    const raw = localStorage.getItem(REVIEW_VIEW_KEY);
    const all = raw === null ? {} : (JSON.parse(raw) ?? {});
    all[podId] = {
      project: view.project,
      show: view.show,
      group: view.group,
      sort: view.sort,
      folded: [...view.folded],
    };
    localStorage.setItem(REVIEW_VIEW_KEY, JSON.stringify(all));
  } catch {
    // A device that refuses storage still works: the view is simply not remembered.
  }
}

/**
 * One row, from either list: another member's request ("Asked of you") or the viewer's own.
 * @typedef {object} ReviewRow
 * @property {string} id
 * @property {string} state
 * @property {string} note
 * @property {{ id?: string, number: number, title: string, repo: string, url: string }} pr
 * @property {string} requester
 * @property {boolean} mine        the viewer asked for it
 * @property {string} asked_at
 * @property {string} when_display
 * @property {string} time_left
 * @property {number} hours_left
 * @property {string | null} taken_by
 * @property {string | null} outcome
 * @property {string | null} review_url
 * @property {string} done_when_display
 * @property {boolean} can_take
 * @property {boolean} can_finish
 * @property {boolean} can_withdraw
 */

/**
 * The two lists as one set of rows. A row the viewer asked for carries its pull request's id, which
 * is what lets it open in this app's drawer; another member's does not, and links to GitHub
 * (item 3: the drawer answers 404 for a pull request that is not the caller's).
 * @param {any} data
 * @returns {ReviewRow[]}
 */
function reviewRows(data) {
  /** @type {ReviewRow[]} */
  const rows = [];
  for (const row of data?.asked_of_you?.rows ?? []) {
    rows.push({
      id: String(row.id),
      state: String(row.state),
      note: String(row.note ?? ""),
      pr: row.pr,
      requester: String(row.requester ?? ""),
      mine: false,
      asked_at: String(row.requested_at ?? ""),
      when_display: String(row.when_display ?? ""),
      time_left: String(row.time_left ?? ""),
      hours_left: Number(row.hours_left ?? 0),
      taken_by: row.taken_by ?? null,
      outcome: null,
      review_url: null,
      done_when_display: "",
      can_take: row.can_take === true,
      can_finish: row.can_finish === true,
      can_withdraw: false,
    });
  }
  for (const row of data?.you_asked?.rows ?? []) {
    rows.push({
      id: String(row.id),
      state: String(row.state),
      note: String(row.note ?? ""),
      pr: row.pr,
      requester: String(data.you ?? ""),
      mine: true,
      asked_at: String(row.requested_at ?? ""),
      when_display: String(row.when_display ?? ""),
      time_left: String(row.time_left ?? ""),
      hours_left: Number(row.hours_left ?? 0),
      taken_by: row.reviewer ?? null,
      outcome: row.outcome ?? null,
      review_url: row.review_url ?? null,
      done_when_display: String(row.done_when_display ?? ""),
      can_take: false,
      can_finish: false,
      can_withdraw: row.can_withdraw === true,
    });
  }
  return rows;
}

/**
 * How a row reads: the word, and the tone its colour comes from. Never colour alone (D21).
 * @param {ReviewRow} row
 * @param {string} me
 * @returns {{ key: string, short: string, long: string }}
 */
function reviewStatus(row, me) {
  if (row.state === "open") return { key: "waiting", short: "Waiting", long: "Waiting for a reviewer" };
  if (row.state === "taken") {
    if (row.taken_by === me) return { key: "mine", short: "You're on it", long: "You are reviewing it" };
    return { key: "taken", short: "In review", long: `In review by ${row.taken_by ?? "a member"}` };
  }
  if (row.state === "done") return { key: "done", short: "Done", long: row.taken_by === me ? "You reviewed it" : `Reviewed by ${row.taken_by ?? "a member"}` };
  if (row.state === "withdrawn") return { key: "withdrawn", short: "Taken back", long: "Taken back" };
  return { key: "expired", short: "Expired", long: "Nobody took it in time" };
}

/**
 * The project a repository belongs to, from the pod's own list, so one project has one colour.
 * @param {any} data
 * @param {string} repo
 * @returns {{ repo: string, slot: number }}
 */
function projectEntry(data, repo) {
  const list = Array.isArray(data?.projects) ? data.projects : [];
  const found = list.find((/** @type {{ repo: string }} */ entry) => entry.repo === repo);
  return found ?? { repo, slot: 0 };
}

/** @param {number} slot */
function projectClass(slot) {
  return slot >= 1 && slot <= 5 ? `p${slot}` : "p-none";
}

/**
 * The project's label: a dot in its colour and its name.
 * @param {any} data
 * @param {string} repo
 * @param {boolean} [withName]
 * @returns {HTMLElement}
 */
function projectChip(data, repo, withName = true) {
  const project = projectEntry(data, repo);
  const chip = el("span", `rev-proj ${projectClass(Number(project.slot))}`);
  chip.appendChild(el("i"));
  if (withName) chip.appendChild(el("span", undefined, repo));
  chip.setAttribute("title", repo);
  return chip;
}

/**
 * A dropdown that works with the mouse and the keyboard: ArrowDown opens it, the arrows move,
 * Enter or Space picks, Escape closes and gives the focus back (FR-R3).
 * @param {string} label
 * @param {{ value: string, text: string, count?: number, slot?: number }[]} options
 * @param {string} value
 * @param {(value: string) => void} onPick
 * @param {any} data
 * @returns {HTMLElement}
 */
function reviewDropdown(label, options, value, onPick, data) {
  const wrap = el("div", "rev-dd");
  const current = options.find((option) => option.value === value) ?? options[0];
  const button = /** @type {HTMLButtonElement} */ (buttonOf());
  button.classList.add("rev-dd-btn");
  button.type = "button";
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  button.appendChild(el("span", "rev-dd-lab", label));
  const shown = el("span", "rev-dd-val");
  if (current !== undefined && current.slot !== undefined) shown.appendChild(projectChip(data, current.value, false));
  shown.appendChild(text(current?.text ?? ""));
  button.appendChild(shown);
  button.appendChild(el("i", "rev-chev"));

  const list = el("ul", "rev-dd-list");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", label);
  list.hidden = true;

  const close = () => {
    list.hidden = true;
    button.setAttribute("aria-expanded", "false");
  };
  const open = () => {
    // One open at a time: a second dropdown opening closes the first.
    document.querySelectorAll(".rev-dd-list").forEach((other) => {
      if (other instanceof HTMLElement && other !== list) {
        other.hidden = true;
        other.previousElementSibling?.setAttribute("aria-expanded", "false");
      }
    });
    list.hidden = false;
    button.setAttribute("aria-expanded", "true");
    const selected = list.querySelector('[aria-selected="true"]') ?? list.firstElementChild;
    if (selected instanceof HTMLElement) selected.focus();
  };

  for (const option of options) {
    const item = el("li", "rev-dd-opt");
    item.setAttribute("role", "option");
    item.tabIndex = -1;
    item.setAttribute("aria-selected", String(option.value === value));
    if (option.slot !== undefined) item.appendChild(projectChip(data, option.value, false));
    item.appendChild(el("span", undefined, option.text));
    if (option.count !== undefined) item.appendChild(el("span", "rev-count", String(option.count)));
    item.addEventListener("click", () => {
      close();
      onPick(option.value);
    });
    item.addEventListener("keydown", (event) => {
      const items = [...list.children];
      const index = items.indexOf(item);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const next = items[Math.min(items.length - 1, index + 1)];
        if (next instanceof HTMLElement) next.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const previous = items[Math.max(0, index - 1)];
        if (previous instanceof HTMLElement) previous.focus();
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        item.click();
      } else if (event.key === "Escape") {
        event.preventDefault();
        close();
        button.focus();
      }
    });
    list.appendChild(item);
  }

  button.addEventListener("click", () => {
    if (list.hidden) open();
    else close();
  });
  button.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  });

  wrap.appendChild(button);
  wrap.appendChild(list);
  return wrap;
}

/** One listener closes any open dropdown when the member clicks somewhere else. Wired on the first
 * render rather than at import, so this module can be read as data by the node tests. */
let dropdownCloserWired = false;

function wireDropdownCloser() {
  if (dropdownCloserWired) return;
  dropdownCloserWired = true;
  document.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest(".rev-dd") !== null) return;
    document.querySelectorAll(".rev-dd-list").forEach((list) => {
      if (list instanceof HTMLElement) {
        list.hidden = true;
        list.previousElementSibling?.setAttribute("aria-expanded", "false");
      }
    });
  });
}

/**
 * The "Reviewed · +N" stamp a finished review lands, and the credits counting up behind it.
 * @param {DOMRect | null} rect
 * @param {number} points
 */
function reviewStamp(rect, points) {
  if (motionOff() || rect === null) return;
  const stamp = el("span", "rev-stamp", `Reviewed · +${points}`);
  stamp.style.left = `${rect.left + rect.width / 2}px`;
  stamp.style.top = `${rect.top + Math.min(rect.height / 2, 80)}px`;
  document.body.appendChild(stamp);
  window.setTimeout(() => stamp.remove(), 1400);
}

/**
 * @param {HTMLElement | null} node
 * @param {number} from
 * @param {number} to
 */
function countUp(node, from, to) {
  if (node === null) return;
  if (motionOff() || from === to) {
    node.textContent = String(to);
    return;
  }
  const started = performance.now();
  /** @param {number} at */
  const step = (at) => {
    const progress = Math.min(1, (at - started) / 700);
    node.textContent = String(Math.round(from + (to - from) * (1 - Math.pow(1 - progress, 3))));
    if (progress < 1) requestAnimationFrame(step);
    else {
      node.textContent = String(to);
      node.classList.add("rev-bump");
      window.setTimeout(() => node.classList.remove("rev-bump"), 500);
    }
  };
  requestAnimationFrame(step);
}

/**
 * Rows that move to their new place rather than jumping there (FR-R14). The rows are found by their
 * `data-key`, which is the request's id, so the same row is followed from where it was to where it
 * has landed after the list is rebuilt.
 * @param {HTMLElement} root
 * @param {() => void} mutate
 */
function flipRows(root, mutate) {
  /** @type {Map<string, DOMRect>} */
  const before = new Map();
  root.querySelectorAll("[data-key]").forEach((node) => {
    const key = node instanceof HTMLElement ? node.dataset.key : undefined;
    if (key !== undefined) before.set(key, node.getBoundingClientRect());
  });
  mutate();
  if (motionOff()) return;
  root.querySelectorAll("[data-key]").forEach((node) => {
    if (!(node instanceof HTMLElement)) return;
    const key = node.dataset.key;
    if (key === undefined) return;
    const was = before.get(key);
    if (was === undefined) {
      node.classList.add("rev-new");
      return;
    }
    const landed = node.getBoundingClientRect();
    const dx = was.left - landed.left;
    const dy = was.top - landed.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    const ease = getComputedStyle(document.documentElement).getPropertyValue("--ease").trim() || "ease";
    node.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 420, easing: ease });
  });
}

/**
 * The Reviews tab.
 *
 * The tab reads for itself rather than being handed its data by the page, and that is deliberate:
 * it is the only way to say "loading" and then "that read failed, try again" inside the tab without
 * taking the whole page down with it (item 5, FR-R10).
 * @param {any} pod
 * @param {any} payload
 * @param {PodsCtx} ctx
 * @returns {HTMLElement[]}
 */
function reviewsView(pod, payload, ctx) {
  const saved = readSavedView(pod.id);
  const view = {
    q: "",
    project: saved?.project ?? "all",
    show: saved?.show ?? "all",
    group: saved?.group ?? "status",
    sort: saved?.sort ?? "urgent",
    folded: new Set(saved?.folded ?? ["past"]),
    open: /** @type {string | null} */ (null),
    finishing: false,
  };

  const root = el("div", "rev");
  // The tour's peer-review step points here, and the tour waits for it on the page (T2-R4).
  root.setAttribute("data-card", "reviews");

  const status = el("p", "rev-loading", "Reading this pod's reviews…");
  status.setAttribute("role", "status");
  root.appendChild(status);

  /** @type {any} */
  let data = null;
  /** @type {Record<string, any> | null} */
  let glance = null;
  /** @type {HTMLElement | null} */
  let listNode = null;
  let chartsWatched = false;
  let shownOpen = /** @type {string | null} */ (null);
  /** @type {HTMLInputElement | null} */
  let searchInput = null;

  const body = el("div", "rev-body");
  root.appendChild(body);

  /* ---- the read ------------------------------------------------------- */

  const load = async () => {
    const answer = await api.podReviews(pod.id);
    root.querySelectorAll(".rev-loading").forEach((node) => node.remove());
    data = answer;
    return answer;
  };

  /** @param {unknown} error */
  const fail = (error) => {
    clear(body);
    const banner = el("div", "banner bad");
    banner.appendChild(el("b", undefined, "The pod's reviews could not be read."));
    banner.appendChild(
      el("p", "hint", `Nothing has been lost. The read failed because ${plainReason(error)}.`),
    );
    const retry = buttonOf("Try again", "primary");
    retry.addEventListener("click", () => {
      clear(body);
      const again = el("p", "rev-loading", "Reading this pod's reviews…");
      again.setAttribute("role", "status");
      root.insertBefore(again, body);
      void start();
    });
    banner.appendChild(retry);
    body.appendChild(banner);
  };

  /* ---- the shell of the page ------------------------------------------ */

  const start = async () => {
    try {
      await load();
    } catch (error) {
      const waiting = root.querySelector(".rev-loading");
      if (waiting !== null) waiting.remove();
      fail(error);
      return;
    }
    if (data.sharing !== true) {
      renderSharesOff();
      return;
    }
    render();
  };

  /**
   * Item 2: reviews need sharing, and until the member turns it on the tab offers nothing else.
   * The switch is the route the rest of the app already uses, behind one line of confirmation.
   */
  const renderSharesOff = () => {
    clear(body);
    const banner = el("div", "banner");
    banner.appendChild(el("b", undefined, "Reviews need sharing."));
    banner.appendChild(
      el(
        "p",
        "hint",
        "A review shows somebody else's pull request to the pod, so it is only offered to members who share with it. Nothing here is shown to the pod until you turn sharing on.",
      ),
    );
    const turnOn = buttonOf("Turn sharing on", "primary");
    turnOn.addEventListener("click", () => {
      if (banner.querySelector(".confirm") !== null) return;
      const confirm = el("div", "confirm");
      confirm.appendChild(el("span", undefined, "Turn on sharing with this pod? Everyone in it will see your activity, including this."));
      const yes = buttonOf("Yes, share");
      yes.addEventListener("click", async () => {
        try {
          await api.setPodSharing(pod.id, true);
          toast("Sharing is on. The pod's reviews are open to you now.");
          await start();
        } catch (error) {
          toast(error instanceof Error ? error.message : "Sharing could not be turned on.");
        }
      });
      const no = buttonOf("Not now");
      no.addEventListener("click", () => confirm.remove());
      append(confirm, [yes, no]);
      banner.appendChild(confirm);
    });
    banner.appendChild(turnOn);
    body.appendChild(banner);
  };

  /* ---- 1. at a glance ------------------------------------------------- */

  /** Build the card once, and keep the nodes that change. */
  const buildGlance = () => {
    const card = el("section", "card rev-glance");
    const head = el("div", "ch");
    const title = el("h2", undefined, "At a glance");
    head.appendChild(title);
    const pods = payload?.pods?.spaces ?? [];
    if (pods.length > 1) {
      const switcher = el("label", "rev-switch");
      switcher.appendChild(el("span", "rev-dd-lab", "Pod"));
      const select = document.createElement("select");
      for (const entry of pods) {
        const option = document.createElement("option");
        option.value = String(entry.id);
        option.textContent = String(entry.name);
        if (String(entry.id) === pod.id) option.selected = true;
        select.appendChild(option);
      }
      select.addEventListener("change", () => {
        window.location.hash = `#/pods/reviews?pod=${encodeURIComponent(select.value)}`;
      });
      switcher.appendChild(select);
      head.appendChild(switcher);
    } else {
      head.appendChild(el("span", "hint", pod.name));
    }
    card.appendChild(head);
    card.appendChild(el("p", "hint", "Click a bar or a project to filter the list."));

    const grid = el("div", "rev-glance-grid");
    /** @type {Record<string, any>} */
    const refs = { card, legend: {}, slices: {}, buckets: [], projects: {} };

    // a. right now
    const now = el("div", "rev-g");
    now.appendChild(el("h3", undefined, "Right now"));
    const big = el("p", "rev-big");
    refs.waiting = el("b", undefined, "0");
    refs.waiting.dataset.figure = "waiting";
    append(big, [refs.waiting, el("span", undefined, " waiting for a reviewer")]);
    now.appendChild(big);
    const stack = el("div", "stackbar rev-stack");
    stack.setAttribute("role", "img");
    refs.stack = stack;
    for (const state of REVIEW_STATES) {
      const slice = el("i", `c-${state.tone}`);
      refs.slices[state.key] = slice;
      stack.appendChild(slice);
    }
    now.appendChild(stack);
    const legend = el("ul", "legend rev-legend");
    for (const state of REVIEW_STATES) {
      const item = el("li");
      const button = buttonOf("", "rev-leg");
      const count = el("b", undefined, "0");
      refs.legend[state.key] = count;
      append(button, [el("i", `c-${state.tone}`), text(state.label), count]);
      button.addEventListener("click", () => {
        // The legend is a filter, drawn as part of the chart: it sets Show and nothing else.
        view.show = state.key === "waiting" ? "grabs" : "all";
        view.group = "status";
        if (state.key === "reviewed" || state.key === "closed") view.folded.delete("past");
        saveView(pod.id, view);
        redraw();
      });
      item.appendChild(button);
      legend.appendChild(item);
    }
    now.appendChild(legend);
    grid.appendChild(now);

    // b. reviews finished per week
    const weekly = el("div", "rev-g");
    weekly.appendChild(el("h3", undefined, "Reviews finished per week"));
    const chart = el("div", "chart rev-chart");
    chart.setAttribute("role", "img");
    refs.chart = chart;
    grid.appendChild(weekly);
    weekly.appendChild(chart);
    const keys = el("ul", "legend rev-legend");
    const youKey = el("li");
    append(youKey, [el("i", "c-you"), text("By you")]);
    const podKey = el("li");
    append(podKey, [el("i", "c-pod"), text("By the rest of the pod")]);
    append(keys, [youKey, podKey]);
    weekly.appendChild(keys);

    // c. open requests by project
    const projects = el("div", "rev-g");
    projects.appendChild(el("h3", undefined, "Open requests by project"));
    const rows = el("div", "rev-projectbars");
    for (const project of data.projects ?? []) {
      const row = /** @type {HTMLButtonElement} */ (buttonOf("", "rev-projectbar"));
      row.type = "button";
      const track = el("span", "rev-track");
      const fill = el("span", `rev-fill ${projectClass(Number(project.slot))}`);
      track.appendChild(fill);
      const count = el("b", undefined, "0");
      append(row, [projectChip(data, String(project.repo)), track, count]);
      row.addEventListener("click", () => {
        view.project = view.project === project.repo ? "all" : String(project.repo);
        saveView(pod.id, view);
        redraw();
      });
      refs.projects[project.repo] = { row, fill, count };
      rows.appendChild(row);
    }
    if ((data.projects ?? []).length === 0) {
      rows.appendChild(el("p", "hint", "This pod has no repositories yet, so there is nothing to show here."));
    }
    projects.appendChild(rows);
    grid.appendChild(projects);

    // d. you
    const you = el("div", "rev-g rev-you");
    you.appendChild(el("h3", undefined, "You"));
    const credits = el("p", "rev-big");
    refs.credits = el("b", undefined, "0");
    refs.credits.dataset.figure = "review-credits";
    append(credits, [refs.credits, el("span", undefined, " review credits")]);
    you.appendChild(credits);
    refs.spark = el("span", "spark rev-spark");
    refs.spark.setAttribute("role", "img");
    you.appendChild(refs.spark);
    const facts = el("dl", "rev-facts");
    refs.finished = el("dd", undefined, "0");
    refs.finished.dataset.figure = "finished";
    refs.desk = el("dd", undefined, "0");
    refs.desk.dataset.figure = "on-desk";
    refs.wait = el("dd", undefined, "—");
    refs.wait.dataset.figure = "typical-wait";
    append(facts, [
      el("dt", undefined, "Reviews you finished"),
      refs.finished,
      el("dt", undefined, "On your desk now"),
      refs.desk,
      el("dt", undefined, "Typical wait for a reviewer"),
      refs.wait,
    ]);
    you.appendChild(facts);
    const toCredits = el("a", "hint rev-more", "See every credit in Credits");
    toCredits.setAttribute("href", `#/pods/credits?pod=${encodeURIComponent(pod.id)}`);
    you.appendChild(toCredits);
    grid.appendChild(you);

    card.appendChild(grid);
    return refs;
  };

  /** Put the card's figures where they are now, without rebuilding anything. */
  const updateGlance = () => {
    const card = glance;
    if (card === null) return;
    const counts = data.counts ?? { waiting: 0, in_review: 0, reviewed: 0, closed: 0 };
    const total = REVIEW_STATES.reduce((sum, state) => sum + Number(counts[state.key] ?? 0), 0);
    card.waiting.textContent = String(Number(counts.waiting ?? 0));
    for (const state of REVIEW_STATES) {
      const share = total === 0 ? 0 : (Number(counts[state.key] ?? 0) / total) * 100;
      card.slices[state.key].style.width = `${share.toFixed(1)}%`;
      card.legend[state.key].textContent = String(Number(counts[state.key] ?? 0));
    }
    card.stack.setAttribute(
      "aria-label",
      REVIEW_STATES.map((state) => `${state.label} ${Number(counts[state.key] ?? 0)}`).join(", "),
    );

    const weekly = Array.isArray(data.weekly) ? data.weekly : [];
    const chart = card.chart;
    chart.style.gridTemplateColumns = `repeat(${Math.max(1, weekly.length)}, minmax(0, 1fr))`;
    // The columns are built once (seven of them); an update only moves their sizes.
    while (chart.children.length < weekly.length) {
      const column = el("div", "col");
      const number = el("span", "num", "0");
      const bar = el("span", "bar-v rev-bar");
      const mine = el("span", "rev-bar-you");
      bar.appendChild(mine);
      append(column, [number, bar, el("span", "lab", "")]);
      chart.appendChild(column);
      card.buckets.push({ number, bar, mine, label: column.lastElementChild });
    }
    const peak = Math.max(1, ...weekly.map((/** @type {{ pod: number }} */ week) => Number(week.pod ?? 0)));
    weekly.forEach((/** @type {any} */ week, /** @type {number} */ index) => {
      const bucket = card.buckets[index];
      if (bucket === undefined) return;
      bucket.number.textContent = String(Number(week.pod ?? 0));
      bucket.bar.style.height = `${Math.round((Number(week.pod ?? 0) / peak) * 64)}px`;
      bucket.mine.style.height = Number(week.pod ?? 0) === 0 ? "0%" : `${(Number(week.you ?? 0) / Number(week.pod)) * 100}%`;
      // The mock's own labels: the day of the week that starts each column, and "Now" for this one -
      // a seven-week run does not need its month repeated in a column this narrow.
      if (bucket.label !== null) bucket.label.textContent = index === weekly.length - 1 ? "Now" : String(week.label ?? "").split(" ")[0];
    });
    chart.setAttribute(
      "aria-label",
      weekly.map((/** @type {any} */ week) => `${week.label}: ${week.pod} by the pod, ${week.you} by you`).join("; "),
    );

    // The spark is the viewer's own finished reviews, week by week, in credits.
    const mineWeekly = weekly.map((/** @type {any} */ week) => Number(week.you ?? 0));
    const points = Number(data.review_points ?? 0);
    while (card.spark.children.length < mineWeekly.length) card.spark.appendChild(el("i"));
    const sparkPeak = Math.max(1, ...mineWeekly);
    [...card.spark.children].forEach((node, index) => {
      if (node instanceof HTMLElement) node.style.height = `${4 + ((mineWeekly[index] ?? 0) / sparkPeak) * 22}px`;
    });
    card.spark.setAttribute("aria-label", `Credits from reviews per week: ${mineWeekly.map((/** @type {number} */ count) => count * points).join(", ")}`);

    // The row of open requests per project, always present so the chart never jumps; a project with
    // nothing open is still there, dimmed.
    const open = reviewRows(data).filter((row) => row.state === "open" || row.state === "taken");
    /** @type {Record<string, number>} */
    const per = {};
    for (const project of data.projects ?? []) per[project.repo] = 0;
    for (const row of open) per[row.pr.repo] = (per[row.pr.repo] ?? 0) + 1;
    const most = Math.max(1, ...Object.values(per).map((/** @type {number} */ count) => Number(count)));
    for (const project of data.projects ?? []) {
      const ref = card.projects[project.repo];
      if (ref === undefined) continue;
      const count = Number(per[project.repo] ?? 0);
      ref.fill.style.width = `${(count / most) * 100}%`;
      ref.count.textContent = String(count);
      ref.row.classList.toggle("on", view.project === project.repo);
      ref.row.classList.toggle("zero", count === 0);
      ref.row.setAttribute("aria-pressed", String(view.project === project.repo));
    }

    const credits = Number(data.your_finished?.credits ?? 0);
    countUp(card.credits, Number(card.credits.textContent ?? 0), credits);
    card.finished.textContent = String(Number(data.your_finished?.total ?? 0));
    card.desk.textContent = String(reviewRows(data).filter((row) => row.state === "taken" && row.taken_by === data.you).length);
    const wait = data.typical_wait_hours;
    card.wait.textContent = typeof wait === "number" ? `${wait.toFixed(1)} hours` : "No data yet";
  };

  /* ---- 2. the list ---------------------------------------------------- */

  /**
   * Does this row pass the toolbar's filters?
   * @param {ReviewRow} row
   * @returns {boolean}
   */
  const passes = (row) => {
    const me = String(data.you ?? "");
    if (view.project !== "all" && row.pr.repo !== view.project) return false;
    if (view.q !== "") {
      const hay = `${row.pr.repo} #${row.pr.number} ${row.pr.title} ${row.requester} ${row.taken_by ?? ""} ${row.note}`.toLowerCase();
      if (!hay.includes(view.q.toLowerCase())) return false;
    }
    if (view.show === "needs") return (row.state === "taken" && row.taken_by === me) || (row.state === "open" && !row.mine);
    if (view.show === "grabs") return row.state === "open" && !row.mine;
    if (view.show === "mine") return row.mine;
    return true;
  };

  /** @param {ReviewRow} row @returns {number} */
  const urgency = (row) => {
    const me = String(data.you ?? "");
    if (row.state === "taken" && row.taken_by === me) return 0;
    if (row.state === "open") return 1;
    if (row.state === "taken") return 2;
    return 3;
  };

  /** @param {ReviewRow[]} rows */
  const sorted = (rows) => {
    const copy = rows.slice();
    if (view.sort === "newest") copy.sort((left, right) => String(right.asked_at).localeCompare(String(left.asked_at)));
    else copy.sort((left, right) => urgency(left) - urgency(right) || left.hours_left - right.hours_left);
    return copy;
  };

  /**
   * The sections the list is drawn in, with their counts.
   * @returns {{ key: string, title: string, sub?: string, project: string | null, rows: ReviewRow[] }[]}
   */
  const sections = () => {
    const me = String(data.you ?? "");
    const rows = reviewRows(data).filter(passes);
    if (view.group === "project") {
      /** @type {{ key: string, title: string, sub?: string, project: string | null, rows: ReviewRow[] }[]} */
      const list = [];
      for (const project of data.projects ?? []) {
        const inside = sorted(rows.filter((row) => row.pr.repo === project.repo));
        if (inside.length > 0) list.push({ key: `p:${project.repo}`, title: String(project.repo), project: String(project.repo), rows: inside });
      }
      // A request in a repository the pod no longer lists still belongs to somebody.
      const others = sorted(rows.filter((row) => !(data.projects ?? []).some((/** @type {{ repo: string }} */ project) => project.repo === row.pr.repo)));
      if (others.length > 0) list.push({ key: "p:other", title: "Other repositories", project: null, rows: others });
      return list;
    }
    const needs = rows.filter((row) => (row.state === "taken" && row.taken_by === me) || (row.state === "open" && !row.mine));
    const mine = rows.filter((row) => row.mine && (row.state === "open" || row.state === "taken"));
    const pod = rows.filter((row) => row.state === "taken" && row.taken_by !== me && !row.mine);
    const past = rows.filter((row) => row.state === "done" || row.state === "lapsed" || row.state === "withdrawn");
    return [
      { key: "needs", title: "Needs you", sub: "Yours to finish first, then requests nobody has taken", project: null, rows: sorted(needs) },
      { key: "mine", title: "Your requests", sub: "Waiting for a reviewer, or being reviewed", project: null, rows: sorted(mine) },
      { key: "pod", title: "Elsewhere in the pod", sub: "Someone else is reviewing", project: null, rows: sorted(pod) },
      { key: "past", title: "Finished and closed", sub: "Reviewed, taken back or expired", project: null, rows: sorted(past) },
    ];
  };

  /**
   * A removable chip for an active filter.
   * @param {Node} content
   * @param {() => void} onClear
   * @returns {HTMLButtonElement}
   */
  const clearChip = (content, onClear) => {
    const chip = /** @type {HTMLButtonElement} */ (buttonOf("", "rev-clear"));
    chip.type = "button";
    chip.setAttribute("aria-label", "Clear this filter");
    append(chip, [content, el("span", "rev-x", "×")]);
    chip.addEventListener("click", () => {
      onClear();
      saveView(pod.id, view);
      redraw();
    });
    return chip;
  };

  /**
   * The common action for a row, on the row itself, so the usual case is one click.
   * @param {ReviewRow} row
   * @returns {HTMLElement}
   */
  const quickAction = (row) => {
    const cell = el("div", "rev-quick");
    if (row.can_take) {
      const take = buttonOf("Take it", "primary");
      take.addEventListener("click", () => {
        view.open = row.id;
        void run(() => api.takeReview(pod.id, row.id), "Taken. It is at the top of Needs you.");
      });
      cell.appendChild(take);
    }
    if (row.can_finish) {
      const finish = buttonOf("Finish", "primary");
      finish.addEventListener("click", () => {
        view.open = row.id;
        view.finishing = true;
        redraw();
      });
      cell.appendChild(finish);
    }
    return cell;
  };

  /**
   * The status: a word, and a colour that goes with it.
   * @param {ReviewRow} row
   * @returns {HTMLElement}
   */
  const statusBadge = (row) => {
    const status = reviewStatus(row, String(data.you ?? ""));
    const badge = el("span", `rev-badge rev-s-${status.key}`, status.short);
    badge.setAttribute("title", status.long);
    return badge;
  };

  /**
   * The time left: a draining bar and the words, from the ask, also while it is being reviewed.
   * @param {ReviewRow} row
   * @returns {HTMLElement}
   */
  const timeCell = (row) => {
    const cell = el("span", "rev-time");
    if (row.state === "open" || row.state === "taken") {
      const fraction = Math.max(0, Math.min(1, row.hours_left / (Number(data.lapse_days ?? 7) * 24)));
      const tone = fraction <= 1 / 7 ? "low" : fraction <= 3 / 7 ? "mid" : "ok";
      const bar = el("span", `rev-drain rev-drain-${tone}`);
      bar.style.setProperty("--f", fraction.toFixed(3));
      append(cell, [bar, el("span", undefined, row.time_left)]);
      return cell;
    }
    cell.appendChild(el("span", undefined, row.when_display));
    return cell;
  };

  /**
   * One row. Clicking it opens it in place; the quick action stays on the row.
   * @param {ReviewRow} row
   * @param {boolean} showProject
   * @returns {HTMLElement}
   */
  const rowNode = (row, showProject) => {
    const open = view.open === row.id;
    const item = el("li", `rev-row${open ? " open" : ""}`);
    item.dataset.key = row.id;
    const project = projectEntry(data, row.pr.repo);
    item.style.setProperty("--pc", `var(--project-${project.slot >= 1 && project.slot <= 5 ? project.slot : "none"})`);

    const line = /** @type {HTMLButtonElement} */ (buttonOf("", "rev-line"));
    line.type = "button";
    line.setAttribute("aria-expanded", String(open));
    const about = el("span", "rev-pr");
    const top = el("span", "rev-pr-top");
    if (showProject) top.appendChild(projectChip(data, row.pr.repo));
    top.appendChild(el("span", "rev-num", `#${row.pr.number}`));
    append(about, [top, el("span", "rev-title", String(row.pr.title))]);
    const who = el("span", "rev-who", row.mine ? "You" : row.requester);
    const state = el("span", "rev-state");
    state.appendChild(statusBadge(row));
    append(line, [about, who, state, timeCell(row), el("i", "rev-chev")]);
    line.addEventListener("click", () => {
      view.open = open ? null : row.id;
      view.finishing = false;
      redraw();
    });
    item.appendChild(line);
    item.appendChild(quickAction(row));
    if (open) item.appendChild(detail(row));
    return item;
  };

  /**
   * The opened row: the story, the note, the outcome, and what is left to do.
   * @param {ReviewRow} row
   * @returns {HTMLElement}
   */
  const detail = (row) => {
    const box = el("div", `rev-detail${shownOpen !== row.id ? " fresh" : ""}`);
    shownOpen = row.id;
    const story = el("ol", "rev-steps");
    /** @param {boolean} on @param {string} label @param {string} when */
    const step = (on, label, when) => {
      const item = el("li", on ? "on" : "");
      append(item, [el("b", undefined, label), el("span", undefined, when)]);
      story.appendChild(item);
    };
    step(true, `${row.mine ? "You" : row.requester} asked`, row.when_display);
    if (row.state === "lapsed") step(false, "Nobody took it", "The days ran out");
    else if (row.state === "withdrawn") step(false, "Taken back", "");
    else {
      step(row.taken_by !== null, row.taken_by === null ? "Waiting for a reviewer" : `${row.taken_by === data.you ? "You" : row.taken_by} took it`, row.taken_by === null ? row.time_left : "");
      step(row.state === "done", row.state === "done" ? "Reviewed" : "Not reviewed yet", row.done_when_display);
    }

    const main = el("div", "rev-d-main");
    main.appendChild(story);
    if (row.note !== "") {
      const bubble = el("div", "rev-bubble");
      append(bubble, [el("span", "rev-av", (row.mine ? "You" : row.requester).slice(0, 1)), el("q", undefined, row.note)]);
      main.appendChild(bubble);
    }
    if (row.state === "done" && row.outcome !== null && row.outcome !== "") {
      const bubble = el("div", "rev-bubble rev-outcome");
      append(bubble, [el("span", "rev-av", (row.taken_by ?? "?").slice(0, 1)), el("q", undefined, String(row.outcome))]);
      main.appendChild(bubble);
    }

    const side = el("div", "rev-d-side");
    side.appendChild(prReference(row));

    const actions = el("div", "rev-d-acts");
    if (row.can_finish) {
      if (view.finishing) main.appendChild(finishForm(row));
      else {
        const finish = buttonOf("Mark as reviewed", "primary");
        finish.addEventListener("click", () => {
          view.finishing = true;
          redraw();
        });
        const release = buttonOf("Let go");
        release.addEventListener("click", () => void run(() => api.releaseReview(pod.id, row.id), "Let go. Somebody else can take it now."));
        append(actions, [finish, release]);
      }
    }
    if (row.can_withdraw) {
      const withdraw = buttonOf("Take it back");
      withdraw.addEventListener("click", () => void run(() => api.withdrawReview(pod.id, row.id), "Taken back. You can ask again whenever you like."));
      actions.appendChild(withdraw);
    }
    if ((row.state === "lapsed" || row.state === "withdrawn") && row.mine && typeof row.pr.id === "string") {
      const again = buttonOf("Ask again", "primary");
      again.addEventListener("click", () => void run(() => api.askReview(pod.id, String(row.pr.id), row.note), "Asked again. The days start from now."));
      actions.appendChild(again);
    }
    if (row.state === "done" && row.review_url !== null && row.review_url !== "") {
      actions.appendChild(githubLink(String(row.review_url), "Read the review"));
    }
    side.appendChild(actions);
    append(box, [main, side]);
    return box;
  };

  /**
   * The pull request as a link. The viewer's own opens in this app's drawer; another member's opens
   * on GitHub, because the drawer answers 404 for a pull request that is not the caller's (item 3).
   */
  /** @param {ReviewRow} row @returns {HTMLElement} */
  const prReference = (row) => {
    const label = `${row.pr.repo} #${row.pr.number}`;
    if (row.mine && typeof row.pr.id === "string") {
      const button = /** @type {HTMLButtonElement} */ (buttonOf(label, "rev-pr-link"));
      button.type = "button";
      button.setAttribute("data-open", String(row.pr.id));
      button.addEventListener("click", () => ctx.openDetail(String(row.pr.id)));
      return button;
    }
    return githubLink(String(row.pr.url), label);
  };

  /**
   * The form a reviewer fills in: one required sentence, an optional link.
   * @param {ReviewRow} row
   * @returns {HTMLElement}
   */
  const finishForm = (row) => {
    const form = el("div", "rev-finish");
    form.setAttribute("data-form", "review-done");
    form.appendChild(el("b", undefined, `Finish your review of ${row.pr.repo} #${row.pr.number}`));
    const outcomeField = el("label", "field col");
    outcomeField.appendChild(text("What did you tell them? One sentence."));
    const outcome = document.createElement("textarea");
    outcome.rows = 2;
    outcome.setAttribute("data-field", "outcome");
    outcome.setAttribute("maxlength", "300");
    outcomeField.appendChild(outcome);
    const linkField = el("label", "field col");
    linkField.appendChild(text("A link to your review on GitHub (optional)."));
    const link = document.createElement("input");
    link.type = "url";
    link.setAttribute("data-field", "url");
    // A placeholder is text, not a request: the scanner in tests/node/m2u-client.test.ts refuses
    // an absolute URL anywhere in the client, so this one carries no scheme.
    link.setAttribute("placeholder", "github.com/…");
    linkField.appendChild(link);
    const error = el("p", "rev-err");
    error.setAttribute("role", "alert");

    const points = Number(data.review_points ?? 0);
    const note = el(
      "p",
      "hint",
      `Finishing earns you ${points} review credits, counts as your rotation turn for this repository, and tells ${row.mine ? "you" : row.requester} straight away.`,
    );

    const buttons = el("div", "row");
    const save = buttonOf(`Mark as reviewed · +${points} credits`, "primary");
    const cancel = buttonOf("Not yet");
    cancel.addEventListener("click", () => {
      view.finishing = false;
      redraw();
    });
    append(buttons, [save, cancel]);

    save.addEventListener("click", async () => {
      const said = outcome.value.trim();
      if (said === "") {
        error.textContent = "Write one sentence about what you said.";
        outcome.focus();
        return;
      }
      const rect = form.closest("[data-key]")?.getBoundingClientRect() ?? null;
      const before = Number(data.your_finished?.credits ?? 0);
      try {
        await api.finishReview(pod.id, row.id, said, link.value.trim());
      } catch (failure) {
        error.textContent = failure instanceof Error ? failure.message : "That review could not be finished.";
        return;
      }
      view.finishing = false;
      view.open = null;
      await refresh();
      reviewStamp(rect, points);
      countUp(glance?.credits ?? null, before, Number(data?.your_finished?.credits ?? before));
      toast(`Marked as reviewed. ${row.mine ? "You" : row.requester} has been told.`);
    });

    append(form, [outcomeField, linkField, note, error, buttons]);
    window.setTimeout(() => outcome.focus(), 0);
    return form;
  };

  /** The list: a toolbar, the sections with their counts, and the rows. */
  const listCard = () => {
    const card = el("section", "card rev-list");
    const bar = el("div", "rev-tools");

    /** @type {Record<string, number>} */
    const counts = {};
    for (const project of data.projects ?? []) counts[project.repo] = 0;
    for (const row of reviewRows(data)) {
      if (row.state === "open" || row.state === "taken") counts[row.pr.repo] = (counts[row.pr.repo] ?? 0) + 1;
    }
    const projectOptions = [
      { value: "all", text: "All projects", count: Object.values(counts).reduce((sum, count) => sum + Number(count), 0) },
      ...(data.projects ?? []).map((/** @type {any} */ project) => ({
        value: String(project.repo),
        text: String(project.repo),
        count: Number(counts[project.repo] ?? 0),
        slot: Number(project.slot),
      })),
    ];

    const filters = el("div", "rev-filters");
    filters.appendChild(
      reviewDropdown("Project", projectOptions, view.project, (value) => {
        view.project = value;
        saveView(pod.id, view);
        redraw();
      }, data),
    );
    filters.appendChild(
      reviewDropdown("Show", SHOW_OPTIONS, view.show, (value) => {
        view.show = value;
        saveView(pod.id, view);
        redraw();
      }, data),
    );
    filters.appendChild(
      reviewDropdown("Group by", GROUP_OPTIONS, view.group, (value) => {
        view.group = value;
        saveView(pod.id, view);
        redraw();
      }, data),
    );
    filters.appendChild(
      reviewDropdown("Sort", SORT_OPTIONS, view.sort, (value) => {
        view.sort = value;
        saveView(pod.id, view);
        redraw();
      }, data),
    );

    const search = el("label", "rev-search");
    search.appendChild(el("span", "rev-dd-lab", "Search"));
    const input = document.createElement("input");
    input.type = "search";
    input.setAttribute("placeholder", "Pull request, title or person");
    input.value = view.q;
    let timer = 0;
    input.addEventListener("input", () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        view.q = input.value.trim();
        redraw();
      }, 160);
    });
    search.appendChild(input);
    searchInput = input;
    filters.appendChild(search);

    const ask = buttonOf("Ask for a review", "primary rev-askbtn");
    ask.addEventListener("click", () => openAskForm());
    append(bar, [filters, ask]);
    card.appendChild(bar);

    if (view.project !== "all" || view.show !== "all" || view.q !== "") {
      const chips = el("div", "rev-active");
      if (view.q !== "") chips.appendChild(clearChip(el("span", undefined, `“${view.q}”`), () => { view.q = ""; }));
      if (view.project !== "all") chips.appendChild(clearChip(projectChip(data, view.project), () => { view.project = "all"; }));
      if (view.show !== "all") {
        const label = SHOW_OPTIONS.find((option) => option.value === view.show)?.text ?? "";
        chips.appendChild(clearChip(el("span", undefined, label), () => { view.show = "all"; }));
      }
      card.appendChild(chips);
    }

    const all = reviewRows(data);
    if (all.length === 0) {
      card.appendChild(
        reviewEmpty(
          "No reviews in this pod yet",
          `Ask the pod to look over one of your pull requests. Whoever takes it has ${data.lapse_days} days, finishing earns ${data.review_points} credits, and nothing is posted to GitHub.`,
          (() => {
            const button = buttonOf("Ask for the first review", "primary");
            button.addEventListener("click", () => openAskForm());
            return button;
          })(),
        ),
      );
      return card;
    }

    const head = el("div", "rev-cols");
    head.setAttribute("aria-hidden", "true");
    for (const label of ["Pull request", "Asked by", "Status", "Time", ""]) head.appendChild(el("span", undefined, label));
    card.appendChild(head);

    for (const section of sections()) {
      const block = el("section", "rev-section");
      const folded = view.folded.has(section.key);
      const heading = /** @type {HTMLButtonElement} */ (buttonOf("", "rev-section-head"));
      heading.type = "button";
      heading.dataset.section = section.key;
      heading.setAttribute("aria-expanded", String(!folded));
      if (section.project !== null && section.project !== undefined) heading.appendChild(projectChip(data, section.project));
      else heading.appendChild(el("span", "rev-section-title", section.title));
      heading.appendChild(el("span", "rev-count", String(section.rows.length)));
      if (section.sub !== undefined) heading.appendChild(el("span", "rev-section-sub", section.sub));
      heading.appendChild(el("i", "rev-chev"));
      heading.addEventListener("click", () => {
        if (folded) view.folded.delete(section.key);
        else view.folded.add(section.key);
        saveView(pod.id, view);
        redraw();
      });
      block.appendChild(heading);

      if (!folded) {
        if (section.rows.length === 0) {
          block.appendChild(
            el(
              "p",
              "rev-none",
              all.length === 0
                ? "Nothing needs you right now. When somebody in the pod asks, it appears here and you are told."
                : "Nothing here with these filters.",
            ),
          );
        }
        const list = el("ul", "rev-rows");
        for (const row of section.rows) list.appendChild(rowNode(row, view.group !== "project"));
        block.appendChild(list);
      }
      card.appendChild(block);
    }

    card.appendChild(
      el(
        "p",
        "hint rev-how",
        `How it works: ask the pod to look over one of your pull requests, and somebody takes it and tells you what they think. A request waits ${data.lapse_days} days, finishing a review earns ${data.review_points} credits, and nothing is posted to GitHub.`,
      ),
    );
    return card;
  };

  /** The drawer the "Ask for a review" button opens: one of the viewer's own open pull requests. */
  const openAskForm = () => {
    const children = [el("h2", undefined, "Ask the pod to look over a pull request")];
    const form = el("div", "rev-ask");
    const pick = el("label", "field col");
    pick.appendChild(text("Which pull request?"));
    const select = document.createElement("select");
    select.id = "review-pr";
    select.setAttribute("data-field", "pr");
    const first = document.createElement("option");
    first.value = "";
    first.textContent = "Choose one of your open pull requests";
    select.appendChild(first);
    for (const row of data.askable?.rows ?? []) {
      const option = document.createElement("option");
      option.value = String(row.id);
      option.textContent = `${row.repo} #${row.number} · ${row.title}${
        row.live_state === "open" ? " (already waiting for a reviewer)" : row.live_state === "taken" ? " (already being reviewed)" : ""
      }`;
      option.disabled = row.live_state !== null && row.live_state !== undefined;
      select.appendChild(option);
    }
    pick.appendChild(select);

    const noteField = el("label", "field col");
    noteField.appendChild(text("What should they look at? (optional)"));
    const note = document.createElement("textarea");
    note.rows = 3;
    note.setAttribute("data-field", "note");
    note.setAttribute("maxlength", "500");
    note.setAttribute("placeholder", "For example: are the error messages clear?");
    noteField.appendChild(note);

    const error = el("p", "rev-err");
    error.setAttribute("role", "alert");
    const row = el("div", "row");
    const go = buttonOf("Ask the pod", "primary");
    const cancel = buttonOf("Cancel");
    cancel.addEventListener("click", () => closeDrawer());
    append(row, [go, cancel]);
    append(form, [pick, noteField, error, row]);
    if ((data.askable?.rows ?? []).length === 0) {
      form.insertBefore(
        el("p", "hint", "You have no open pull requests this pod can review yet. They appear here as the sync finds them."),
        error,
      );
    }
    go.addEventListener("click", async () => {
      if (select.value === "") {
        error.textContent = "Choose a pull request first.";
        select.focus();
        return;
      }
      try {
        await api.askReview(pod.id, select.value, note.value.trim());
      } catch (failure) {
        error.textContent = failure instanceof Error ? failure.message : "That request could not be made.";
        return;
      }
      closeDrawer();
      toast("Asked. The pod can see it now.");
      await refresh();
    });
    children.push(form);
    children.push(
      el("p", "hint", `A request waits ${data.lapse_days} days for somebody to take it, and nothing is posted to GitHub from here.`),
    );
    openDrawer(children);
  };

  /* ---- drawing -------------------------------------------------------- */

  const render = () => {
    wireDropdownCloser();
    clear(body);
    if (glance === null) {
      glance = buildGlance();
      body.appendChild(glance.card);
      updateGlance();
      listNode = listCard();
      body.appendChild(listNode);
      // The charts fill once, as the card arrives; `afterRender` ran before this tab had them, so
      // the tab watches its own once and never again - which is what stops a click replaying them.
      if (!chartsWatched) {
        chartsWatched = true;
        const main = document.getElementById("main");
        if (main instanceof HTMLElement) observeCharts(main, main);
        // The tour's peer-review step points at this card, and the tab reads before it draws - so a
        // tour standing on that step while the read finishes would be looking at the page's header.
        // Telling the tour the page has changed its shape puts the spotlight on the card itself.
        reflowAfterPage();
      }
      return;
    }
    updateGlance();
    if (listNode === null) return;
    const next = listCard();
    listNode.replaceWith(next);
    listNode = next;
  };

  /**
   * Put each figure where it is now, and move the rows that moved. The card is never rebuilt here:
   * that is the whole point of the split between `updateGlance` and this (FR-R2).
   */
  const redraw = () => {
    if (glance === null || listNode === null) {
      render();
      return;
    }
    updateGlance();
    // The list is rebuilt under the search box, so the caret is put back where it was: typing must
    // not lose the field after the first pause.
    const typing = searchInput !== null && document.activeElement === searchInput;
    const caret = typing && searchInput !== null ? searchInput.selectionStart : null;
    flipRows(body, () => {
      const next = listCard();
      listNode?.replaceWith(next);
      listNode = next;
    });
    if (typing && searchInput !== null) {
      searchInput.focus();
      if (caret !== null) {
        try {
          searchInput.setSelectionRange(caret, caret);
        } catch {
          // A search input that will not take a selection is still focused, which is what matters.
        }
      }
    }
  };

  /** Which read is the current one: a slow earlier answer must not land on a later one. */
  let readSeq = 0;

  /** Re-read, then redraw: an action has changed something the server knows about. */
  const refresh = async () => {
    const mine = ++readSeq;
    try {
      await load();
    } catch (error) {
      if (mine !== readSeq) return;
      fail(error);
      return;
    }
    if (mine !== readSeq) return;
    if (data.sharing !== true) {
      renderSharesOff();
      return;
    }
    redraw();
  };

  /**
   * Run one action, say what happened, and re-read.
   * @param {() => Promise<unknown>} action
   * @param {string} done
   */
  const run = async (action, done) => {
    try {
      await action();
    } catch (error) {
      toast(error instanceof Error ? error.message : "That did not go through.");
      return;
    }
    toast(done);
    await refresh();
  };

  void start();
  return [root];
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
