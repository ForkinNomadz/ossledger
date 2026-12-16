/**
 * The feature-lane-R fixture: two pods, three repositories and a pod's worth of review requests in
 * every state the screen draws.
 *
 * The member the run signs in as is `alpha`. They own **Rocket Pod** and are a plain member of
 * **Night Shift**, so the Reviews tab has a pod to switch to (item 1), and the side menu has two
 * pods to list (R2). The three repositories are `acme/rocket`, `lumen/docs` and `nimbus/cli`, which
 * is also the order the pod lists them in: the order the project colours are handed out.
 *
 * Every state the list has a section for is here: nobody has taken some requests, alpha is holding
 * two, alpha's own are waiting and being reviewed, and one of each finished kind (reviewed, lapsed,
 * taken back). One finished review is alpha's own work for somebody else, which is what the "You"
 * figures and the finished list count.
 */

export const FIXTURE = { id: "user-featr", githubId: "5252", login: "alpha" };

export const POD = { id: "sp-featr", name: "Rocket Pod", inviteCode: "ROCKET-R" };
export const OTHER_POD = { id: "sp-featr-2", name: "Night Shift", inviteCode: "SHIFT-R" };
/** A pod with nothing in it, for the tab's empty state: a member's first look, before anybody asks. */
export const EMPTY_POD = { id: "sp-featr-3", name: "Quiet Pod", inviteCode: "QUIET-R" };

export const ROCKET = { id: "6001", owner: "acme", name: "rocket" };
export const DOCS = { id: "6002", owner: "lumen", name: "docs" };
export const CLI = { id: "6003", owner: "nimbus", name: "cli" };

const BETA = { id: "user-beta-featr", githubId: "5253", login: "beta" };
const PRIYA = { id: "user-priya-featr", githubId: "5254", login: "priya" };
const SAM = { id: "user-sam-featr", githubId: "5255", login: "sam" };

const DAY = 86_400_000;

/**
 * @param {string} nowIso
 * @returns {string} SQL for `wrangler d1 execute --file`
 */
export function featrSeedSql(nowIso) {
  const at = (offsetDays) => new Date(Date.parse(nowIso) - offsetDays * DAY).toISOString();
  const lapse = (requestedDaysAgo) => new Date(Date.parse(at(requestedDaysAgo)) + 7 * DAY).toISOString();

  /** A pull request row: open unless told otherwise, and stored as the sync would store it. */
  const pr = (
    id,
    who,
    repo,
    number,
    title,
    options = {},
  ) => {
    const state = options.state ?? "open";
    const finished = state === "open" ? "NULL" : `'${at(1)}'`;
    const merged = state === "merged" ? `'${at(1)}'` : "NULL";
    const confirmed = options.confirmed ?? 1;
    const move =
      state === "open"
        ? "'their_move', 'awaiting_first_response', '" + at(6) + "'"
        : "NULL, NULL, NULL";
    return `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, mergeable_state, review_decision, move_state, move_reason, move_since)
VALUES ('${id}', '${who}', '${repo.id}', ${number}, '${title}', '${state}', 0, ${confirmed}, 1, '${at(6)}', ${finished}, ${merged}, 'main', 'https://github.com/${repo.owner}/${repo.name}/pull/${number}', '${at(0)}', 'clean', 'none', ${move});`;
  };

  /** A review request row. */
  const request = (
    id,
    spaceId,
    prId,
    requester,
    state,
    options = {},
  ) => {
    const asked = options.askedDaysAgo ?? 2;
    const taken = options.takenDaysAgo === undefined ? "NULL" : `'${at(options.takenDaysAgo)}'`;
    const done = options.doneDaysAgo === undefined ? "NULL" : `'${at(options.doneDaysAgo)}'`;
    const closed = state === "open" || state === "taken" ? "NULL" : `'${options.doneDaysAgo !== undefined ? at(options.doneDaysAgo) : at(asked)}'`;
    return `INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at, done_at, outcome, review_url, closed_at)
VALUES ('${id}', '${spaceId}', '${prId}', '${requester}', '${options.note ?? ""}', '${state}', ${options.reviewer === undefined ? "NULL" : `'${options.reviewer}'`}, '${at(asked)}', '${lapse(asked)}', ${taken}, ${done}, ${options.outcome === undefined ? "NULL" : `'${options.outcome}'`}, NULL, ${closed});`;
  };

  return `
INSERT INTO users (id, github_id, login, created_at) VALUES ('${FIXTURE.id}', '${FIXTURE.githubId}', '${FIXTURE.login}', '2026-11-01T00:00:00Z');
INSERT INTO users (id, github_id, login, created_at) VALUES ('${BETA.id}', '${BETA.githubId}', '${BETA.login}', '2026-11-01T00:00:00Z');
INSERT INTO users (id, github_id, login, created_at) VALUES ('${PRIYA.id}', '${PRIYA.githubId}', '${PRIYA.login}', '2026-11-01T00:00:00Z');
INSERT INTO users (id, github_id, login, created_at) VALUES ('${SAM.id}', '${SAM.githubId}', '${SAM.login}', '2026-11-01T00:00:00Z');

INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('${ROCKET.id}', '${ROCKET.owner}', '${ROCKET.name}', 'Rust', '2026-12-01T00:00:00Z');
INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('${DOCS.id}', '${DOCS.owner}', '${DOCS.name}', 'Shell', '2026-12-01T00:00:00Z');
INSERT INTO repos (id, owner, name, primary_language, updated_at) VALUES ('${CLI.id}', '${CLI.owner}', '${CLI.name}', 'Go', '2026-12-01T00:00:00Z');

INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${POD.id}', '${POD.name}', '${FIXTURE.id}', '${POD.inviteCode}', '2026-12-01T00:00:00Z');
INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${OTHER_POD.id}', '${OTHER_POD.name}', '${BETA.id}', '${OTHER_POD.inviteCode}', '2026-12-01T00:00:00Z');
INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${EMPTY_POD.id}', '${EMPTY_POD.name}', '${FIXTURE.id}', '${EMPTY_POD.inviteCode}', '2026-12-01T00:00:00Z');

INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${POD.id}', '${FIXTURE.id}', 'owner', '2026-12-01T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${POD.id}', '${BETA.id}', 'member', '2026-12-02T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${POD.id}', '${PRIYA.id}', 'member', '2026-12-02T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${POD.id}', '${SAM.id}', 'member', '2026-12-02T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${OTHER_POD.id}', '${FIXTURE.id}', 'member', '2026-12-02T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${OTHER_POD.id}', '${BETA.id}', 'owner', '2026-12-01T00:00:00Z');
INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${EMPTY_POD.id}', '${FIXTURE.id}', 'owner', '2026-12-01T00:00:00Z');

INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FIXTURE.id}', '${POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${BETA.id}', '${POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${PRIYA.id}', '${POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${SAM.id}', '${POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FIXTURE.id}', '${OTHER_POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${BETA.id}', '${OTHER_POD.id}', 1);
INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${FIXTURE.id}', '${EMPTY_POD.id}', 1);

INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${POD.id}', '${ROCKET.id}', '${FIXTURE.id}', '2026-12-01T00:00:00Z');
INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${POD.id}', '${DOCS.id}', '${FIXTURE.id}', '2026-12-01T00:00:00Z');
INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${POD.id}', '${CLI.id}', '${FIXTURE.id}', '2026-12-01T00:00:00Z');
INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${OTHER_POD.id}', '${CLI.id}', '${BETA.id}', '2026-12-01T00:00:00Z');

-- alpha's own open pull requests: 11 can be asked about, 12 already has a live request, 13 is
-- closed, 14 is not confirmed by the sync, and 15 and 16 carry finished requests.
${pr("pr-alpha-11", FIXTURE.id, ROCKET, 11, "Tighten the parser error path")}
${pr("pr-alpha-12", FIXTURE.id, CLI, 12, "Retry uploads when GitHub says slow down")}
${pr("pr-alpha-13", FIXTURE.id, CLI, 13, "Drop the old config loader", { state: "closed" })}
${pr("pr-alpha-14", FIXTURE.id, DOCS, 14, "Explain the config file, top to bottom", { confirmed: 0 })}
${pr("pr-alpha-15", FIXTURE.id, ROCKET, 15, "Rename the session flag")}
${pr("pr-alpha-16", FIXTURE.id, DOCS, 16, "Add a glossary page")}

-- other members' open pull requests
${pr("pr-beta-21", BETA.id, CLI, 21, "Cache GitHub search pages for an hour")}
${pr("pr-beta-22", BETA.id, ROCKET, 22, "Tidy the release notes")}
${pr("pr-sam-31", SAM.id, DOCS, 31, "Rewrite the quick start")}
${pr("pr-priya-41", PRIYA.id, ROCKET, 41, "Fix the flaky clock test")}
${pr("pr-priya-42", PRIYA.id, CLI, 42, "Sort results by stars")}

-- the requests in Rocket Pod
${request("rq-beta-21", POD.id, "pr-beta-21", BETA.id, "open", { askedDaysAgo: 1, note: "Is an hour too long to cache for?" })}
${request("rq-sam-31", POD.id, "pr-sam-31", SAM.id, "open", { askedDaysAgo: 4, note: "Is the order right for a first read?" })}
${request("rq-priya-41", POD.id, "pr-priya-41", PRIYA.id, "taken", { reviewer: FIXTURE.id, askedDaysAgo: 3, takenDaysAgo: 2, note: "Mostly the retry maths." })}
${request("rq-alpha-11", POD.id, "pr-alpha-11", FIXTURE.id, "open", { askedDaysAgo: 2, note: "Would the error messages make sense to somebody new?" })}
${request("rq-alpha-12", POD.id, "pr-alpha-12", FIXTURE.id, "taken", { reviewer: BETA.id, askedDaysAgo: 2, takenDaysAgo: 1 })}
${request("rq-alpha-15", POD.id, "pr-alpha-15", FIXTURE.id, "lapsed", { askedDaysAgo: 12 })}
${request("rq-alpha-16", POD.id, "pr-alpha-16", FIXTURE.id, "done", { reviewer: BETA.id, askedDaysAgo: 6, takenDaysAgo: 5, doneDaysAgo: 3, outcome: "Good to go once the glossary links are fixed." })}
${request("rq-priya-42", POD.id, "pr-priya-42", PRIYA.id, "done", { reviewer: FIXTURE.id, askedDaysAgo: 8, takenDaysAgo: 7, doneDaysAgo: 4, outcome: "Ready to merge; one naming nit." })}

-- and one in the other pod, so switching pods changes what the tab shows; the third pod has nothing
${request("rq-beta-22", OTHER_POD.id, "pr-beta-22", BETA.id, "open", { askedDaysAgo: 2, note: "Are the release notes in the right order?" })}
`;
}
