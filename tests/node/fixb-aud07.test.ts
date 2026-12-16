import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { decideCredits, writeCredits, CREDIT_REASON } from "../../src/credits.ts";

/**
 * AUD-07 / D24: "a pull request the member merged themselves never earns, in any repo".
 *
 * It was enforced only through the member's own-repo flag, which the sync derives from
 * `repo.owner == author` — so an author-merge into SOMEBODY ELSE'S repository earned in full. The
 * owner's decision for this round: keep D24 as written, enforce it from the merge event's actor,
 * and a merge with no recorded actor earns nothing and is recorded as `merger_unknown`.
 *
 * Probe mode from the audit: `business actors` (two merges, actor 'alpha' vs 'maintainer', same
 * pull request shape).
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const NOW = "2026-12-12T00:00:00Z";

function pod(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A]) seedMember(handle, member);
  seedPod(handle, [OWNER, A]);
  // acme/rocket is somebody else's repository; alpha/own-project is alpha's own.
  seedRocketRepo(handle);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-own', 'alpha', 'own-project', 0)").run();
  for (const repo of ["r-acme", "r-own"]) {
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', ?, ?, '2026-12-01T00:00:00Z')")
      .run(repo, OWNER.id);
  }
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5)")
    .run();
  return handle;
}

/**
 * A merged pull request, with the merge event GitHub's timeline would carry.
 * `mergedBy: null` records a merge event with NO actor, which is the case D24's owner decision
 * covers separately.
 */
function merged(handle: SqliteDb, input: { id: string; repoId: string; number: number; mergedBy: string | null; title?: string }): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url, body_excerpt) " +
        "VALUES (?, ?, ?, ?, ?, 'merged', 1, '2026-12-01T00:00:00Z', '2026-12-08T10:00:00Z', ?, 'Closes #1')",
    )
    .run(input.id, A.id, input.repoId, input.number, input.title ?? `Change ${input.number}`, `https://github.com/x/y/pull/${input.number}`);
  if (input.mergedBy !== null) {
    handle.raw
      .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES (?, ?, 'merged', ?, '2026-12-08T10:00:00Z')")
      .run(`ev-${input.id}`, input.id, input.mergedBy);
  } else {
    // The event exists but carries no actor: a deleted account, or a timeline that did not say.
    handle.raw
      .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES (?, ?, 'merged', '', '2026-12-08T10:00:00Z')")
      .run(`ev-${input.id}`, input.id);
  }
}

const byId = (decisions: { pr_id: string; reason: string; earned: number }[]) =>
  new Map(decisions.map((decision) => [decision.pr_id, decision]));

test("AUD-07: a member's author-merge into somebody else's repository earns nothing", async () => {
  const handle = pod();
  merged(handle, { id: "pr-self", repoId: "r-acme", number: 31, mergedBy: "alpha" });

  const decisions = byId(await decideCredits(handle.db, { spaceId: "sp-1", now: NOW }));
  assert.equal(decisions.get("pr-self")?.reason, "self_merged", "an author-merge in an external repo earned");
  assert.equal(decisions.get("pr-self")?.earned, 0);
  handle.close();
});

test("AUD-07: a maintainer's merge of the same shape earns in full", async () => {
  const handle = pod();
  merged(handle, { id: "pr-theirs", repoId: "r-acme", number: 32, mergedBy: "maintainer-ana" });

  const decisions = byId(await decideCredits(handle.db, { spaceId: "sp-1", now: NOW }));
  assert.equal(decisions.get("pr-theirs")?.reason, "earned");
  assert.equal(decisions.get("pr-theirs")?.earned, 5);
  handle.close();
});

test("AUD-07: both cases in one pod, side by side - the actor decides, nothing else", async () => {
  const handle = pod();
  merged(handle, { id: "pr-a", repoId: "r-acme", number: 41, mergedBy: "alpha", title: "One change" });
  merged(handle, { id: "pr-b", repoId: "r-acme", number: 42, mergedBy: "maintainer-ana", title: "Another change" });

  const decisions = byId(await decideCredits(handle.db, { spaceId: "sp-1", now: NOW }));
  assert.equal(decisions.get("pr-a")?.earned, 0);
  assert.equal(decisions.get("pr-a")?.reason, "self_merged");
  assert.equal(decisions.get("pr-b")?.earned, 5);
  assert.equal(decisions.get("pr-b")?.reason, "earned");
  handle.close();
});

test("AUD-07: a merge with no recorded actor earns nothing, and says merger_unknown", async () => {
  const handle = pod();
  merged(handle, { id: "pr-unknown", repoId: "r-acme", number: 51, mergedBy: null });
  // And the no-event case: a row the detail phase never read has no merge event at all.
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url) " +
        "VALUES ('pr-noevent', ?, 'r-acme', 52, 'Never detailed', 'merged', 1, '2026-12-01T00:00:00Z', '2026-12-08T10:00:00Z', 'https://github.com/x/y/pull/52')",
    )
    .run(A.id);

  const decisions = byId(await decideCredits(handle.db, { spaceId: "sp-1", now: NOW }));
  assert.equal(decisions.get("pr-unknown")?.reason, "merger_unknown");
  assert.equal(decisions.get("pr-unknown")?.earned, 0);
  assert.equal(decisions.get("pr-noevent")?.reason, "merger_unknown");
  assert.equal(decisions.get("pr-noevent")?.earned, 0);

  // It is an entry with a reason a member can read, not a row that quietly did not happen.
  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  const rows = handle.raw
    .prepare("SELECT reason, earned FROM credit_entries WHERE space_id = 'sp-1' ORDER BY pr_id")
    .all() as { reason: string; earned: number }[];
  assert.deepEqual(rows.map((row) => row.reason), ["merger_unknown", "merger_unknown"]);
  assert.match(CREDIT_REASON.merger_unknown, /does not say who merged it/);
  handle.close();
});

test("AUD-07: the member's own repository is still judged by ownership, not by who merged it", async () => {
  const handle = pod();
  // A maintainer merged it, but it is the member's own repository: still own_repo, still nothing.
  merged(handle, { id: "pr-own", repoId: "r-own", number: 61, mergedBy: "maintainer-ana" });

  const decisions = byId(await decideCredits(handle.db, { spaceId: "sp-1", now: NOW }));
  assert.equal(decisions.get("pr-own")?.reason, "own_repo");
  assert.equal(decisions.get("pr-own")?.earned, 0);
  handle.close();
});

test("AUD-07: the latest merge event decides, so a reopened and re-merged pull request is judged on the merge that stands", async () => {
  const handle = pod();
  merged(handle, { id: "pr-re", repoId: "r-acme", number: 71, mergedBy: "maintainer-ana" });
  // Reopened and merged again, this time by the author.
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES ('ev-reopened', 'pr-re', 'reopened', 'alpha', '2026-12-09T10:00:00Z')")
    .run();
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES ('ev-remerged', 'pr-re', 'merged', 'alpha', '2026-12-10T10:00:00Z')")
    .run();

  const decisions = byId(await decideCredits(handle.db, { spaceId: "sp-1", now: NOW }));
  assert.equal(decisions.get("pr-re")?.reason, "self_merged", "the standing merge is the one that decides");
  handle.close();
});
