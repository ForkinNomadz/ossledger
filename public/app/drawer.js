// @ts-check
/**
 * The drawer: one pull request's history and its actions, and the follow-up draft.
 *
 * The content comes from GET /api/v1/prs/detail - the same row the list shows, its
 * events newest first, and which actions apply. The draft is the server's text; the
 * textarea is there to edit before copying, and nothing is ever posted to GitHub.
 */

import { append, buttonOf, el, kv } from "./dom.js";
import { closeDrawer, openDrawer, drawerHeader, toast } from "./chrome.js";
import { api } from "./api.js";

/**
 * @typedef {object} DrawerHandlers
 * @property {(id: string) => void} handle
 * @property {(id: string) => void} snooze
 * @property {(id: string) => void} restore
 * @property {(input: { text: string, target: string, pr_id: string }) => Promise<void>} saveLesson
 * @property {() => void} lessonSaved
 * @property {(message: string) => void} lessonFailed
 * @property {() => void} reload
 * @property {() => void} close
 */

/**
 * @param {any} detail
 * @param {DrawerHandlers} handlers
 * @returns {void}
 */
export function showDetail(detail, handlers) {
  const pr = detail.pr;

  const children = [
    drawerHeader(`${pr.repo} #${pr.number}`),
    el("h2", undefined, pr.title),
  ];

  if (pr.state === "open" && pr.group !== "hidden") {
    children.push(badge(pr.badge));
    children.push(
      kv([
        { label: "Why", value: pr.reason ?? "" },
        {
          label: "What to do",
          value:
            pr.draft !== null && pr.draft !== undefined
              ? `It has waited over ${detail.follow_up_days} days. A polite follow-up may help.`
              : (pr.next_step ?? ""),
        },
        { label: "Waiting", value: pr.waited },
      ]),
    );

    const actions = el("div", "row");
    actions.appendChild(externalLink(pr.url, "Open on GitHub", "primary"));
    if (detail.can_handle) {
      actions.appendChild(actionButton("Mark as handled", () => handlers.handle(pr.id)));
    }
    if (detail.can_snooze) {
      actions.appendChild(actionButton("Snooze 3 days", () => handlers.snooze(pr.id)));
    }
    if (pr.draft !== null && pr.draft !== undefined && pr.draft.eligible === true) {
      actions.appendChild(actionButton("Draft a follow-up", () => showFollowUp(detail, handlers)));
    }
    // lane B / M6: a lesson can be saved from any pull request, open or finished (the reference
    // puts it beside the other actions in both branches).
    actions.appendChild(actionButton("Save a lesson", () => showLesson(detail, handlers)));
    // FEAT-2 (D22): ask a pod you share with to review this pull request before it goes upstream.
    // Offered on an open pull request only: a review request is for work still in flight.
    actions.appendChild(actionButton("Ask my pod to review", () => showAskReview(detail, handlers)));
    children.push(actions);
  } else if (pr.state === "open") {
    children.push(badge(pr.badge));
    children.push(
      el(
        "p",
        "hint",
        pr.hide !== null && pr.hide !== undefined && pr.hide.mode === "snoozed"
          ? "Snoozed for 3 days. It comes back on its own."
          : "Marked as handled. It comes back by itself if something new happens.",
      ),
    );
    const actions = el("div", "row");
    actions.appendChild(externalLink(pr.url, "Open on GitHub", "primary"));
    if (detail.can_restore) actions.appendChild(actionButton("Bring back", () => handlers.restore(pr.id)));
    children.push(actions);
    children.push(kv([{ label: "Why it was waiting", value: pr.reason ?? "" }]));
  } else {
    children.push(
      el("p", undefined, `${pr.outcome ?? ""}. Opened ${pr.opened_ago}.`),
    );
    const actions = el("div", "row");
    actions.appendChild(externalLink(pr.url, "Open on GitHub", "primary"));
    actions.appendChild(actionButton("Save a lesson", () => showLesson(detail, handlers)));
    children.push(actions);
  }

  children.push(el("h3", undefined, "What has happened"));
  const events = el("ol", "events");
  for (const event of detail.events) {
    const item = el("li");
    item.appendChild(el("b", undefined, event.text));
    item.appendChild(el("span", undefined, event.ago));
    events.appendChild(item);
  }
  children.push(events);

  openDrawer(children);
}

/**
 * The follow-up draft: the reference's second drawer. The text is the server's; the
 * member edits it and copies it, and nothing leaves the page.
 * @param {any} detail
 * @param {DrawerHandlers} handlers
 * @returns {void}
 */
export function showFollowUp(detail, handlers) {
  const pr = detail.pr;
  const draft = pr.draft;

  const children = [
    drawerHeader(`${pr.repo} #${pr.number}`),
    el("h2", undefined, "Draft a follow-up"),
    el(
      "p",
      "hint",
      `It has waited ${pr.waited}. Edit this, then paste it as a comment on GitHub. Nothing is posted from here.`,
    ),
  ];

  const textarea = /** @type {HTMLTextAreaElement} */ (el("textarea"));
  textarea.rows = 7;
  textarea.id = "draft";
  textarea.value = draft !== null && draft !== undefined ? draft.text : "";
  children.push(textarea);

  const actions = el("div", "row");

  const copy = buttonOf("Copy text", "primary");
  copy.addEventListener("click", async () => {
    textarea.select();
    let copied = false;
    try {
      if (navigator.clipboard !== undefined) {
        await navigator.clipboard.writeText(textarea.value);
        copied = true;
      }
    } catch {
      copied = false;
    }
    toast(copied ? "Text copied. Paste it as a comment on GitHub." : "Select the text above and copy it.");
  });
  actions.appendChild(copy);
  actions.appendChild(externalLink(pr.url, "Open on GitHub"));
  actions.appendChild(actionButton("Snooze 3 days instead", () => handlers.snooze(pr.id)));
  children.push(actions);

  openDrawer(children);
}

/**
 * lane B / M6: the "Save a lesson" drawer. Two fields, the member's own words and which kind of
 * lesson it is; the lesson is private until they offer it on the Lessons page, and the page
 * says so before anything is typed.
 * @param {any} detail
 * @param {DrawerHandlers} handlers
 * @returns {void}
 */
function showLesson(detail, handlers) {
  const pr = detail.pr;
  const children = [
    drawerHeader(`${pr.repo} #${pr.number}`),
    el("h2", undefined, "Save a lesson"),
  ];

  const textField = el("label", "field col");
  textField.appendChild(document.createTextNode("What would you do differently next time?"));
  const area = document.createElement("textarea");
  area.setAttribute("rows", "4");
  area.id = "ltext";
  area.setAttribute("placeholder", "One or two sentences.");
  textField.appendChild(area);
  children.push(textField);

  const targetField = el("label", "field col");
  targetField.appendChild(document.createTextNode("Which kind of lesson is it?"));
  const select = document.createElement("select");
  select.id = "ltarget";
  const bundle = document.createElement("option");
  bundle.value = "bundle";
  bundle.textContent = "Contributing well (the Standard)";
  const app = document.createElement("option");
  app.value = "app";
  app.textContent = "This platform (a bug or a gap)";
  select.appendChild(bundle);
  select.appendChild(app);
  targetField.appendChild(select);
  children.push(targetField);

  children.push(
    el("p", "hint", "Private to you unless you later choose to offer it on the Lessons page."),
  );

  const save = buttonOf("Save", "primary");
  save.addEventListener("click", () => {
    void (async () => {
      const text = area.value.trim();
      if (text === "") return handlers.lessonFailed("Write a sentence first.");
      try {
        await handlers.saveLesson({ text, target: select.value, pr_id: pr.id });
        handlers.lessonSaved();
      } catch (error) {
        handlers.lessonFailed(error instanceof Error ? error.message : "That lesson was not saved.");
      }
    })();
  });
  const cancel = buttonOf("Cancel");
  cancel.addEventListener("click", () => handlers.close());
  const row = el("div", "row");
  row.appendChild(save);
  row.appendChild(cancel);
  children.push(row);

  openDrawer(children);
}

/**
 * FEAT-2 (D22): the "Ask my pod to review" drawer. One pod (the member chooses), one optional
 * note, and the server's rules answer the rest: the pull request must be open and confirmed as
 * theirs, and the member must share with the pod.
 * @param {any} detail
 * @param {DrawerHandlers} handlers
 * @returns {void}
 */
function showAskReview(detail, handlers) {
  const pr = detail.pr;
  const children = [
    drawerHeader(`${pr.repo} #${pr.number}`),
    el("h2", undefined, "Ask my pod to review"),
    el("p", "hint", "A request waits seven days for a member of the pod. Nothing is posted to GitHub from here."),
  ];

  void (async () => {
    try {
      const spaces = await api.pods();
      const pods = /** @type {any[]} */ (spaces.spaces ?? []).filter((/** @type {any} */ pod) => pod.sharing === true);
      if (pods.length === 0) {
        children.push(
          el("p", "hint", "You are not in a pod you share with. Join one, or turn sharing on in the pod's Members tab."),
        );
        openDrawer(children);
        return;
      }

      const podField = el("label", "field col");
      podField.appendChild(document.createTextNode("Which pod?"));
      const select = document.createElement("select");
      select.id = "review-pod";
      for (const pod of pods) {
        const option = document.createElement("option");
        option.value = pod.id;
        option.textContent = pod.name;
        select.appendChild(option);
      }
      podField.appendChild(select);
      children.push(podField);

      const noteField = el("label", "field col");
      noteField.appendChild(document.createTextNode("A note for the reviewer (optional)."));
      const note = document.createElement("textarea");
      note.rows = 3;
      note.id = "review-note";
      note.setAttribute("placeholder", "What would you like a second pair of eyes on?");
      noteField.appendChild(note);
      children.push(noteField);

      const row = el("div", "row");
      const save = buttonOf("Ask", "primary");
      save.addEventListener("click", async () => {
        try {
          await api.askReview(select.value, pr.id, note.value.trim());
          toast("Asked. The pod's Reviews tab shows it.");
          closeDrawer();
          handlers.reload();
        } catch (error) {
          toast(error instanceof Error ? error.message : "That request could not be made.");
        }
      });
      const cancel = buttonOf("Cancel");
      cancel.addEventListener("click", () => handlers.close());
      append(row, [save, cancel]);
      children.push(row);

      openDrawer(children);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Your pods could not be read.");
      handlers.close();
    }
  })();
}

/**
 * @param {string} label
 * @param {() => void} run
 * @returns {HTMLElement}
 */
function actionButton(label, run) {
  const button = buttonOf(label);
  button.addEventListener("click", () => {
    closeDrawer();
    run();
  });
  return button;
}

/**
 * @param {string} href
 * @param {string} label
 * @param {string} [className]
 * @returns {HTMLElement}
 */
function externalLink(href, label, className) {
  const link = el("a", className ? `btn ${className}` : "btn", label);
  link.setAttribute("href", href);
  link.setAttribute("target", "_blank");
  link.setAttribute("rel", "noopener noreferrer");
  return link;
}

/**
 * @param {string} label
 * @returns {HTMLElement}
 */
function badge(label) {
  const element = el("p");
  const className =
    label === "Needs you" ? "b-need" : label === "Waiting on maintainer" ? "b-wait" : "b-own";
  element.appendChild(el("span", `badge ${className}`, label));
  return element;
}

/** Re-exported so the page modules can build a drawer body without importing chrome too. */
export { append };