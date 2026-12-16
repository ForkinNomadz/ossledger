/**
 * The FEAT-MCP2 fixture: two members in one pod, one tracked repository with two open issues,
 * one open pull request each, an offered rotation turn for alpha, and personal tokens seeded
 * with known values (the browser and SDK runs need a bearer token without a sign-in for each
 * member).
 *
 * This is the agent journey's starting point: alpha finds the pod, accepts the offered turn,
 * extends it once a pull request is linked, asks the pod to review alpha's open pull request;
 * beta takes the request and finishes it, and beta's credits show +3.
 */

import { createHash } from "node:crypto";

export const ALPHA = { id: "user-alpha-mcp", githubId: "6101", login: "alpha" };
export const BETA = { id: "user-beta-mcp", githubId: "6102", login: "beta" };

export const FIXTURE_POD = { id: "sp-mcp", name: "Rocket Pod", inviteCode: "ROCKET-MCP" };
export const FIXTURE_REPO = { id: "6101", owner: "acme", name: "rocket" };

/** Fixed token values for the fixture, 32 hex characters after `ol_` (the product's shape). */
export const TOKENS = {
  alphaRead: `ol_${"a1".repeat(16)}`,
  alphaWrite: `ol_${"a2".repeat(16)}`,
  betaRead: `ol_${"b1".repeat(16)}`,
  betaWrite: `ol_${"b2".repeat(16)}`,
};

/** @param {string} value */
export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * @param {string} nowIso
 * @returns {string} SQL for `wrangler d1 execute --file`
 */
export function featmcp2SeedSql(nowIso) {
  const deadline = new Date(Date.parse(nowIso) + 7 * 86_400_000).toISOString();
  return `
INSERT INTO users (id, github_id, login, created_at) VALUES ('${ALPHA.id}', '${ALPHA.githubId}', '${ALPHA.login}', '2026-11-01T00:00:00Z');
INSERT INTO users (id, github_id, login, created_at) VALUES ('${BETA.id}', '${BETA.githubId}', '${BETA.login}', '2026-11-01T00:00:00Z');

INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at) VALUES ('tok-alpha-read', '${ALPHA.id}', '${sha256(TOKENS.alphaRead)}', 'agent read', 'read', '${nowIso}');
INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at) VALUES ('tok-alpha-write', '${ALPHA.id}', '${sha256(TOKENS.alphaWrite)}', 'agent write', 'write', '${nowIso}');
INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at) VALUES ('tok-beta-read', '${BETA.id}', '${sha256(TOKENS.betaRead)}', 'panel read', 'read', '${nowIso}');
INSERT INTO api_tokens (id, user_id, token_hash, name, permission, created_at) VALUES ('tok-beta-write', '${BETA.id}', '${sha256(TOKENS.betaWrite)}', 'reviewer write', 'write', '${nowIso}');

INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('${FIXTURE_REPO.id}', '${FIXTURE_REPO.owner}', '${FIXTURE_REPO.name}', 'Rust', '2026-12-01T00:00:00Z');

INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_POD.name}', '${ALPHA.id}', '${FIXTURE_POD.inviteCode}', '2026-12-01T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FIXTURE_POD.id}', '${ALPHA.id}', 'owner', '2026-12-01T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${FIXTURE_POD.id}', '${BETA.id}', 'member', '2026-12-02T00:00:00Z');
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${ALPHA.id}', '${FIXTURE_POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${BETA.id}', '${FIXTURE_POD.id}', 1);

INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${FIXTURE_POD.id}', '${FIXTURE_REPO.id}', '${ALPHA.id}', '2026-12-01T00:00:00Z');

INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('${FIXTURE_REPO.id}', 1, 'Write the retry budget down', '[]', 'https://github.com/acme/rocket/issues/1', '2026-12-09T00:00:00Z');
INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('${FIXTURE_REPO.id}', 2, 'Cache the lock file', '[]', 'https://github.com/acme/rocket/issues/2', '2026-12-09T00:00:00Z');

INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since)
VALUES ('pr-alpha-mcp', '${ALPHA.id}', '${FIXTURE_REPO.id}', 21, 'Tighten the parser error path', 'open', 0, 1, 0, '2026-12-05T09:00:00Z', 'main', 'https://github.com/acme/rocket/pull/21', '2026-12-10T00:00:00Z', 'clean', 'none', 'their_move', 'awaiting_first_response', '2026-12-05T09:00:00Z');
INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since)
VALUES ('pr-beta-mcp', '${BETA.id}', '${FIXTURE_REPO.id}', 22, 'Cache the resolved lock file', 'open', 0, 1, 0, '2026-12-04T09:00:00Z', 'main', 'https://github.com/acme/rocket/pull/22', '2026-12-10T00:00:00Z', 'clean', 'none', 'their_move', 'awaiting_first_response', '2026-12-04T09:00:00Z');

INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES ('${FIXTURE_POD.id}', '${ALPHA.id}', 1, 0, '2026-12-10T00:00:00Z');
INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES ('${FIXTURE_POD.id}', '${BETA.id}', 1, 0, '2026-12-10T00:00:00Z');
INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at)
VALUES ('turn-alpha-offered', '${FIXTURE_POD.id}', '${FIXTURE_REPO.id}', '${ALPHA.id}', 'offered', NULL, '${nowIso}', '${deadline}');
`;
}
