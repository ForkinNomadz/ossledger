/**
 * The lane-B fixture: one member, one repository, two pull requests and the three alerts the
 * browser run reads.
 *
 * It is a separate file from `m2u-seed.mjs` on purpose. The M2u/M4 fixture is lane A's too,
 * and a second builder editing the same 300-line seeder is how two lanes end up with a merge
 * conflict in the one file both of them need. Everything here is additive and keyed on its own
 * ids, so the reviewer can merge the two seeders without reading either.
 *
 * The values are chosen so the page has one of each interesting thing:
 *   - an unseen review alert, an unseen comment alert and an unseen stale alert (three
 *     different kinds, so the filter's counts are all different);
 *   - one pull request that needs the member and one waiting on a maintainer for three weeks,
 *     so the follow-up threshold in Settings has something to act on;
 *   - two lessons, one opted in and one not, for M6's page.
 */

/** The member the run signs in as. The OAuth stand-in answers /user with this identity. */
export const FIXTURE = { id: "user-laneb", githubId: "4242", login: "fixture-dev" };

export const FIXTURE_REPO = { id: "5001", owner: "acme", name: "rocket" };

/**
 * @param {string} nowIso
 * @returns {string} SQL for `wrangler d1 execute --file`
 */
export function laneBSeedSql(nowIso) {
  return `
INSERT INTO users (id, github_id, login, created_at) VALUES ('${FIXTURE.id}', '${FIXTURE.githubId}', '${FIXTURE.login}', '2026-11-01T00:00:00Z');

INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('${FIXTURE_REPO.id}', '${FIXTURE_REPO.owner}', '${FIXTURE_REPO.name}', 'Rust', '2026-12-01T00:00:00Z');
INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('5002', 'acme', 'docs', 'Markdown', '2026-12-01T00:00:00Z');

-- One pull request that needs the member (a conflict), one that has waited three weeks.
INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since)
VALUES ('pr-needs', '${FIXTURE.id}', '${FIXTURE_REPO.id}', 1, 'Tighten the parser error path', 'open', 0, 1, 1, '2026-11-20T09:00:00Z', 'main', 'https://github.com/acme/rocket/pull/1', '2026-12-10T00:00:00Z', 'dirty', 'changes_requested', 'your_move', 'conflicts_with_base', '2026-12-10T00:00:00Z');

INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since)
VALUES ('pr-waiting', '${FIXTURE.id}', '${FIXTURE_REPO.id}', 2, 'Document the retry budget', 'open', 0, 1, 1, '2026-11-19T09:00:00Z', 'main', 'https://github.com/acme/rocket/pull/2', '2026-12-10T00:00:00Z', 'clean', 'none', 'their_move', 'awaiting_first_response', '2026-11-19T09:00:00Z');

-- The timeline that produced the alerts: a review on the first, a maintainer comment on the second.
INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state)
VALUES ('rev-laneb-1', 'pr-needs', 'reviewed', 'maintainer-ana', 0, 'MEMBER', '2026-12-09T10:00:00Z', 'changes_requested');
INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state)
VALUES ('com-laneb-1', 'pr-waiting', 'commented', 'maintainer-ana', 0, 'COLLABORATOR', '2026-12-08T10:00:00Z', NULL);

-- A14 correction: the member pushed after the comment, so the wait is the maintainers' again
-- (a maintainer comment is the member's move only until the member answers it with a push, which
-- is the rule in src/whose-move.ts). Without this the row said their move while its own timeline
-- said the member's.
INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state)
VALUES ('sha-laneb-1', 'pr-waiting', 'committed', '', 0, NULL, '2026-12-08T12:00:00Z', NULL);

-- Three alerts of three kinds, all unseen. Delivery is not requested: the run turns it on.
INSERT INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at, delivery_status)
VALUES ('al-laneb-review', '${FIXTURE.id}', 'review_received', 'pr-needs', 'review_received:${FIXTURE.id}:pr-needs:rev-laneb-1', 'A review arrived on acme/rocket#1.', '2026-12-09T10:00:00Z', 'not_requested');
INSERT INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at, delivery_status)
VALUES ('al-laneb-comment', '${FIXTURE.id}', 'maintainer_commented', 'pr-waiting', 'maintainer_commented:${FIXTURE.id}:pr-waiting:com-laneb-1', 'A maintainer commented on acme/rocket#2.', '2026-12-08T10:00:00Z', 'not_requested');
INSERT INTO alerts (id, user_id, type, pr_id, dedup_key, message, created_at, delivery_status)
VALUES ('al-laneb-stale', '${FIXTURE.id}', 'stale', 'pr-waiting', 'stale:${FIXTURE.id}:pr-waiting:2026-W50', 'acme/rocket#2 has had no activity for 14 days. A polite follow-up may help.', '2026-12-07T02:00:00Z', 'not_requested');

-- The member's own settings: the default theme and the owner's 14-day threshold.
INSERT INTO member_settings (user_id, variant, mode, updated_at) VALUES ('${FIXTURE.id}', 'riso', 'light', '${nowIso}');

-- Two lessons for M6: one offered to the Standard, one private.
INSERT INTO lessons (id, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target, draft_body)
VALUES ('le-laneb-1', '${FIXTURE.id}', 'a public repository', 'Read the CONTRIBUTING file before writing the first commit; two days were spent on a branch that had to be rebased onto a rule the file states plainly.', '2026-12-05T00:00:00Z', 1, 'bundle', 'A lesson about reading a target repository''s rules before starting.');
INSERT INTO lessons (id, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target, draft_body)
VALUES ('le-laneb-2', '${FIXTURE.id}', 'a public repository', 'Ask which branch to target in the issue, not after opening the pull request.', '2026-12-06T00:00:00Z', 0, 'app', NULL);
`;
}
