/**
 * The feature-lane-2 fixture: two members in one pod, one repository, and the review request the
 * browser run signs in to act on.
 *
 * The member the run signs in as is `alpha`. `beta` shares the pod too, and her open request is
 * the one alpha sees under "Asked of you". Alpha also has an open pull request of their own, so
 * the drawer's "Ask my pod to review" has something real to ask about.
 */

export const FIXTURE = { id: "user-feat2", githubId: "5252", login: "alpha" };

export const FIXTURE_POD = { id: "sp-feat2", name: "Rocket Pod", inviteCode: "ROCKET-2" };
export const FIXTURE_REPO = { id: "6001", owner: "acme", name: "rocket" };

/**
 * @param {string} nowIso
 * @returns {string} SQL for `wrangler d1 execute --file`
 */
export function feat2SeedSql(nowIso) {
  const lapse = new Date(Date.parse(nowIso) + 7 * 86_400_000).toISOString();
  return `
INSERT INTO users (id, github_id, login, created_at) VALUES ('${FIXTURE.id}', '${FIXTURE.githubId}', '${FIXTURE.login}', '2026-11-01T00:00:00Z');
INSERT INTO users (id, github_id, login, created_at) VALUES ('user-beta-feat2', '5253', 'beta', '2026-11-01T00:00:00Z');

INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('${FIXTURE_REPO.id}', '${FIXTURE_REPO.owner}', '${FIXTURE_REPO.name}', 'Rust', '2026-12-01T00:00:00Z');

INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_POD.name}', '${FIXTURE.id}', '${FIXTURE_POD.inviteCode}', '2026-12-01T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE.id}', 'owner', '2026-12-01T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FIXTURE_POD.id}', 'user-beta-feat2', 'member', '2026-12-02T00:00:00Z');
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FIXTURE.id}', '${FIXTURE_POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('user-beta-feat2', '${FIXTURE_POD.id}', 1);

INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_REPO.id}', '${FIXTURE.id}', '2026-12-01T00:00:00Z');

INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since)
VALUES ('pr-alpha-feat2', '${FIXTURE.id}', '${FIXTURE_REPO.id}', 11, 'Tighten the parser error path', 'open', 0, 1, 1, '2026-12-05T09:00:00Z', 'main', 'https://github.com/acme/rocket/pull/11', '2026-12-10T00:00:00Z', 'clean', 'none', 'their_move', 'awaiting_first_response', '2026-12-05T09:00:00Z');
INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since)
VALUES ('pr-beta-feat2', 'user-beta-feat2', '${FIXTURE_REPO.id}', 12, 'Cache the resolved lock file', 'open', 0, 1, 1, '2026-12-04T09:00:00Z', 'main', 'https://github.com/acme/rocket/pull/12', '2026-12-10T00:00:00Z', 'clean', 'none', 'their_move', 'awaiting_first_response', '2026-12-04T09:00:00Z');

INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when)
VALUES ('${FIXTURE_REPO.id}', 7, 'Write the retry budget down', '["good first issue"]', 'https://github.com/acme/rocket/issues/7', '2026-12-09T00:00:00Z', 4, 'One test covers the retry path.');

-- Beta asked the pod to review her open pull request. Alpha sees it under "Asked of you".
INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at, done_at, outcome, review_url, closed_at)
VALUES ('rq-beta-feat2', '${FIXTURE_POD.id}', 'pr-beta-feat2', 'user-beta-feat2', 'Mostly the error path, the rest is small.', 'open', NULL, '${nowIso}', '${lapse}', NULL, NULL, NULL, NULL, NULL);
`;
}
