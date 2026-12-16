/**
 * The FEAT-CR browser fixture: the pods the two tabs need, seeded the way the routes would have
 * written them.
 *
 * Three pods, because the journeys need three different states and one pod cannot be in all of them
 * at once:
 *
 *   - `Rocket Pod` - the viewer owns it and owns one of its repositories, holds an OFFERED turn, and
 *     has a mixed credit history (a task, a review, a rotation turn, and three that earned nothing);
 *   - `Shift Pod` - the viewer holds an ACCEPTED turn with a draft pull request, which is the only
 *     state a turn can be extended from;
 *   - `Quiet Pod` - nothing in it at all, for the empty states.
 *
 * Nothing here touches GitHub: every row is what the sync would have stored.
 */

const DAY = 86_400_000;

export const ME = { id: "user-cr-me", githubId: "5353", login: "alpha" };
export const BETA = { id: "user-cr-beta", githubId: "5354", login: "beta" };
export const GAMMA = { id: "user-cr-gamma", githubId: "5355", login: "gamma" };
export const QUIET_MEMBER = { id: "user-cr-delta", githubId: "5356", login: "delta" };

export const ROCKET_POD = { id: "sp-cr", name: "Rocket Pod", inviteCode: "ROCKET-CR" };
export const SHIFT_POD = { id: "sp-cr-b", name: "Shift Pod", inviteCode: "SHIFT-CR" };
export const SWAP_POD = { id: "sp-cr-c", name: "Swap Pod", inviteCode: "SWAP-CR" };
export const EMPTY_POD = { id: "sp-cr-empty", name: "Quiet Pod", inviteCode: "QUIET-CR" };

export const ROCKET = { id: "7001", owner: "acme", name: "rocket" };
export const DOCS = { id: "7002", owner: "lumen", name: "docs" };
export const TOOLS = { id: "7003", owner: "alpha", name: "tools" };

/**
 * The seed as SQL, with every timestamp relative to `nowIso` so "eight days ago" means what the
 * page's clock thinks it means.
 * @param {string} nowIso
 * @returns {string}
 */
export function featcrSeedSql(nowIso) {
  const at = (daysAgo, hours = 0) => new Date(Date.parse(nowIso) - daysAgo * DAY - hours * 3_600_000).toISOString();
  const ahead = (days) => new Date(Date.parse(nowIso) + days * DAY).toISOString();
  /** The ISO week key the ledger stores. @param {string} iso */
  const week = (iso) => {
    const date = new Date(iso);
    const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    const weekday = (new Date(midnight).getUTCDay() + 6) % 7;
    const start = midnight - weekday * DAY;
    const thursday = new Date(start + 3 * DAY);
    const year = thursday.getUTCFullYear();
    const firstThursday = Date.UTC(year, 0, 4);
    const firstWeekday = (new Date(firstThursday).getUTCDay() + 6) % 7;
    const week1 = firstThursday - firstWeekday * DAY;
    const index = Math.floor((start + 3 * DAY - week1) / (7 * DAY)) + 1;
    return `${year}-W${String(index).padStart(2, "0")}`;
  };

  const lines = [];
  const say = (sql) => lines.push(sql);

  for (const member of [ME, BETA, GAMMA, QUIET_MEMBER]) {
    say(`INSERT INTO users (id, github_id, login, created_at) VALUES ('${member.id}', ${member.githubId}, '${member.login}', '${at(90)}');`);
  }
  for (const pod of [ROCKET_POD, SHIFT_POD, SWAP_POD, EMPTY_POD]) {
    say(`INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${pod.id}', '${pod.name}', '${ME.id}', '${pod.inviteCode}', '${at(80)}');`);
  }
  // Everyone is in Rocket Pod; delta does not share, which is the count the standings state.
  for (const [member, sharing, joined] of [
    [ME, 1, 80],
    [BETA, 1, 70],
    [GAMMA, 1, 60],
    [QUIET_MEMBER, 0, 50],
  ]) {
    say(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${ROCKET_POD.id}', '${member.id}', '${member.id === ME.id ? "owner" : "member"}', '${at(joined)}');`);
    say(`INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${member.id}', '${ROCKET_POD.id}', ${sharing});`);
  }
  for (const member of [ME, BETA]) {
    say(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${SHIFT_POD.id}', '${member.id}', '${member.id === ME.id ? "owner" : "member"}', '${at(40)}');`);
    say(`INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${member.id}', '${SHIFT_POD.id}', 1);`);
  }

  for (const repo of [ROCKET, DOCS, TOOLS]) {
    say(`INSERT INTO repos (id, owner, name, primary_language, is_private) VALUES ('${repo.id}', '${repo.owner}', '${repo.name}', 'TypeScript', 0);`);
    say(`INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${ROCKET_POD.id}', '${repo.id}', '${ME.id}', '${at(70)}');`);
    say(
      `INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when) VALUES ('${repo.id}', 1, 'The oldest open issue in ${repo.owner}/${repo.name}', '[]', 'https://github.com/${repo.owner}/${repo.name}/issues/1', '${at(5)}', NULL, NULL);`,
    );
  }
  say(`INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${SHIFT_POD.id}', '${DOCS.id}', '${ME.id}', '${at(40)}');`);

  // The long project: docs runs four-week turns, set by its owner (lumen is not a member, so the row
  // is what the owner's own setting would have written).
  say(`INSERT INTO rotation_repo_settings (space_id, repo_id, turn_days, set_by, set_at) VALUES ('${ROCKET_POD.id}', '${DOCS.id}', 28, NULL, '${at(20)}');`);

  /* ---- credits: alpha earns 11, from three sources and three kinds of nothing ---- */
  const entry = (id, who, prId, number, title, repo, points, rounds, earned, reason, daysAgo) => {
    const when = at(daysAgo);
    say(
      `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since) ` +
        `VALUES ('${prId}', '${who}', '${repo.id}', ${number}, '${title}', 'merged', 0, 1, 1, '${at(daysAgo + 3)}', '${when}', '${when}', 'main', 'https://github.com/${repo.owner}/${repo.name}/pull/${number}', '${at(0)}', 'clean', 'none', NULL, NULL, NULL);`,
    );
    say(
      `INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) ` +
        `VALUES ('${id}', '${ROCKET_POD.id}', '${who}', '${prId}', 'abc1234', ${points}, ${rounds}, ${earned}, '${reason}', '${week(when)}', '${when}');`,
    );
  };
  // The viewer's own history: a task (+4), a rotation turn (+4), and three that earned nothing.
  entry("cr-1", ME.id, "pr-1", 41, "Fix the flaky clock test", ROCKET, 5, 1, 4, "earned", 1);
  entry("cr-2", ME.id, "pr-2", 19, "Add a JSON export", TOOLS, 4, 0, 0, "own_repo", 9);
  entry("cr-3", ME.id, "pr-3", 9, "Bump the parser version", DOCS, 2, 0, 0, "repeat", 15);
  // The rotation turn: the pull request its claim points at, which is what makes it a turn. The entry
  // comes first, because the claim points at its pull request.
  entry("cr-4", ME.id, "pr-4", 77, "Retry uploads on 429", ROCKET, 6, 2, 4, "earned", 12);
  say(
    `INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) VALUES ('cl-turn', '${ROCKET_POD.id}', '${ROCKET.id}', 1, '${ME.id}', 'merged', 'pr-4', '${at(14)}', '${at(12)}');`,
  );
  say(
    `INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) VALUES ('t-old', '${ROCKET_POD.id}', '${ROCKET.id}', '${ME.id}', 'completed', 'cl-turn', '${at(16)}', '${at(9)}');`,
  );
  // A pod review the viewer finished, and one by beta, so the pod's split has all three sources.
  const reviewPr = "pr-review";
  say(
    `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since) ` +
      `VALUES ('${reviewPr}', '${BETA.id}', '${DOCS.id}', 198, 'Add a glossary page', 'open', 0, 1, 1, '${at(6)}', NULL, NULL, 'main', 'https://github.com/${DOCS.owner}/${DOCS.name}/pull/198', '${at(0)}', 'clean', 'none', 'their_move', 'awaiting_first_response', '${at(5)}');`,
  );
  say(
    `INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at, done_at, outcome, review_url, closed_at) ` +
      `VALUES ('rq-done', '${ROCKET_POD.id}', '${reviewPr}', '${BETA.id}', '', 'done', '${ME.id}', '${at(5)}', '${at(2)}', '${at(4)}', '${at(3)}', 'Looks right to me', NULL, '${at(3)}');`,
  );
  const betaPr = "pr-beta-review";
  say(
    `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since) ` +
      `VALUES ('${betaPr}', '${GAMMA.id}', '${ROCKET.id}', 55, 'Tighten the retry loop', 'open', 0, 1, 1, '${at(8)}', NULL, NULL, 'main', 'https://github.com/${ROCKET.owner}/${ROCKET.name}/pull/55', '${at(0)}', 'clean', 'none', 'their_move', 'awaiting_first_response', '${at(7)}');`,
  );
  say(
    `INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at, done_at, outcome, review_url, closed_at) ` +
      `VALUES ('rq-beta', '${ROCKET_POD.id}', '${betaPr}', '${GAMMA.id}', '', 'done', '${BETA.id}', '${at(7)}', '${at(0)}', '${at(6)}', '${at(5)}', 'Nice', NULL, '${at(5)}');`,
  );
  // A zero entry for beta, so her total is 3 + 3 and gamma has none of her own.
  entry("cr-beta", BETA.id, "pr-6", 12, "Document the cache", ROCKET, 3, 0, 3, "earned", 4);

  /* ---- the rotation: an offered turn for the viewer, one for beta, one accepted elsewhere ---- */
  for (const [member, joined] of [[ME, 80], [BETA, 70], [GAMMA, 60]]) {
    say(`INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) VALUES ('${ROCKET_POD.id}', '${member.id}', 1, 0, ${member === ME ? 1 : 0}, '${at(20)}', ${member === ME ? 2 : 1}, '${at(1)}');`);
  }
  say(
    `INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) VALUES ('t-open', '${ROCKET_POD.id}', '${ROCKET.id}', '${ME.id}', 'offered', NULL, '${at(0, 6)}', '${ahead(5)}');`,
  );
  // The viewer's accepted turn lives in Shift Pod, with a draft pull request on its claim.
  say(
    `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since) ` +
      `VALUES ('pr-shift', '${ME.id}', '${DOCS.id}', 61, 'Move the docs site', 'open', 1, 1, 1, '${at(2)}', NULL, NULL, 'main', 'https://github.com/${DOCS.owner}/${DOCS.name}/pull/61', '${at(0)}', 'clean', 'none', 'your_move', 'awaiting_first_response', '${at(2)}');`,
  );
  say(
    `INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) VALUES ('cl-shift', '${SHIFT_POD.id}', '${DOCS.id}', 1, '${ME.id}', 'pr_opened', 'pr-shift', '${at(3)}', '${at(2)}');`,
  );
  say(
    `INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) VALUES ('t-shift', '${SHIFT_POD.id}', '${DOCS.id}', '${ME.id}', 'accepted', 'cl-shift', '${at(4)}', '${ahead(3)}');`,
  );
  say(`INSERT INTO rotation_turn_extra (turn_id, space_id, accepted_at) VALUES ('t-shift', '${SHIFT_POD.id}', '${at(4)}');`);
  say(`INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) VALUES ('${SHIFT_POD.id}', '${ME.id}', 1, 0, 0, '${at(10)}', 1, '${at(1)}');`);

  // Swap Pod: one repository, one offered turn, kept for the skip-and-rejoin journey - skipping a turn
  // ends it, so it cannot share a pod with the turn the Take journey takes.
  say(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${SWAP_POD.id}', '${ME.id}', 'owner', '${at(30)}');`);
  say(`INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${ME.id}', '${SWAP_POD.id}', 1);`);
  say(`INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${SWAP_POD.id}', '${ROCKET.id}', '${ME.id}', '${at(30)}');`);
  say(`INSERT INTO rotation_members (space_id, user_id, opted_in, paused, not_now_count, window_start, turns_in_window, updated_at) VALUES ('${SWAP_POD.id}', '${ME.id}', 1, 0, 0, '${at(10)}', 0, '${at(1)}');`);
  say(`INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) VALUES ('t-swap', '${SWAP_POD.id}', '${ROCKET.id}', '${ME.id}', 'offered', NULL, '${at(0, 4)}', '${ahead(6)}');`);

  // Quiet Pod: a pod with nothing in it, for the two empty states. The viewer is in it (a member who
  // is not in a pod cannot read it at all), and it has no repositories, no credits and no turns.
  say(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${EMPTY_POD.id}', '${ME.id}', 'owner', '${at(20)}');`);
  say(`INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${ME.id}', '${EMPTY_POD.id}', 1);`);

  return lines.join("\n");
}
