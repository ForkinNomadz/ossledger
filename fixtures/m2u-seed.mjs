/**
 * The M2u browser-run fixture: a member with pull requests in every group.
 *
 * The dates are relative to the moment the run starts, because the interface shows waits
 * ("waited 21 days", "over 14 days"), and a fixed date would make those figures drift
 * out of the range the journeys check. Everything else is fixed, so two runs see the same
 * shape.
 *
 * Shape: 4 in Needs you (one per your-move reason), 30 waiting on maintainers (so the
 * list pages 25 at a time, with waits spanning 1 to 30 days so the "over 14 days" filter
 * has something to keep and something to drop), 2 in the member's own repos, 2 merged and
 * 2 closed. One waiting pull request carries a hostile title.
 *
 * The same file builds the "sync failed" fixture: identical rows, one failed sync run.
 */

const DAY = 86_400_000;

/** The fixture member's login: "your own repo" means a repo whose owner is this (A14). */
const MEMBER_LOGIN = "fixture-dev";

/** @param {string} value */
function q(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * @param {string} nowIso
 * @param {{ failed?: boolean, pendingDetail?: number }} [options] `pendingDetail` leaves
 *   that many open pull requests without a detail sync, so the next chunk has to call
 *   GitHub - which is how the forced-failure run makes the timeline read fail.
 * @returns {string}
 */
export function seedSql(nowIso, options = {}) {
  const now = Date.parse(nowIso);
  const at = (/** @type {number} */ daysAgo) => new Date(now - daysAgo * DAY).toISOString();

  const rows = [];
  const events = [];
  const rounds = [];
  let pendingLeft = options.pendingDetail ?? 0;

  /**
   * @param {object} pr
   * @param {string} pr.id
   * @param {string} pr.repo
   * @param {number} pr.number
   * @param {string} pr.title
   * @param {"open"|"merged"|"closed"} pr.state
   * @param {number} pr.openedDays
   * @param {string|null} [pr.move]
   * @param {string|null} [pr.reason]
   * @param {number|null} [pr.sinceDays]
   * @param {number|null} [pr.mergedDays]
   * @param {number|null} [pr.closedDays]
   * @param {"clean"|"dirty"|"unknown"} [pr.mergeable] the facts the move rule reads (A14), "unknown" when not given
   * @param {"passing"|"failing"|"unknown"} [pr.ci]
   * @param {"approved"|"changes_requested"|"none"} [pr.decision]
   */
  const add = (pr) => {
    const mergedAt = pr.mergedDays !== undefined && pr.mergedDays !== null ? at(pr.mergedDays) : null;
    // A14: the sync stores a merged pull request's close time equal to its merge time.
    const closedAt = mergedAt ?? (pr.closedDays !== undefined && pr.closedDays !== null ? at(pr.closedDays) : null);
    rows.push(
      `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, ` +
        `self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, ` +
        `final_synced_at, mergeable_state, review_decision, ci_state, move_state, move_reason, move_since) VALUES (` +
        [
          q(pr.id),
          q("user-m2u"),
          q(`repo-${pr.repo}`),
          String(pr.number),
          q(pr.title),
          q(pr.state),
          "0",
          "1",
          pr.repo.startsWith(`${MEMBER_LOGIN}/`) ? "1" : "0",
          pr.state === "open" ? "0" : "1",
          q(at(pr.openedDays)),
          closedAt === null ? "NULL" : q(closedAt),
          mergedAt === null ? "NULL" : q(mergedAt),
          q("main"),
          q(`https://github.com/${pr.repo}/pull/${pr.number}`),
          (pr.state === "open" && pendingLeft > 0 ? (pendingLeft -= 1, "NULL") : q(at(0))),
          q(pr.mergeable ?? "unknown"),
          q(pr.decision ?? "none"),
          q(pr.ci ?? "unknown"),
          pr.move === undefined || pr.move === null ? "NULL" : q(pr.move),
          pr.reason === undefined || pr.reason === null ? "NULL" : q(pr.reason),
          pr.sinceDays === undefined || pr.sinceDays === null ? "NULL" : q(at(pr.sinceDays)),
        ].join(", ") +
        ");",
    );
  };

  /** @param {string} prId @param {string} id @param {string} type @param {number} daysAgo @param {object} [extra] */
  const event = (prId, id, type, daysAgo, extra = {}) => {
    events.push(
      `INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state) VALUES (` +
        [
          q(id),
          q(prId),
          q(type),
          q(extra.login ?? "maintainer-anna"),
          extra.bot === true ? "1" : "0",
          extra.association === undefined ? q("MEMBER") : extra.association === null ? "NULL" : q(extra.association),
          q(at(daysAgo)),
          extra.review_state === undefined || extra.review_state === null ? "NULL" : q(extra.review_state),
        ].join(", ") +
        ");",
    );
  };

  /* ---- Needs you: one pull request per your-move reason ---- */
  add({
    id: "pr-conflict",
    repo: "acme/rocket",
    number: 101,
    title: "Bound the parser recursion depth",
    state: "open",
    mergeable: "dirty", // A14: the reason below is only true of a pull request that conflicts
    openedDays: 40,
    move: "your_move",
    reason: "conflicts_with_base",
    sinceDays: 3,
  });
  event("pr-conflict", "ev-conflict-1", "commented", 5, { association: "COLLABORATOR" });

  add({
    id: "pr-changes",
    repo: "acme/rocket",
    number: 102,
    title: "Add backpressure to the ingest queue",
    state: "open",
    openedDays: 30,
    move: "your_move",
    reason: "changes_requested_unaddressed",
    sinceDays: 9,
  });
  event("pr-changes", "ev-changes-1", "reviewed", 9, { review_state: "changes_requested" });

  add({
    id: "pr-comment",
    repo: "beta/tools",
    number: 210,
    title: "Handle an empty configuration file",
    state: "open",
    openedDays: 12,
    move: "your_move",
    reason: "maintainer_commented",
    sinceDays: 5,
  });
  event("pr-comment", "ev-comment-1", "commented", 5, { association: "OWNER" });

  add({
    id: "pr-failing",
    repo: "beta/tools",
    number: 211,
    title: "Fix the off-by-one in the paging helper",
    state: "open",
    ci: "failing", // A14: the reason below is only true of a pull request whose checks fail
    openedDays: 25,
    move: "your_move",
    reason: "failing_checks",
    sinceDays: 6,
  });

  /* ---- Waiting on maintainers: 30, so the list pages, one hostile title ---- */
  const reasons = ["awaiting_first_response", "awaiting_verdict", "awaiting_merge", "awaiting_review_after_push"];
  for (let index = 1; index <= 30; index += 1) {
    const hostile = index === 7;
    add({
      id: `pr-wait-${index}`,
      repo: index % 3 === 0 ? "acme/rocket" : index % 3 === 1 ? "beta/tools" : "gamma/lib",
      number: 300 + index,
      title: hostile
        ? `<script>alert('x')</script> " onmouseover="alert(1)`
        : `Waiting item ${index}: tidy the ${index % 2 === 0 ? "changelog" : "type hints"}`,
      state: "open",
      openedDays: 40 + index,
      move: "their_move",
      reason: reasons[index % reasons.length],
      sinceDays: index,
    });
  }
  event("pr-wait-1", "ev-wait-1", "reviewed", 1, { review_state: "commented" });
  event("pr-wait-2", "ev-wait-2", "reviewed", 2, { review_state: "approved" });
  event("pr-wait-7", "ev-wait-7", "commented", 7, { login: "someone", association: "NONE" });

  /* ---- A14 correction: give each waiting reason the events the move rule needs ----
   * The seed used to stamp these reasons on rows with no review at all, so the rule that
   * derives them (src/whose-move.ts) disagreed with every row but three. Each reason now has the
   * smallest history that really produces it, dated at the wait the row already shows:
   *   awaiting_verdict            a reviewer left a review with no verdict
   *   awaiting_merge              an approving review
   *   awaiting_review_after_push  a "changes requested" review, then the author's push
   *   awaiting_first_response     nothing: nobody has looked
   */
  for (let index = 1; index <= 30; index += 1) {
    if (index === 1 || index === 2 || index === 7) continue; // already shaped above (7: see below)
    const id = `pr-wait-${index}`;
    const reason = reasons[index % reasons.length];
    if (reason === "awaiting_verdict") {
      event(id, `ev-wait-${index}-review`, "reviewed", index, { review_state: "commented" });
    } else if (reason === "awaiting_merge") {
      event(id, `ev-wait-${index}-approval`, "reviewed", index, { review_state: "approved" });
    } else if (reason === "awaiting_review_after_push") {
      event(id, `ev-wait-${index}-changes`, "reviewed", index + 2, { review_state: "changes_requested" });
      event(id, `ev-wait-${index}-push`, "committed", index, { login: "", association: null });
    }
  }
  // pr-wait-7 is awaiting_review_after_push too, and also carries a hostile-looking comment from
  // a stranger: the comment stays, and it gets the same changes-requested review and push.
  event("pr-wait-7", "ev-wait-7-changes", "reviewed", 9, { review_state: "changes_requested" });
  event("pr-wait-7", "ev-wait-7-push", "committed", 7, { login: "", association: null });

  /* ---- In your own repos ---- */
  add({
    id: "pr-own-1",
    repo: `${MEMBER_LOGIN}/main-site`,
    number: 1,
    title: "Release 2.0",
    state: "open",
    openedDays: 10,
    move: "own_repo",
    reason: "own_repository",
    sinceDays: 10,
  });
  add({
    id: "pr-own-2",
    repo: `${MEMBER_LOGIN}/main-site`,
    number: 2,
    title: "Swap the build to the new cache",
    state: "open",
    openedDays: 20,
    move: "own_repo",
    reason: "own_repository",
    sinceDays: 20,
  });

  /* ---- Finished ---- */
  add({
    id: "pr-merged-1",
    repo: "acme/rocket",
    number: 401,
    title: "Speed up the tokenizer",
    state: "merged",
    openedDays: 12,
    mergedDays: 10,
  });
  event("pr-merged-1", "ev-merged-1a", "reviewed", 30, { review_state: "changes_requested" });
  event("pr-merged-1", "ev-merged-1b", "reviewed", 20, { review_state: "approved" });
  rounds.push(`INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES ('pr-merged-1', 1, ${q(at(30))});`);

  add({
    id: "pr-merged-2",
    repo: "beta/tools",
    number: 402,
    title: "Document the flag",
    state: "merged",
    openedDays: 55,
    mergedDays: 30,
  });
  event("pr-merged-2", "ev-merged-2a", "reviewed", 45, { review_state: "approved" });

  add({
    id: "pr-closed-1",
    repo: "gamma/lib",
    number: 501,
    title: "Replace the whole config format",
    state: "closed",
    openedDays: 35,
    closedDays: 20,
  });
  add({
    id: "pr-closed-2",
    repo: "gamma/lib",
    number: 502,
    title: "Drop the legacy shim",
    state: "closed",
    openedDays: 8,
    closedDays: 3,
  });

  const repos = [
    ["acme", "rocket", "Rust"],
    ["beta", "tools", "TypeScript"],
    ["gamma", "lib", "Go"],
    [MEMBER_LOGIN, "main-site", "TypeScript"],
  ]
    .map(
      ([owner, name, language]) =>
        `INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES (` +
        [q(`repo-${owner}/${name}`), q(owner), q(name), q(language), q(at(0))].join(", ") +
        ");",
    )
    .join("\n");

  const failed = options.failed === true;

  return [
    "PRAGMA foreign_keys = ON;",
    `INSERT INTO users (id, github_id, login, created_at) VALUES ('user-m2u', '4242', '${MEMBER_LOGIN}', ${q(at(90))});`,
    repos,
    ...rows,
    ...events,
    ...rounds,
    `INSERT INTO sync_cursors (user_id, phase, cursor, updated_at) VALUES ('user-m2u', 'discover', ` +
      q(JSON.stringify({ page: 1, offset: 0, complete: true, total: rows.length })) +
      `, ${q(at(0))});`,
    `INSERT INTO sync_runs (id, user_id, started_at, finished_at, status, github_calls, graphql_cost, error) VALUES (` +
      [
        q("run-m2u-1"),
        q("user-m2u"),
        q(at(0)),
        q(at(0)),
        // A14: the schema allows running, ok and failed; the sync stores every error as failed.
        q(failed ? "failed" : "ok"),
        "34",
        "22",
        failed ? q("github said 502 for the timeline read") : "NULL",
      ].join(", ") +
      ");",
    "",
  ].join("\n");
}

/**
 * The pod the browser run signs in to, and the second member who shares with it.
 *
 * The Pods pages need a group with more than one person in it: a pod of one says nothing about
 * sharing, ranking or folding repeats. Both members share, so every figure on the pages has
 * something true behind it; the second member's score is lower than the fixture member's, so
 * the ranking has an order rather than a tie.
 */
export const FIXTURE_POD = { id: "space-m2u", name: "Example pod", code: "TESTCODE42" };
/**
 * A pod where nobody has chosen to share. Sharing is opt-in, so this is the normal first state
 * of a pod, and the browser run needs one to show it: the empty state and the button that turns
 * the caller's own sharing on.
 */
export const FIXTURE_QUIET_POD = { id: "space-m2u-quiet", name: "Quiet pod", code: "QUIETCODE4" };
export const FIXTURE_NEIGHBOUR = { id: "user-m2u-neighbour", githubId: "4343", login: "pod-neighbour" };

/**
 * The pod rows, appended to the fixture's SQL. Kept separate so the rest of the fixture reads
 * as one list of pull requests.
 * @param {string} nowIso
 * @returns {string}
 */
export function podSql(nowIso) {
  const at = (/** @type {number} */ daysAgo) =>
    new Date(Date.parse(nowIso) - daysAgo * 86_400_000).toISOString();
  return [
    // Order matters: the neighbour exists before anything points at them, and the pod before
    // its membership rows. A foreign key failure here is the seed being wrong, not the schema.
    `INSERT INTO users (id, github_id, login, created_at) VALUES ('${FIXTURE_NEIGHBOUR.id}', '${FIXTURE_NEIGHBOUR.githubId}', '${FIXTURE_NEIGHBOUR.login}', '${at(35)}') ON CONFLICT(id) DO NOTHING;`,
    `INSERT INTO repos (id, owner, name, primary_language) VALUES ('repo-pod', 'acme', 'slowcoach', 'Go') ON CONFLICT(id) DO NOTHING;`,
    `INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_POD.name}', '${FIXTURE_MEMBER.id}', '${FIXTURE_POD.code}', '${at(40)}');`,
    `INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_MEMBER.id}', 'owner', '${at(40)}');`,
    `INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_NEIGHBOUR.id}', 'member', '${at(35)}');`,
    `INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FIXTURE_MEMBER.id}', '${FIXTURE_POD.id}', 1);`,
    `INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FIXTURE_NEIGHBOUR.id}', '${FIXTURE_POD.id}', 1);`,
    // Find work (M4b): the Example pod tracks a repo with two open issues, one of them claimed by
    // the neighbour, so the page shows both states.
    `INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${FIXTURE_POD.id}', 'repo-pod', '${FIXTURE_MEMBER.id}', '${at(30)}');`,
    `INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('repo-pod', 201, 'Speak the coach timings out loud', '["good first issue"]', 'https://github.com/acme/slowcoach/issues/201', '${at(1)}');`,
    `INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('repo-pod', 202, 'Cache the fixture loader', '["help wanted","go"]', 'https://github.com/acme/slowcoach/issues/202', '${at(2)}');`,
    `INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) VALUES ('claim-m2u', '${FIXTURE_POD.id}', 'repo-pod', 202, '${FIXTURE_NEIGHBOUR.id}', 'claimed', NULL, '${at(3)}', '${at(3)}');`,
    // The rotation (M4c): both members are in it.
    `INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_MEMBER.id}', 1, 0, 0, NULL, 0, '${at(1)}');`,
    `INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_NEIGHBOUR.id}', 1, 0, 0, '${at(1)}', 1, '${at(1)}');`,
    // The pod's issue refresh, recorded with the neighbour's connection (the owner has none in
    // this fixture), so the Repos card has its sentence.
    `INSERT INTO pod_issue_sync (space_id, refreshed_at, member_id, outcome, reason) VALUES ('${FIXTURE_POD.id}', '${at(1)}', '${FIXTURE_NEIGHBOUR.id}', 'ok', NULL);`,
    // The quiet pod: the fixture member is in it and has not chosen to share.
    `INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${FIXTURE_QUIET_POD.id}', '${FIXTURE_QUIET_POD.name}', '${FIXTURE_MEMBER.id}', '${FIXTURE_QUIET_POD.code}', '${at(20)}');`,
    `INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FIXTURE_QUIET_POD.id}', '${FIXTURE_MEMBER.id}', 'owner', '${at(20)}');`,
    `INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FIXTURE_MEMBER.id}', '${FIXTURE_QUIET_POD.id}', 0);`,
    // The neighbour's work: one merge into someone else's repo this week, and one open.
    `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, ci_state, move_state, move_reason, move_since) VALUES ('pr-pod-1', '${FIXTURE_NEIGHBOUR.id}', 'repo-pod', 101, 'Speak the coach timings out loud', 'merged', 0, 1, 0, 0, '${at(9)}', '${at(3)}', '${at(3)}', 'main', 'https://github.com/acme/slowcoach/pull/101', '${at(2)}', 'clean', 'approved', 'passing', NULL, NULL, NULL);`,
    `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, ci_state, move_state, move_reason, move_since) VALUES ('pr-pod-2', '${FIXTURE_NEIGHBOUR.id}', 'repo-pod', 102, 'Cache the fixture loader', 'open', 0, 1, 0, 0, '${at(4)}', NULL, NULL, 'main', 'https://github.com/acme/slowcoach/pull/102', '${at(1)}', 'clean', 'none', 'unknown', 'their_move', 'awaiting_first_response', '${at(4)}');`,
    // The credits (M8): one entry that earned and one that earned nothing with its reason, so the
    // tab shows both sides of the rule rather than a number with nothing behind it.
    //
    // A14 correction: an entry belongs to the author of a MERGED pull request. These two used to
    // credit the fixture member for the neighbour's pull requests, one of them still open, which
    // the credit rules never produce. They now credit the neighbour, who wrote the pull requests:
    // pr-pod-1 (merged, earned) and pr-pod-3, a near-identical repeat merged after it (earned
    // nothing: "repeat"). The member sees the pod's totals and not the neighbour's entries (A27).
    // They are the neighbour's rather than the member's on purpose: this fixture also drives the
    // delete-account journey, and an account that holds credit entries is AUD-03's case, which
    // has its own fix and its own test. They come after the pull requests they point at, or the
    // foreign key refuses them.
    `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, ci_state, move_state, move_reason, move_since) VALUES ('pr-pod-3', '${FIXTURE_NEIGHBOUR.id}', 'repo-pod', 103, 'Speak the coach timings out loud', 'merged', 0, 1, 0, 0, '${at(4)}', '${at(2)}', '${at(2)}', 'main', 'https://github.com/acme/slowcoach/pull/103', '${at(1)}', 'clean', 'approved', 'passing', NULL, NULL, NULL);`,
    `INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) VALUES ('credit-m2u-1', '${FIXTURE_POD.id}', '${FIXTURE_NEIGHBOUR.id}', 'pr-pod-1', 'abc1234', 5, 1, 4, 'earned', '2026-W49', '${at(2)}');`,
    `INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) VALUES ('credit-m2u-2', '${FIXTURE_POD.id}', '${FIXTURE_NEIGHBOUR.id}', 'pr-pod-3', NULL, 2, 2, 0, 'repeat', '2026-W49', '${at(1)}');`,
    "",
  ].join("\n");
}

export const FIXTURE_MEMBER = { id: "user-m2u", githubId: "4242", login: "fixture-dev" };

/**
 * FEAT-1 (D22): the member's followed repositories, with the three states that matter:
 * a plain follow, one with a label filter that matches, one whose chosen label has gone, and one
 * that GitHub stopped answering for (dropped, with its reason).
 *
 * Kept separate from `podSql` for the same reason that is separate from `seedSql`: the pod's
 * work and a member's own follows are different features, and a reader should be able to see
 * one without reading the other.
 * @param {string} nowIso
 * @returns {string}
 */
export function followedSql(nowIso) {
  const at = (/** @type {number} */ daysAgo) =>
    new Date(Date.parse(nowIso) - daysAgo * 86_400_000).toISOString();
  const member = FIXTURE_MEMBER.id;
  return [
    // Four repositories this member follows, and none of them is a pod repository: following is
    // separate from a pod's list (D22), and nothing here may appear on a pod page.
    `INSERT INTO repos (id, owner, name, primary_language) VALUES ('repo-follow-1', 'acme', 'widgets', 'TypeScript') ON CONFLICT(id) DO NOTHING;`,
    `INSERT INTO repos (id, owner, name, primary_language) VALUES ('repo-follow-2', 'acme', 'toolbox', 'Go') ON CONFLICT(id) DO NOTHING;`,
    `INSERT INTO repos (id, owner, name, primary_language) VALUES ('repo-follow-3', 'acme', 'gone', 'Rust') ON CONFLICT(id) DO NOTHING;`,
    `INSERT INTO repos (id, owner, name, primary_language) VALUES ('repo-follow-4', 'acme', 'legacy', 'Ruby') ON CONFLICT(id) DO NOTHING;`,
    // 1: no filter. Three unassigned open issues, one of them with a hostile title.
    `INSERT INTO followed_repos (id, user_id, repo_id, labels, added_at, status, complete_marker, refreshed_at, outcome, reason, open_total, labels_seen) VALUES ('fol-1', '${member}', 'repo-follow-1', '[]', '${at(9)}', 'active', 'marker-1', '${at(0)}', 'ok', NULL, 3, '["bug","good first issue","docs"]');`,
    // 2: a filter that matches one of the two open issues.
    `INSERT INTO followed_repos (id, user_id, repo_id, labels, added_at, status, complete_marker, refreshed_at, outcome, reason, open_total, labels_seen) VALUES ('fol-2', '${member}', 'repo-follow-2', '["good first issue"]', '${at(8)}', 'active', 'marker-2', '${at(1)}', 'ok', NULL, 2, '["good first issue","help wanted"]');`,
    // 3: dropped because GitHub stopped answering for it, with the reason the page must show.
    `INSERT INTO followed_repos (id, user_id, repo_id, labels, added_at, status, drop_reason, dropped_at, refreshed_at, outcome, reason, open_total, labels_seen) VALUES ('fol-3', '${member}', 'repo-follow-3', '[]', '${at(20)}', 'dropped', 'GitHub answered 404: this repository is not public any more, or it no longer exists', '${at(2)}', '${at(2)}', 'failed', 'GitHub answered 404', 0, '[]');`,
    // 4: a filter on a label the repository no longer carries: the flagged state, not "0 match".
    `INSERT INTO followed_repos (id, user_id, repo_id, labels, added_at, status, complete_marker, refreshed_at, outcome, reason, open_total, labels_seen) VALUES ('fol-4', '${member}', 'repo-follow-4', '["good first issue"]', '${at(7)}', 'active', 'marker-4', '${at(3)}', 'ok', NULL, 1, '["docs"]');`,
    // The issues, all from the last complete refresh of each follow (the marker on the row).
    `INSERT INTO followed_issues (follow_id, number, title, labels, url, updated_at, seen_at, seen_marker) VALUES ('fol-1', 31, 'Speak the widget names out loud', '["good first issue"]', 'https://github.com/acme/widgets/issues/31', '${at(0)}', '${at(0)}', 'marker-1');`,
    `INSERT INTO followed_issues (follow_id, number, title, labels, url, updated_at, seen_at, seen_marker) VALUES ('fol-1', 32, 'A bug in the widget loader', '["bug"]', 'https://github.com/acme/widgets/issues/32', '${at(3)}', '${at(0)}', 'marker-1');`,
    `INSERT INTO followed_issues (follow_id, number, title, labels, url, updated_at, seen_at, seen_marker) VALUES ('fol-1', 33, '<script>alert("hostile")</script> and <img src=x onerror=alert(1)>', '["docs"]', 'https://github.com/acme/widgets/issues/33', '${at(5)}', '${at(0)}', 'marker-1');`,
    `INSERT INTO followed_issues (follow_id, number, title, labels, url, updated_at, seen_at, seen_marker) VALUES ('fol-2', 41, 'Document the toolbox flags', '[]', 'https://github.com/acme/toolbox/issues/41', '${at(2)}', '${at(1)}', 'marker-2');`,
    `INSERT INTO followed_issues (follow_id, number, title, labels, url, updated_at, seen_at, seen_marker) VALUES ('fol-2', 42, 'A friendly first issue in the toolbox', '["good first issue"]', 'https://github.com/acme/toolbox/issues/42', '${at(4)}', '${at(1)}', 'marker-2');`,
    `INSERT INTO followed_issues (follow_id, number, title, labels, url, updated_at, seen_at, seen_marker) VALUES ('fol-4', 51, 'Something in the legacy code', '["docs"]', 'https://github.com/acme/legacy/issues/51', '${at(6)}', '${at(3)}', 'marker-4');`,
    "",
  ].join("\n");
}
