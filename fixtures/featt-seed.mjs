/**
 * The round-T fixtures.
 *
 * Two members in one pod, one repository, one pull request that needs its author, and one open
 * issue: everything the guided tour points at exists on the first pass. `feattFirstTimeSeedSql`
 * is the opposite case the owner asked for: nothing seeded beyond a new member, so every step
 * that has no element must say what to do first instead.
 *
 * The pull request is stored as `your_move / conflicts_with_base` because the base branch
 * conflicts with it - the one "Needs you" reason that needs no review history, so the fixture
 * stays valid under `fixtures/seed-check.mjs`'s own `deriveMove` check.
 */

export const FEATT_FIXTURE = { id: "user-featt", githubId: "5353", login: "alpha" };
export const FEATT_BETA = { id: "user-beta-featt", githubId: "5354", login: "beta" };
export const FEATT_POD = { id: "sp-featt", name: "Rocket Pod", inviteCode: "ROCKET-T" };
export const FEATT_REPO = { id: "7001", owner: "acme", name: "rocket" };

/** The first-time member: a new account and nothing else. */
export const FEATT_NEWCOMER = { id: "user-featt-new", githubId: "5355", login: "newbie" };

/**
 * @param {string} nowIso
 * @returns {string} SQL for `wrangler d1 execute --file`
 */
export function feattSeedSql(nowIso) {
  return `
INSERT INTO users (id, github_id, login, created_at) VALUES ('${FEATT_FIXTURE.id}', '${FEATT_FIXTURE.githubId}', '${FEATT_FIXTURE.login}', '2026-11-01T00:00:00Z');
INSERT INTO users (id, github_id, login, created_at) VALUES ('${FEATT_BETA.id}', '${FEATT_BETA.githubId}', '${FEATT_BETA.login}', '2026-11-01T00:00:00Z');

INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('${FEATT_REPO.id}', '${FEATT_REPO.owner}', '${FEATT_REPO.name}', 'Rust', '2026-12-01T00:00:00Z');

INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${FEATT_POD.id}', '${FEATT_POD.name}', '${FEATT_FIXTURE.id}', '${FEATT_POD.inviteCode}', '2026-12-01T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FEATT_POD.id}', '${FEATT_FIXTURE.id}', 'owner', '2026-12-01T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FEATT_POD.id}', '${FEATT_BETA.id}', 'member', '2026-12-02T00:00:00Z');
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FEATT_FIXTURE.id}', '${FEATT_POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FEATT_BETA.id}', '${FEATT_POD.id}', 1);

INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${FEATT_POD.id}', '${FEATT_REPO.id}', '${FEATT_FIXTURE.id}', '2026-12-01T00:00:00Z');

-- Alpha's open pull request conflicts with the base branch: the one "Needs you" reason that is
-- decided from a single stored fact, so overview has a real row for the tour to point at.
INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since)
VALUES ('pr-alpha-featt', '${FEATT_FIXTURE.id}', '${FEATT_REPO.id}', 21, 'Tighten the parser error path', 'open', 0, 1, 1, '2026-12-05T09:00:00Z', 'main', 'https://github.com/acme/rocket/pull/21', '2026-12-10T00:00:00Z', 'dirty', 'none', 'your_move', 'conflicts_with_base', '2026-12-05T09:00:00Z');

INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when)
VALUES ('${FEATT_REPO.id}', 8, 'Write the retry budget down', '["good first issue"]', 'https://github.com/acme/rocket/issues/8', '2026-12-09T00:00:00Z', 4, 'One test covers the retry path.');
`;
}

/**
 * A member who has just signed in for the first time: one row, and nothing else.
 * @param {string} _nowIso
 * @returns {string}
 */
export function feattFirstTimeSeedSql(_nowIso) {
  return `
INSERT INTO users (id, github_id, login, created_at) VALUES ('${FEATT_NEWCOMER.id}', '${FEATT_NEWCOMER.githubId}', '${FEATT_NEWCOMER.login}', '2026-12-13T00:00:00Z');
`;
}
