/**
 * The FIX-PAGES browser-run fixture: one member in one pod, with the shapes the six page fixes
 * need to be measured on.
 *
 * Separate from the m2u and lane-B fixtures on purpose: this round's run has its own file and
 * its own ids, so the reviewer can merge it without reading the older seeders.
 *
 * Shape:
 *   - pull requests in all five groups (four in Needs you, one waiting, one in the member's own
 *     repo, one merged and one closed, one hidden) so the Pull requests tabs all have a row;
 *   - a pod with two sharing members and two repositories, four open issues: one worth points
 *     from its label, one set by the pod owner, one with no points, and one claimed with the
 *     terms frozen on the claim;
 *   - a rotation turn offered on acme/docs, five days left, and a balance of seven credits;
 *   - one review request asked of the member (so the Overview strip has a count);
 *   - 450 alerts across five kinds (250 reviews, 100 comments, 50 checks, 30 stale, 20 closed),
 *     so "Show more" has three pages and the review filter has two;
 *   - no lesson waiting for a decision (so the Lessons page prints the empty sentence);
 *   - no followed repositories: Find work is the pod's list only.
 */

const DAY = 86_400_000;

/** The member the run signs in as, and the instance owner (so the Lessons queue is read). */
export const FIXTURE = { id: "user-fp", githubId: "4242", login: "fixture-dev" };
/** The other member of the pod: asks for the review in the fixture. */
export const FIXTURE_NEIGHBOUR = { id: "user-fp-nia", githubId: "4343", login: "neighbour-nia" };
export const FIXTURE_POD = { id: "space-fp", name: "Rocket Pod", code: "FP2026" };

/** How many alerts the fixture carries. */
export const ALERT_TOTAL = 450;
/** Alerts per kind: the review kind is over one page (200), the others are under it. */
export const ALERT_KINDS = [
  { type: "review_received", count: 250 },
  { type: "maintainer_commented", count: 100 },
  { type: "ci_failed", count: 50 },
  { type: "stale", count: 30 },
  { type: "pr_closed", count: 20 },
];

/** @param {string} value */
function q(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** The ISO week key (`2026-W50`) a date falls in, as the credits ledger writes it. */
function isoWeekKey(iso) {
  const date = new Date(iso);
  const day = date.getUTCDay() || 7;
  const thursday = new Date(date);
  thursday.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((thursday - yearStart) / DAY + 1) / 7);
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * @param {string} nowIso
 * @returns {string} SQL for `wrangler d1 execute --file`
 */
export function fixpagesSeedSql(nowIso) {
  const now = Date.parse(nowIso);
  const at = (/** @type {number} */ daysAgo) => new Date(now - daysAgo * DAY).toISOString();
  const ahead = (/** @type {number} */ days) => new Date(now + days * DAY).toISOString();
  const rows = [];

  rows.push(`
INSERT INTO users (id, github_id, login, created_at) VALUES (${q(FIXTURE.id)}, ${q(FIXTURE.githubId)}, ${q(FIXTURE.login)}, '2026-11-01T00:00:00Z');
INSERT INTO users (id, github_id, login, created_at) VALUES (${q(FIXTURE_NEIGHBOUR.id)}, ${q(FIXTURE_NEIGHBOUR.githubId)}, ${q(FIXTURE_NEIGHBOUR.login)}, '2026-11-01T00:00:00Z');
`);

  rows.push(`
INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('r-rocket', 'acme', 'rocket', 'Rust', ${q(at(1))});
INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('r-docs', 'acme', 'docs', 'Markdown', ${q(at(1))});
INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('r-own', ${q(FIXTURE.login)}, 'tools', 'Rust', ${q(at(1))});
`);

  /** @type {string[]} */
  const prs = [];
  /** @param {object} pr */
  const addPr = (pr) => {
    const mergedAt = pr.mergedDays !== undefined ? at(pr.mergedDays) : null;
    const closedAt = mergedAt ?? (pr.closedDays !== undefined ? at(pr.closedDays) : null);
    prs.push(
      `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, self_merged_own_repo, ` +
        `reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, ` +
        `review_decision, ci_state, move_state, move_reason, move_since) VALUES (` +
        [
          q(pr.id),
          q(pr.userId ?? FIXTURE.id),
          q(pr.repo),
          String(pr.number),
          q(pr.title),
          q(pr.state),
          "0",
          "1",
          pr.repo === "r-own" ? "1" : "0",
          pr.state === "open" ? "0" : "1",
          q(at(pr.openedDays)),
          closedAt === null ? "NULL" : q(closedAt),
          mergedAt === null ? "NULL" : q(mergedAt),
          q("main"),
          q(`https://github.com/${pr.repo === "r-own" ? `${FIXTURE.login}/tools` : pr.repo === "r-rocket" ? "acme/rocket" : "acme/docs"}/pull/${pr.number}`),
          q(at(0)),
          q(pr.mergeable ?? "clean"),
          q(pr.decision ?? "none"),
          q(pr.ci ?? "unknown"),
          pr.move === undefined || pr.move === null ? "NULL" : q(pr.move),
          pr.reason === undefined || pr.reason === null ? "NULL" : q(pr.reason),
          pr.sinceDays === undefined || pr.sinceDays === null ? "NULL" : q(at(pr.sinceDays)),
        ].join(", ") +
        ");",
    );
  };

  // Needs you: four, one per your-move reason.
  addPr({ id: "pr-conflict", repo: "r-rocket", number: 101, title: "Bound the parser recursion depth", state: "open", openedDays: 20, sinceDays: 5, mergeable: "dirty", move: "your_move", reason: "conflicts_with_base" });
  addPr({ id: "pr-fail", repo: "r-rocket", number: 102, title: "Cache the fixture loader between runs", state: "open", openedDays: 18, sinceDays: 4, ci: "failing", move: "your_move", reason: "failing_checks" });
  addPr({ id: "pr-crev", repo: "r-docs", number: 103, title: "Rewrite the retry budget section", state: "open", openedDays: 16, sinceDays: 3, move: "your_move", reason: "changes_requested_unaddressed" });
  addPr({ id: "pr-comment", repo: "r-docs", number: 104, title: "Add an example of the back-off schedule", state: "open", openedDays: 14, sinceDays: 2, move: "your_move", reason: "maintainer_commented" });
  // Waiting on maintainers.
  addPr({ id: "pr-wait", repo: "r-rocket", number: 105, title: "Speak the coach timings out loud", state: "open", openedDays: 10, sinceDays: 10, move: "their_move", reason: "awaiting_first_response" });
  // The member's own repository.
  addPr({ id: "pr-own", repo: "r-own", number: 106, title: "Tidy the changelog script", state: "open", openedDays: 12, sinceDays: 12, move: "own_repo", reason: "own_repository" });
  // Hidden: handled by the member (its move state is what its facts and events say, like any open one).
  addPr({ id: "pr-hidden", repo: "r-rocket", number: 107, title: "Retire the old import flag", state: "open", openedDays: 9, sinceDays: 9, move: "their_move", reason: "awaiting_first_response" });
  // Finished: one merged (which earned the member seven credits), one closed without merging.
  addPr({ id: "pr-merged", repo: "r-rocket", number: 108, title: "Split the importer into two passes", state: "merged", openedDays: 30, mergedDays: 6 });
  addPr({ id: "pr-closed", repo: "r-docs", number: 109, title: "Draft a troubleshooting page", state: "closed", openedDays: 25, closedDays: 8 });
  // Another member's open pull request, for the pod's review request.
  addPr({ id: "pr-nia", repo: "r-rocket", number: 110, title: "Retry the fixture fetch on a timeout", state: "open", openedDays: 6, sinceDays: 6, userId: FIXTURE_NEIGHBOUR.id, move: "their_move", reason: "awaiting_first_response" });
  rows.push(prs.join("\n"));

  rows.push(`
INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state)
VALUES ('ev-fp-review', 'pr-crev', 'reviewed', 'maintainer-ana', 0, 'MEMBER', ${q(at(3))}, 'changes_requested');
INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state)
VALUES ('ev-fp-comment', 'pr-comment', 'commented', 'maintainer-ana', 0, 'COLLABORATOR', ${q(at(2))}, NULL);
`);

  // A handled pull request does not show under Needs you: it is under Hidden until something new
  // happens on it (D22). `seen_event_at` is the newest event it has, which is none.
  rows.push(`
INSERT INTO member_pr_state (user_id, pr_id, mode, hidden_at, snooze_until, seen_event_at) VALUES (${q(FIXTURE.id)}, 'pr-hidden', 'handled', ${q(at(1))}, NULL, '');
`);

  rows.push(`
INSERT INTO member_settings (user_id, variant, mode, updated_at) VALUES (${q(FIXTURE.id)}, 'riso', 'light', ${q(nowIso)});
`);

  // ---- the pod: two sharing members, two tracked repositories ---------------------------------
  rows.push(`
INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (${q(FIXTURE_POD.id)}, ${q(FIXTURE_POD.name)}, ${q(FIXTURE.id)}, ${q(FIXTURE_POD.code)}, ${q(at(40))});
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (${q(FIXTURE_POD.id)}, ${q(FIXTURE.id)}, 'owner', ${q(at(40))});
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (${q(FIXTURE_POD.id)}, ${q(FIXTURE_NEIGHBOUR.id)}, 'member', ${q(at(35))});
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (${q(FIXTURE.id)}, ${q(FIXTURE_POD.id)}, 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (${q(FIXTURE_NEIGHBOUR.id)}, ${q(FIXTURE_POD.id)}, 1);
INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (${q(FIXTURE_POD.id)}, 'r-rocket', ${q(FIXTURE.id)}, ${q(at(30))});
INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (${q(FIXTURE_POD.id)}, 'r-docs', ${q(FIXTURE.id)}, ${q(at(30))});
`);

  // ---- Find work: four open issues, three sources of points, one claimed with frozen terms ---
  rows.push(`
INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when)
VALUES ('r-rocket', 201, 'Tighten the parser error path', '["size/l"]', 'https://github.com/acme/rocket/issues/201', ${q(at(1))}, NULL,
  'The retry loop stops after three attempts and a test covers it.');
INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when)
VALUES ('r-docs', 202, 'Document the retry budget', '["documentation"]', 'https://github.com/acme/docs/issues/202', ${q(at(2))}, 5, NULL);
INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when)
VALUES ('r-rocket', 203, 'Tidy the changelog', '[]', 'https://github.com/acme/rocket/issues/203', ${q(at(3))}, NULL, NULL);
INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when)
VALUES ('r-rocket', 204, 'Add a timeout to the importer', '["help wanted"]', 'https://github.com/acme/rocket/issues/204', ${q(at(1))}, NULL,
  'The importer gives up after 30 seconds.');
INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at)
VALUES ('claim-fp', ${q(FIXTURE_POD.id)}, 'r-rocket', 204, ${q(FIXTURE.id)}, 'claimed', NULL, ${q(at(1))}, ${q(at(1))});
INSERT INTO claim_terms (claim_id, points, done_when, taken_at)
VALUES ('claim-fp', 4, 'The importer gives up after 30 seconds.', ${q(at(1))});
`);

  // ---- rotation: a turn offered to the member on acme/docs, five days left -------------------
  rows.push(`
INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at)
VALUES (${q(FIXTURE_POD.id)}, ${q(FIXTURE.id)}, 1, 0, 0, NULL, 0, ${q(at(1))});
INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at)
VALUES (${q(FIXTURE_POD.id)}, ${q(FIXTURE_NEIGHBOUR.id)}, 1, 0, 0, NULL, 0, ${q(at(1))});
INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at)
VALUES ('turn-fp', ${q(FIXTURE_POD.id)}, 'r-docs', ${q(FIXTURE.id)}, 'offered', NULL, ${q(at(0))}, ${q(ahead(5))});
`);

  // ---- credits: the member earned seven from the merged pull request --------------------------
  const mergeAt = at(6);
  rows.push(`
INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at)
VALUES ('ce-fp-1', ${q(FIXTURE_POD.id)}, ${q(FIXTURE.id)}, 'pr-merged', 'abc123def456', 7, 0, 7, 'earned', ${q(isoWeekKey(mergeAt))}, ${q(mergeAt)});
`);

  // ---- one review request asked of the member, still open -------------------------------------
  rows.push(`
INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, requested_at, lapse_at)
VALUES ('req-fp-1', ${q(FIXTURE_POD.id)}, 'pr-nia', ${q(FIXTURE_NEIGHBOUR.id)}, 'Please look at the retry loop.', 'open', ${q(at(1))}, ${q(ahead(6))});
`);

  // ---- 450 alerts, newest first by construction, with some seconds shared --------------------
  const alerts = [];
  let index = 0;
  for (const kind of ALERT_KINDS) {
    for (let i = 0; i < kind.count; i += 1) {
      // Two alerts share every fifth second, so a cursor that named only the time would skip or
      // repeat one of them.
      const seconds = Math.floor(index / 2) * 5;
      const createdAt = new Date(now - seconds * 1000).toISOString();
      const id = `al-fp-${String(index + 1).padStart(4, "0")}`;
      alerts.push(
        `INSERT INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at) VALUES (` +
          [q(id), q(FIXTURE.id), q(kind.type), q("pr-wait"), q(`k-${id}`), q(`Alert ${index + 1} of the fixture`), q(createdAt)].join(", ") +
          ");",
      );
      index += 1;
    }
  }
  rows.push(alerts.join("\n"));

  return rows.join("\n");
}
