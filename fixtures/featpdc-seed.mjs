/**
 * The FEAT-PDC browser fixture (D26): one pod, an owner, a sharing member, a member who does
 * not share, and an outsider. Rows are what the routes would have written.
 *
 * `alpha` (the viewer) owns Rocket Pod; `beta` owns one open pull request in it and is the only
 * member in the rotation, so the nightly offers `acme/rocket` to `beta` - the exact turn the
 * end-to-end run waits to see arrive at the stand-in Discord.
 */

const DAY = 86_400_000;

export const ME = { id: "user-pdc-me", githubId: "5301", login: "alpha" };
export const BOB = { id: "user-pdc-bob", githubId: "5302", login: "beta" };
export const QUIET = { id: "user-pdc-quiet", githubId: "5303", login: "gamma" };
export const DAVE = { id: "user-pdc-dave", githubId: "5304", login: "delta" };

export const POD = { id: "sp-pdc", name: "Rocket Pod", inviteCode: "ROCKET-PDC" };
export const REPO = { id: "pdc-repo-1", owner: "acme", name: "rocket" };

/**
 * @param {string} nowIso
 * @returns {string}
 */
export function featpdcSeedSql(nowIso) {
  const at = (daysAgo) => new Date(Date.parse(nowIso) - daysAgo * DAY).toISOString();
  const lines = [];
  const say = (sql) => lines.push(sql);

  for (const member of [ME, BOB, QUIET, DAVE]) {
    say(`INSERT INTO users (id, github_id, login, created_at) VALUES ('${member.id}', ${member.githubId}, '${member.login}', '${at(90)}');`);
  }
  say(`INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('${POD.id}', '${POD.name}', '${ME.id}', '${POD.inviteCode}', '${at(80)}');`);
  for (const [member, sharing, joined] of [
    [ME, 1, 80],
    [BOB, 1, 70],
    [QUIET, 0, 60],
  ]) {
    say(
      `INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('${POD.id}', '${member.id}', '${member.id === ME.id ? "owner" : "member"}', '${at(joined)}');`,
    );
    say(`INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES ('${member.id}', '${POD.id}', ${sharing});`);
  }
  say(`INSERT INTO repos (id, owner, name, primary_language, is_private) VALUES ('${REPO.id}', '${REPO.owner}', '${REPO.name}', 'Rust', 0);`);
  say(`INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('${POD.id}', '${REPO.id}', '${ME.id}', '${at(70)}');`);
  say(
    `INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('${REPO.id}', 5, 'An issue', '[]', 'https://github.com/acme/rocket/issues/5', '${at(2)}');`,
  );
  say(
    `INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, pr_url) ` +
      `VALUES ('pdc-pr-1', '${BOB.id}', '${REPO.id}', 12, 'Fix the clock', 'open', 0, 1, '${at(3)}', 'https://github.com/acme/rocket/pull/12');`,
  );
  // Only beta is in the rotation, so the night's offer is deterministic.
  say(
    `INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES ('${POD.id}', '${BOB.id}', 1, 0, '${at(10)}');`,
  );
  return `${lines.join("\n")}\n`;
}
