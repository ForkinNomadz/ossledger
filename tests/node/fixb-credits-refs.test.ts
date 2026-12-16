import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { decideCredits, referencedIssue } from "../../src/credits.ts";

/**
 * Found in this lane's own adversarial review pass, not by the auditor.
 *
 * The credit ledger's fallback took the task from the first `#` in the stored description and cast
 * whatever followed it to an integer. While the excerpt held only the first line that was merely
 * fragile; AUD-14 made the excerpt up to 2000 characters, so a markdown heading ("## What this
 * does") would now be the first `#` on very many real pull requests, casting to issue 0 and
 * pricing a real task at nothing. The reference is read as `#` followed by digits now, which is
 * also how `#12` and `#120` are told apart.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const NOW = "2026-12-12T00:00:00Z";

function pod(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A]) seedMember(handle, member);
  seedPod(handle, [OWNER, A]);
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  // Issue 12 is the task; issue 1 exists too, so a misread reference is visible as a wrong price.
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'Small', '[]', 'u1', '2026-12-01T00:00:00Z', 1)")
    .run();
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 12, 'The real task', '[]', 'u12', '2026-12-01T00:00:00Z', 5)")
    .run();
  return handle;
}

let seq = 0;

function mergedWith(handle: SqliteDb, body: string | null): string {
  seq += 1;
  const id = `pr-${seq}`;
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url, body_excerpt) " +
        "VALUES (?, ?, 'r-acme', ?, ?, 'merged', 1, '2026-12-01T00:00:00Z', '2026-12-08T10:00:00Z', ?, ?)",
    )
    .run(id, A.id, 100 + seq, `Change ${seq}`, `https://github.com/acme/rocket/pull/${100 + seq}`, body);
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES (?, ?, 'merged', 'maintainer-ana', '2026-12-08T10:00:00Z')")
    .run(`ev-${id}`, id);
  return id;
}

const pointsFor = async (handle: SqliteDb, prId: string): Promise<number | undefined> =>
  (await decideCredits(handle.db, { spaceId: "sp-1", now: NOW })).find((decision) => decision.pr_id === prId)?.points;

test("the description's first '#' being a markdown heading does not price the task at nothing", async () => {
  const handle = pod();
  const prId = mergedWith(handle, "## What this does\n\nAdds the retry budget.\n\nFixes #12.\n");
  assert.equal(await pointsFor(handle, prId), 5, "the heading's '#' was read as the reference");
  handle.close();
});

test("#120 is issue 120, not issue 1", async () => {
  const handle = pod();
  const prId = mergedWith(handle, "Closes #120 and nothing else");
  // Neither 1 nor 12 is referred to, so the task is unknown and the pull request is worth 0 -
  // the point is that it did NOT take issue 1's point.
  assert.equal(await pointsFor(handle, prId), 0);
  assert.equal(referencedIssue("Closes #120"), 120);
  handle.close();
});

test("a claim's issue wins over the description", async () => {
  const handle = pod();
  const prId = mergedWith(handle, "Fixes #1 in passing, but the claim says otherwise");
  handle.raw
    .prepare(
      "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) " +
        "VALUES ('c-1', 'sp-1', 'r-acme', 12, ?, 'pr_opened', ?, '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')",
    )
    .run(A.id, prId);
  assert.equal(await pointsFor(handle, prId), 5, "the description's reference beat the claim's issue");
  handle.close();
});

test("referencedIssue reads only a # followed by digits", () => {
  assert.equal(referencedIssue(null), null);
  assert.equal(referencedIssue(""), null);
  assert.equal(referencedIssue("no reference here"), null);
  assert.equal(referencedIssue("## Heading\n\n- bullet\n"), null);
  assert.equal(referencedIssue("colour #ff00aa"), null, "a hex colour is not an issue number");
  assert.equal(referencedIssue("Fixes #7."), 7);
  assert.equal(referencedIssue("(#8)"), 8);
  assert.equal(referencedIssue("Fixes #0"), null, "issue 0 does not exist");
  assert.equal(referencedIssue("a #1 b #2"), 1, "the first reference is the one named");
});
