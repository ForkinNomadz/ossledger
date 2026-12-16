/**
 * The FEAT-AML browser fixture: one pod with everything the three tabs draw, and one empty pod.
 *
 *   - Rocket Pod (`sp-aml`): alpha (the viewer, owner), beta and gamma share; delta does not.
 *     Two repositories (acme/rocket, acme/other) give two project colours. The board has a stuck
 *     pull request, one in review, a lane with more than five cards ("and 1 more"), and a lane
 *     with nothing on it would be a fourth sharing member - instead every sharing member has work,
 *     and delta's pull request must appear nowhere. The timeline holds every kind, a fold inside a
 *     day, enough events for three pages, one event past the 90-day edge, a bot's review and a
 *     self review that must not appear. The metrics have merges across the 30-day and 90-day
 *     windows, a first-try merge, a closed pull request, an own-repo merge, medians and weekly
 *     history. The leaderboard has eight frozen weeks (with ties, a won week and a streak) and
 *     this week's live merges.
 *   - Quiet Pod (`sp-aml-empty`): the viewer shares with it and there is nothing in it, for the
 *     empty states.
 *
 * Timestamps are relative to `nowIso` so "20 days ago" means what the routes' clock means.
 */

const DAY = 86_400_000;

export const ME = { id: "user-aml-me", githubId: "6453", login: "alpha" };
export const BETA = { id: "user-aml-beta", githubId: "6454", login: "beta" };
export const GAMMA = { id: "user-aml-gamma", githubId: "6455", login: "gamma" };
export const DELTA = { id: "user-aml-delta", githubId: "6456", login: "delta" };

export const AML_POD = { id: "sp-aml", name: "Rocket Pod", inviteCode: "AML-ROCKET" };
export const EMPTY_POD = { id: "sp-aml-empty", name: "Quiet Pod", inviteCode: "AML-QUIET" };

export const ROCKET = { id: "8001", owner: "acme", name: "rocket" };
export const OTHER = { id: "8002", owner: "acme", name: "other" };
export const OWN = { id: "8003", owner: "beta", name: "tools" };

/** The week key (`2026-W51`) the ledger stores for an instant. */
function weekKey(iso) {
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
}

/**
 * @param {string} nowIso
 * @returns {string}
 */
export function featamlSeedSql(nowIso) {
  const nowMs = Date.parse(nowIso);
  const at = (daysAgo, hours = 0) => new Date(nowMs - daysAgo * DAY - hours * 3_600_000).toISOString();
  const lines = [];
  const say = (sql) => lines.push(sql);

  const monday = (() => {
    const date = new Date(nowMs);
    const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    const weekday = (new Date(midnight).getUTCDay() + 6) % 7;
    return midnight - weekday * DAY;
  })();
  const weekStart = new Date(monday).toISOString();
  const inWeek = (seconds) => new Date(monday + seconds * 1000).toISOString();
  const weekBack = (back) => weekKey(new Date(monday - back * 7 * DAY).toISOString());

  for (const member of [ME, BETA, GAMMA, DELTA]) {
    say(`INSERT INTO users (id, github_id, login, created_at) VALUES ('${member.id}', ${member.githubId}, '${member.login}', '${at(90)}');`);
  }
  for (const repo of [ROCKET, OTHER, OWN]) {
    say(`INSERT INTO repos (id, owner, name, primary_language, is_private) VALUES ('${repo.id}', '${repo.owner}', '${repo.name}', 'TypeScript', 0);`);
  }
  say(`INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${AML_POD.id}', '${AML_POD.name}', '${ME.id}', '${AML_POD.inviteCode}', '${at(80)}');`);
  say(`INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${EMPTY_POD.id}', '${EMPTY_POD.name}', '${ME.id}', '${EMPTY_POD.inviteCode}', '${at(20)}');`);
  for (const [member, joined, sharing] of [
    [ME, 80, 1],
    [BETA, 70, 1],
    [GAMMA, 60, 1],
    [DELTA, 50, 0],
  ]) {
    say(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${AML_POD.id}', '${member.id}', '${member.id === ME.id ? "owner" : "member"}', '${at(joined)}');`);
    say(`INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${member.id}', '${AML_POD.id}', ${sharing});`);
  }
  say(`INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${AML_POD.id}', '${ROCKET.id}', '${ME.id}', '${at(70)}');`);
  say(`INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${AML_POD.id}', '${OTHER.id}', '${ME.id}', '${at(70)}');`);
  say(`INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('${ROCKET.id}', 1, 'Document the --profile flag', '[]', 'https://github.com/acme/rocket/issues/1', '${at(4)}');`);
  // Quiet Pod: the viewer is in it and does not share with it, so the pod has nothing to show on
  // all three tabs (a pod's Activity and Metrics show the pull requests of members who share with
  // it, and the viewer's own pull requests belong to another pod).
  say(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${EMPTY_POD.id}', '${ME.id}', 'owner', '${at(20)}');`);
  say(`INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${ME.id}', '${EMPTY_POD.id}', 0);`);

  /**
   * One pull request. `first` = reached review with no rounds.
   * @param {{id: string, userId: string, repo: {id: string}, number: number, title: string, state?: string, openedAt: string, mergedAt?: string | null, closedAt?: string | null, moveState?: string | null, moveReason?: string | null, reachedReview?: number}} input
   */
  const pr = (input) => {
    const state = input.state ?? "open";
    say(
      `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, ci_state, move_state, move_reason, move_since) ` +
        `VALUES ('${input.id}', '${input.userId}', '${input.repo.id}', ${input.number}, '${input.title}', '${state}', 0, 1, ${input.reachedReview ?? 0}, '${input.openedAt}', ${input.closedAt ? `'${input.closedAt}'` : "NULL"}, ${input.mergedAt ? `'${input.mergedAt}'` : "NULL"}, 'main', 'https://github.com/acme/rocket/pull/${input.number}', '${at(0)}', 'clean', 'none', 'unknown', ${input.moveState ? `'${input.moveState}'` : "NULL"}, ${input.moveReason ? `'${input.moveReason}'` : "NULL"}, ${input.moveState ? `'${input.openedAt}'` : "NULL"});`,
    );
  };
  const rounds = (prId, count) => {
    for (let round = 1; round <= count; round += 1) {
      say(`INSERT INTO review_rounds (pr_id, round_no, requested_at) VALUES ('${prId}', ${round}, '${at(12)}');`);
    }
  };
  const reviewEvent = (id, prId, type, actor, bot, atIso, state) => {
    say(
      `INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state) ` +
        `VALUES ('${id}', '${prId}', '${type}', '${actor}', ${bot}, 'MEMBER', '${atIso}', ${state ? `'${state}'` : "NULL"});`,
    );
  };

  /* ---- the board: open pull requests ---- */
  pr({ id: "pr-open-stuck", userId: ME.id, repo: ROCKET, number: 101, title: "Fix the stuck parser", openedAt: at(20), moveState: "your_move", moveReason: "conflicts_with_base" });
  pr({ id: "pr-open-review", userId: ME.id, repo: OTHER, number: 102, title: "Retry uploads on 429", openedAt: at(2), moveState: "their_move", moveReason: "awaiting_verdict" });
  for (let index = 1; index <= 6; index += 1) {
    const words = ["one", "two", "three", "four", "five", "six"];
    pr({
      id: `pr-beta-open-${index}`,
      userId: BETA.id,
      repo: ROCKET,
      number: 110 + index,
      title: `Beta change ${words[index - 1]}`,
      openedAt: at(index),
      moveState: "their_move",
      moveReason: "awaiting_first_response",
    });
  }
  pr({ id: "pr-gamma-open", userId: GAMMA.id, repo: OTHER, number: 120, title: "Add a glossary page", openedAt: at(4), moveState: "their_move", moveReason: "awaiting_first_response" });
  pr({ id: "pr-delta-open", userId: DELTA.id, repo: ROCKET, number: 130, title: "Delta private work", openedAt: at(1), moveState: "your_move", moveReason: "failing_checks" });

  /* ---- merges and closes inside the 30-day window ---- */
  pr({ id: "pr-a-merged-1", userId: ME.id, repo: ROCKET, number: 140, title: "Speed up cold start", state: "merged", openedAt: at(5), mergedAt: at(3), reachedReview: 1 });
  pr({ id: "pr-a-merged-2", userId: ME.id, repo: OTHER, number: 141, title: "Tighten the retry loop", state: "merged", openedAt: at(10), mergedAt: at(7), reachedReview: 1 });
  rounds("pr-a-merged-2", 1);
  pr({ id: "pr-a-closed", userId: ME.id, repo: ROCKET, number: 142, title: "Drop the old config loader", state: "closed", openedAt: at(6), closedAt: at(4) });
  pr({ id: "pr-b-merged-1", userId: BETA.id, repo: ROCKET, number: 150, title: "Cache the auth token", state: "merged", openedAt: at(12), mergedAt: at(10), reachedReview: 1 });
  pr({ id: "pr-b-merged-2", userId: BETA.id, repo: OTHER, number: 151, title: "Show progress during sync", state: "merged", openedAt: at(20), mergedAt: at(18), reachedReview: 1 });
  rounds("pr-b-merged-2", 1);
  pr({ id: "pr-b-closed-1", userId: BETA.id, repo: ROCKET, number: 152, title: "Rename the session flag", state: "closed", openedAt: at(9), closedAt: at(8) });
  pr({ id: "pr-b-closed-2", userId: BETA.id, repo: ROCKET, number: 153, title: "Handle empty config files", state: "closed", openedAt: at(14), closedAt: at(13) });
  // An own-repo merge: shown, not scored (and not a first try).
  pr({ id: "pr-b-own", userId: BETA.id, repo: OWN, number: 170, title: "Move the docs site", state: "merged", openedAt: at(5), mergedAt: at(2), reachedReview: 1 });

  /* ---- outside the 30-day window, inside the 90 days ---- */
  pr({ id: "pr-g-merged-old", userId: GAMMA.id, repo: ROCKET, number: 160, title: "Split the big parser module", state: "merged", openedAt: at(45), mergedAt: at(40), reachedReview: 1 });

  /* ---- this week's merges, for the live strip ---- */
  pr({ id: "pr-a-week", userId: ME.id, repo: OTHER, number: 180, title: "Stream large diffs", state: "merged", openedAt: at(1), mergedAt: inWeek(2), reachedReview: 1 });
  pr({ id: "pr-b-week-1", userId: BETA.id, repo: ROCKET, number: 181, title: "Add a JSON export", state: "merged", openedAt: at(1), mergedAt: inWeek(4), reachedReview: 1 });
  rounds("pr-b-week-1", 1);
  pr({ id: "pr-b-week-2", userId: BETA.id, repo: ROCKET, number: 182, title: "Make the CLI exit code meaningful", state: "merged", openedAt: at(2), mergedAt: inWeek(6), reachedReview: 1 });
  rounds("pr-b-week-2", 1);

  /* ---- an event past the 90-day edge: never in the timeline ---- */
  pr({ id: "pr-ancient", userId: ME.id, repo: ROCKET, number: 190, title: "Ancient history", state: "closed", openedAt: at(95), closedAt: at(94) });

  /* ---- the fold: one person, one kind, one project, one day ---- */
  for (const [index, hours] of [4, 3, 2].entries()) {
    const words = ["Fold one", "Fold two", "Fold three"];
    pr({ id: `pr-fold-${index}`, userId: ME.id, repo: ROCKET, number: 200 + index, title: words[index], state: "closed", openedAt: at(0, hours) });
  }

  /* ---- thirty history events over thirty days, for paging ---- */
  for (let index = 0; index < 30; index += 1) {
    const words = String.fromCharCode(97 + (index % 26));
    pr({
      id: `pr-history-${index}`,
      userId: index % 2 === 0 ? ME.id : BETA.id,
      repo: ROCKET,
      number: 300 + index,
      title: `History change ${words}${index}`,
      state: "closed",
      openedAt: at(10 + index, 12),
    });
  }

  /* ---- reviews: a human review, changes requested, a bot and a self review ---- */
  reviewEvent("ev-aml-approve", "pr-open-review", "reviewed", "maintainer-ana", 0, at(1), "approved");
  reviewEvent("ev-aml-changes", "pr-open-stuck", "reviewed", "maintainer-ana", 0, at(15), "changes_requested");
  reviewEvent("ev-aml-bot", "pr-open-review", "reviewed", "dependabot[bot]", 1, at(1, 5), "approved");
  reviewEvent("ev-aml-self", "pr-open-stuck", "reviewed", "alpha", 0, at(14), "approved");

  /* ---- a claim, a rotation turn taken and a pod review finished ---- */
  say(`INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) VALUES ('cl-aml-1', '${AML_POD.id}', '${ROCKET.id}', 1, '${GAMMA.id}', 'claimed', NULL, '${at(3)}', '${at(3)}');`);
  say(`INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) VALUES ('turn-aml-1', '${AML_POD.id}', '${OTHER.id}', '${GAMMA.id}', 'completed', NULL, '${at(5)}', '${at(-2)}');`);
  say(`INSERT INTO rotation_turn_extra (turn_id, space_id, accepted_at) VALUES ('turn-aml-1', '${AML_POD.id}', '${at(4, 12)}');`);
  say(
    `INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at, done_at, outcome, review_url, closed_at) ` +
      `VALUES ('rq-aml-1', '${AML_POD.id}', 'pr-open-review', '${ME.id}', '', 'done', '${GAMMA.id}', '${at(3)}', '${at(0)}', '${at(2)}', '${at(1)}', 'Looks right to me', NULL, '${at(1)}');`,
  );

  /* ---- the frozen weeks behind the season ---- */
  const snapshot = (back, member, score) => {
    say(
      `INSERT INTO leaderboard_snapshots (space_id, week, member_id, score, computed_at, frozen) ` +
        `VALUES ('${AML_POD.id}', '${weekBack(back)}', '${member.id}', ${score}, '${inWeek(0)}', 1);`,
    );
  };
  // back 8..1: alpha 0,3,0,0,0,3,0,5; beta 0,3,0,0,0,3,0,0; gamma 0,0,0,0,0,0,3,3.
  const scores = [
    [0, 0, 0],
    [3, 3, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [3, 3, 0],
    [0, 0, 3],
    [5, 0, 3],
  ];
  scores.forEach(([alpha, beta, gamma], index) => {
    const back = 8 - index;
    snapshot(back, ME, alpha);
    snapshot(back, BETA, beta);
    snapshot(back, GAMMA, gamma);
  });

  return lines.join("\n");
}
