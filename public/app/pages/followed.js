// @ts-check
/**
 * The followed-repos section, shared by Find work and Settings (D22, FEAT-1).
 *
 * One section, two places, because the rules are the same in both and a second copy of a rule is
 * a rule that drifts. On Find work it is the reading side: what you follow, how many open issues
 * there are, and the issues themselves. In Settings it is the editing side: the follow box, the
 * label filter, and removing a repository.
 *
 * The wording is the design reference's (`design/reference/structure.js`, Find work's "Repos you
 * follow" card and Settings' "Repos you follow"): "N open issues in total. Choose a repo to show
 * only its issues", "A label filter is optional... both numbers are shown ("39 match, of 20,754
 * open")... If a label is later renamed or deleted on GitHub, the filter is flagged instead of
 * silently showing zero", and "Count only these labels".
 *
 * Three things this section is careful about:
 *  - every number it shows came from the server (`counts_display`, `total_display`), so a
 *    filtered count cannot drift from the list beside it;
 *  - a repository whose label has gone says so where its numbers would be, and never says
 *    "0 match" (A34);
 *  - a failed or dropped refresh is a sentence with its reason, not an empty list (A35, A36).
 */

import { append, buttonOf, el, empty, figure, table, text } from "../dom.js";
import { api } from "../api.js";
import { toast } from "../chrome.js";

/** @typedef {{ reload: () => void }} FollowedCtx */

/**
 * @param {any} payload
 * @param {FollowedCtx} ctx
 * @param {"work" | "settings"} mode
 * @returns {HTMLElement[]}
 */
export function followedSection(payload, ctx, mode) {
  const followed = payload.followed ?? null;
  if (followed === null) {
    const card = el("section", "card");
    card.setAttribute("data-card", "followed");
    card.appendChild(el("h2", undefined, "Repos you follow"));
    card.appendChild(el("p", "hint", "Your followed repositories could not be loaded. Reload the page to try again."));
    return [card];
  }
  return mode === "settings" ? [settingsCard(followed, ctx)] : [reposCard(followed, ctx), issuesCard(followed, ctx)];
}

/**
 * The reading side: one total, the per-repository breakdown, and what each repository's filter is
 * doing. Every figure is server-computed; the `data-figure` names let the browser check compare
 * the page with the API field by field.
 * @param {any} followed
 * @param {FollowedCtx} ctx
 */
function reposCard(followed, ctx) {
  const card = el("section", "card");
  card.setAttribute("data-card", "followed-repos");
  card.appendChild(el("h2", undefined, "Repos you follow"));

  const total = figure("b", "followed-total", "followed.total", followed.total_display);
  const line = el("p", "hint");
  const incomplete = (followed.repos ?? []).some((/** @type {any} */ repo) => repo.counts_display === "Not counted yet");
  append(line, [
    total,
    ` open issues ${incomplete ? "counted so far" : "in total"}, across ${String(followed.repos_display)} ` +
      `${followed.repos_display === "1" ? "repository" : "repositories"}. Choose a repo to show only its issues.`,
  ]);
  card.appendChild(line);

  /** @type {any[]} */
  const repos = followed.repos ?? [];
  if (repos.length === 0) {
    card.appendChild(empty("You do not follow any repositories yet. Add one below, or in Settings."));
  } else {
    card.appendChild(
      table(
        ["Repository", "Open issues", "Filter", ""],
        repos.map((repo, index) => {
          const name = el("span");
          const link = el(repo.matched > 0 || (!repo.filter_on && repo.open > 0) ? "a" : "span", undefined, repo.full_name);
          link.setAttribute("href", "#");
          link.addEventListener("click", (event) => {
            event.preventDefault();
            const list = card.parentElement?.querySelector('[data-card="followed-issues"]');
            const select = list?.querySelector("select");
            if (!(select instanceof HTMLSelectElement)) return;
            if (!Array.from(select.options).some((option) => option.value === repo.full_name)) {
              select.add(new Option(repo.full_name, repo.full_name));
            }
            select.value = repo.full_name;
            select.dispatchEvent(new Event("change"));
            list?.scrollIntoView({ block: "nearest" });
            select.focus();
          });
          name.appendChild(link);
          name.appendChild(el("span", "hint blk", String(repo.note ?? "")));

          const counts = figure("span", undefined, `followed.repo.${index}.counts`, String(repo.counts_display));

          const filter = el("span");
          if (repo.filter_on === true) {
            filter.appendChild(text(`Only ${(repo.labels ?? []).join(", ")}`));
            if ((repo.missing_labels ?? []).length > 0) {
              filter.appendChild(
                el(
                  "span",
                  "hint blk",
                  `${(repo.missing_labels ?? []).join(", ")}: no longer on the repository's open issues, so it may have been renamed or deleted. Clear the filter or choose another label.`,
                ),
              );
            }
          } else {
            filter.appendChild(el("span", "hint", "Off"));
          }

          const action = el("span");
          const remove = buttonOf("Unfollow");
          remove.addEventListener("click", async () => {
            try {
              await api.unfollow(repo.id);
              toast(`No longer following ${repo.full_name}.`);
              ctx.reload();
            } catch (error) {
              toast(error instanceof Error ? error.message : "That repository could not be removed.");
            }
          });
          action.appendChild(remove);

          return [{ node: name }, { node: counts, className: "r" }, { node: filter }, { node: action, className: "a" }];
        }),
        { headClassName: ["", "r", "", "a"] },
      ),
    );
  }

  // A repository that turns private or disappears keeps its reason, so it is never silently gone.
  /** @type {any[]} */
  const dropped = followed.dropped ?? [];
  if (dropped.length > 0) {
    card.appendChild(el("h3", "sub", `Dropped (${String(followed.dropped_display)})`));
    card.appendChild(
      table(
        ["Repository", "Why", ""],
        dropped.map((entry) => {
          const label = el("div");
          label.appendChild(el("b", undefined, entry.full_name));
          if (entry.when_day) label.appendChild(el("span", "hint blk", `Dropped ${entry.when_day}`));
          const remove = buttonOf("Remove");
          remove.addEventListener("click", async () => {
            try {
              await api.unfollow(entry.id);
              toast(`${entry.full_name} removed from your list.`);
              ctx.reload();
            } catch (error) {
              toast(error instanceof Error ? error.message : "That entry could not be removed.");
            }
          });
          return [{ node: label }, { node: text(String(entry.reason ?? "")) }, { node: remove, className: "a" }];
        }),
        { headClassName: ["", "", "a"] },
      ),
    );
  }

  card.appendChild(followRow(ctx));
  card.appendChild(
    el(
      "p",
      "hint",
      "A label filter is optional and lives in Settings. When one is on, both numbers are shown " +
        '("39 match, of 20,754 open") so nothing is hidden, and matching any one of the chosen labels is enough.',
    ),
  );
  return card;
}

/**
 * The list itself: the open issues nobody is assigned to, from the repositories you follow.
 * Hostile titles are text nodes, never markup (public/app/dom.js has no innerHTML).
 * @param {any} followed
 * @param {FollowedCtx} ctx
 */
function issuesCard(followed, ctx) {
  const card = el("section", "card");
  card.setAttribute("data-card", "followed-issues");
  card.appendChild(el("h2", undefined, "Open issues in the repositories you follow"));

  /** @type {any[]} */
  const issues = followed.issues ?? [];
  const listing = el("p", "hint");
  append(listing, [
    figure("b", "followed-listed", "followed.listed", String(followed.listed_display)),
    " open issues with nobody assigned",
    followed.truncated === true ? ", showing the first of them" : "",
    ".",
  ]);
  card.appendChild(listing);

  if (issues.length === 0) {
    card.appendChild(
      empty(
        followed.repos?.length === 0
          ? "Follow a repository to see its open issues here."
          : followed.repos.some((/** @type {any} */ repo) => repo.outcome === "failed" || repo.outcome === "never")
            ? "Some issues could not be loaded. See the refresh status above."
            : "No open issues match those filters.",
      ),
    );
    return card;
  }

  // One filter, client-side over what the API returned: the repository. The label filter is per
  // repository and is applied by the server, so the numbers and the list cannot disagree.
  const repos = [...new Set(issues.map((issue) => issue.repo))];
  /** @type {{ repo: string }} */
  const state = { repo: "" };
  const tools = el("div", "tools");
  const label = el("label");
  label.appendChild(document.createTextNode("Repository "));
  const select = /** @type {HTMLSelectElement} */ (el("select"));
  select.setAttribute("aria-label", "Show only one repository's issues");
  const all = el("option", undefined, `All ${String(repos.length)} repositories`);
  all.setAttribute("value", "");
  select.appendChild(all);
  for (const repo of repos) {
    const option = el("option", undefined, repo);
    option.setAttribute("value", repo);
    select.appendChild(option);
  }
  label.appendChild(select);
  tools.appendChild(label);
  card.appendChild(tools);

  const body = el("tbody", undefined, undefined);
  const draw = () => {
    body.replaceChildren();
    const shown = issues.filter((issue) => state.repo === "" || issue.repo === state.repo);
    for (const issue of shown) {
      const row = el("tr");
      // FP-1: each cell carries its column's label so the stacked phone layout can show it.
      const title = el("td");
      title.setAttribute("data-label", "Issue");
      const link = el("a", undefined, issue.title);
      link.setAttribute("href", issue.url);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener");
      title.appendChild(link);
      title.appendChild(el("span", "hint blk", `${issue.repo} #${String(issue.number)}`));
      const labels = el("td");
      labels.setAttribute("data-label", "Labels");
      const shownLabels = (issue.labels ?? []).slice(0, 2);
      labels.appendChild(text(shownLabels.length === 0 ? "none" : shownLabels.join(", ")));
      if ((issue.labels ?? []).length > 2) labels.appendChild(el("span", "hint", ` +${(issue.labels ?? []).length - 2}`));
      const when = el("td", "r", issue.updated_day === null ? "unknown" : String(issue.updated_day));
      when.setAttribute("data-label", "Last activity");
      row.appendChild(title);
      row.appendChild(labels);
      row.appendChild(when);
      body.appendChild(row);
    }
    if (shown.length === 0) {
      const row = el("tr");
      const cell = el("td");
      cell.setAttribute("colspan", "3");
      cell.appendChild(el("p", "empty", "No open issues match that filter."));
      row.appendChild(cell);
      body.appendChild(row);
    }
  };
  select.addEventListener("change", () => {
    state.repo = select.value;
    draw();
  });
  draw();

  const head = el("thead");
  const headRow = el("tr");
  for (const [label2, className] of /** @type {const} */ ([["Issue", ""], ["Labels", ""], ["Last activity", "r"]])) {
    headRow.appendChild(el("th", className, label2));
  }
  head.appendChild(headRow);
  const tableElement = el("table");
  tableElement.appendChild(head);
  tableElement.appendChild(body);
  card.appendChild(tableElement);
  void ctx;
  return card;
}

/**
 * The editing side: the same list, with the label filter's chips and the follow box.
 *
 * A chip is a toggle: pressing one adds or removes that label from the repository's filter, and
 * saving is immediate, so there is no Save button to forget. A label the repository no longer
 * carries is shown as a chip too, marked, so the filter can be cleared rather than looking empty.
 * @param {any} followed
 * @param {FollowedCtx} ctx
 */
function settingsCard(followed, ctx) {
  const card = el("section", "card");
  card.setAttribute("data-card", "followed-settings");
  card.appendChild(el("h2", undefined, "Repos you follow"));
  card.appendChild(
    el("p", "hint", "Their open issues appear in Find work and in your open-issue count. Following is private: nothing about these repositories appears on a pod page."),
  );

  /** @type {any[]} */
  const repos = followed.repos ?? [];
  if (repos.length === 0) {
    card.appendChild(empty("You do not follow any repositories yet."));
  } else {
    for (const repo of repos) card.appendChild(filterRow(repo, ctx));
  }

  card.appendChild(followRow(ctx));
  card.appendChild(
    el(
      "p",
      "hint",
      "A label filter is optional. When one is on, both numbers are shown (\"39 match, of 20,754 open\") so " +
        "nothing is hidden, and matching any one of the chosen labels is enough. If a label is later renamed " +
        "or deleted on GitHub, the filter is flagged instead of silently showing zero.",
    ),
  );
  return card;
}

/**
 * One repository in Settings: its counts, its label chips, and Remove.
 * @param {any} repo
 * @param {FollowedCtx} ctx
 */
function filterRow(repo, ctx) {
  const block = el("div", "follow-row");
  block.setAttribute("data-follow", repo.id);

  const head = el("div", "row");
  const name = el("div");
  name.appendChild(el("b", undefined, repo.full_name));
  name.appendChild(el("span", "hint blk", `${String(repo.counts_display)} · ${String(repo.note ?? "")}`));
  head.appendChild(name);

  const remove = buttonOf("Remove");
  remove.addEventListener("click", async () => {
    try {
      await api.unfollow(repo.id);
      toast(`No longer following ${repo.full_name}.`);
      ctx.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : "That repository could not be removed.");
    }
  });
  head.appendChild(remove);
  block.appendChild(head);

  const chosen = new Set((repo.labels ?? []).map((/** @type {unknown} */ label) => String(label).toLowerCase()));
  const available = [
    ...new Set([...(repo.available_labels ?? []), ...(repo.labels ?? [])].map((/** @type {unknown} */ label) => String(label))),
  ];
  const missing = new Set((repo.missing_labels ?? []).map((/** @type {unknown} */ label) => String(label).toLowerCase()));

  if (available.length === 0) {
    block.appendChild(
      el("p", "hint", "Count only these labels: no labels are known yet. They arrive with the repository's first refresh."),
    );
    return block;
  }

  const chips = el("div", "chips");
  chips.setAttribute("role", "group");
  chips.setAttribute("aria-label", `Label filter for ${String(repo.full_name)}`);

  /** @param {string[]} labels */
  const save = async (labels) => {
    try {
      await api.setFollowedLabels(repo.id, labels);
      ctx.reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : "That filter could not be saved.");
    }
  };

  const all = buttonOf("All issues");
  all.setAttribute("aria-pressed", chosen.size === 0 ? "true" : "false");
  all.addEventListener("click", () => {
    void save([]);
  });
  chips.appendChild(all);

  for (const label of available) {
    const key = label.toLowerCase();
    const chip = buttonOf(label);
    chip.setAttribute("aria-pressed", chosen.has(key) ? "true" : "false");
    if (missing.has(key)) {
      chip.appendChild(el("span", "hint", " · no longer carried"));
      chip.setAttribute("title", "This label is no longer on the repository's open issues: it may have been renamed or deleted.");
    }
    chip.addEventListener("click", () => {
      const next = new Set(chosen);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      const labels = available.filter((/** @type {string} */ candidate) => next.has(candidate.toLowerCase()));
      void save(labels);
    });
    chips.appendChild(chip);
  }
  block.appendChild(el("p", "hint", "Count only these labels"));
  block.appendChild(chips);

  if (missing.size > 0) {
    block.appendChild(
      el(
        "p",
        "hint",
        `${[...missing].join(", ")}: no longer on this repository's open issues, so the filter is flagged rather than showing zero matches.`,
      ),
    );
  }
  return block;
}

/**
 * The follow box: `owner/repository`, as the reference's Settings card has it.
 * @param {FollowedCtx} ctx
 */
function followRow(ctx) {
  const row = el("div", "row");
  const input = /** @type {HTMLInputElement} */ (el("input"));
  input.type = "text";
  input.setAttribute("placeholder", "owner/repository");
  input.setAttribute("aria-label", "Repository to follow");
  input.setAttribute("data-follow-input", "");
  const button = buttonOf("Follow");
  button.addEventListener("click", async () => {
    const repo = input.value.trim();
    if (repo === "") {
      toast("Type a repository as owner/repository.");
      return;
    }
    try {
      const answer = await api.follow(repo);
      toast(String(answer?.note ?? `Following ${repo}.`));
      ctx.reload();
    } catch (error) {
      const message = error instanceof Error ? error.message : "That repository could not be followed.";
      toast(
        message === "repo_not_found"
          ? "GitHub does not have that repository."
          : message === "private_repo"
            ? "Only public repositories can be followed."
            : message === "repo_required"
              ? "Type a repository as owner/repository."
              : message === "github_not_connected"
                ? "Connect GitHub first: following reads the repository with your own connection."
                : message,
      );
    }
  });
  row.appendChild(input);
  row.appendChild(button);
  return row;
}