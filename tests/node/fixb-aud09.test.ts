import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { advanceClaims, claimTask } from "../../src/tasks.ts";

/**
 * AUD-09: the claim-expiry scan picked the NEWEST pull request whose title merely prefix-matched,
 * so a later "fixes #10" killed a valid claim on "fixes #1": the boundary test then ran on the
 * wrong row, found no exact `#1`, and the claim was released or dropped while the pull request
 * that had actually closed the issue sat right there.
 *
 * Probe mode from the audit: `extra prefix` — `{moved 0, dropped 1}`, against a control without
 * the `#10` pull request that reports `{moved 1}`.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const CLAIMED_AT = "2026-12-01T00:00:00Z";
const LATER = "2026-12-16T00:00:00Z";

function pod(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A]) seedMember(handle, member);
  seedPod(handle, [OWNER, A]);
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points) VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5)")
    .run();
  return handle;
}

/** A pull request of alpha's in acme/rocket. */
function pr(handle: SqliteDb, input: { id: string; number: number; title: string; body?: string; openedAt: string; state?: string }): void {
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url, body_excerpt) " +
        "VALUES (?, ?, 'r-acme', ?, ?, ?, 1, ?, ?, ?)",
    )
    .run(
      input.id,
      A.id,
      input.number,
      input.title,
      input.state ?? "open",
      input.openedAt,
      `https://github.com/acme/rocket/pull/${input.number}`,
      input.body ?? null,
    );
}

async function claim(): Promise<SqliteDb> {
  const handle = pod();
  const result = await claimTask(handle.db, { spaceId: "sp-1", userId: A.id, repoId: "r-acme", issue: 1, now: CLAIMED_AT });
  assert.equal(result.ok, true);
  return handle;
}

function claimRow(handle: SqliteDb): { state: string; pr_id: string | null } {
  return handle.raw.prepare("SELECT state, pr_id FROM claims").get() as { state: string; pr_id: string | null };
}

test("AUD-09: a later '#10' pull request does not shadow the '#1' pull request that closed the issue", async () => {
  const handle = await claim();
  // The real fix, opened first, referencing the issue exactly.
  pr(handle, { id: "p1", number: 21, title: "fixes #1", openedAt: "2026-12-02T00:00:00Z", state: "merged" });
  // A later pull request that only prefix-matches.
  pr(handle, { id: "p2", number: 22, title: "fixes #10", openedAt: "2026-12-02T12:00:00Z" });

  const result = await advanceClaims(handle.db, LATER);
  assert.deepEqual(result, { moved: 1, dropped: 0 }, "the claim was not moved to the pull request that closed the issue");
  assert.equal(claimRow(handle).state, "merged");
  assert.equal(claimRow(handle).pr_id, "p1");
  handle.close();
});

test("AUD-09: the control - without the '#10' pull request the claim moves exactly the same way", async () => {
  const handle = await claim();
  pr(handle, { id: "p1", number: 21, title: "fixes #1", openedAt: "2026-12-02T00:00:00Z", state: "merged" });

  const result = await advanceClaims(handle.db, LATER);
  assert.deepEqual(result, { moved: 1, dropped: 0 });
  assert.equal(claimRow(handle).pr_id, "p1");
  handle.close();
});

test("AUD-09: the exact token can be in the stored description, not only the title", async () => {
  const handle = await claim();
  pr(handle, {
    id: "p1",
    number: 31,
    title: "A tidy-up",
    body: "## Linked\n\nThis fixes #1 and nothing else.",
    openedAt: "2026-12-02T00:00:00Z",
    state: "merged",
  });
  pr(handle, { id: "p2", number: 32, title: "Bump #100 deps", openedAt: "2026-12-02T06:00:00Z" });

  const result = await advanceClaims(handle.db, LATER);
  assert.deepEqual(result, { moved: 1, dropped: 0 });
  assert.equal(claimRow(handle).pr_id, "p1");
  handle.close();
});

test("AUD-09: nothing is moved when only a prefix match exists, and the claim lapses on its own", async () => {
  const handle = await claim();
  // `#10` is not the claim's issue: no exact match anywhere.
  pr(handle, { id: "p2", number: 41, title: "fixes #10", openedAt: "2026-12-02T00:00:00Z", state: "merged" });

  // Day 13: nothing happens, the claim is still live.
  const early = await advanceClaims(handle.db, "2026-12-14T00:00:00Z");
  assert.deepEqual(early, { moved: 0, dropped: 0 });
  assert.equal(claimRow(handle).state, "claimed");

  // Day 16: the fourteen-day lapse applies, to the claim rather than to a wrong pull request.
  const late = await advanceClaims(handle.db, LATER);
  assert.deepEqual(late, { moved: 0, dropped: 1 });
  assert.equal(claimRow(handle).state, "dropped");
  assert.equal(claimRow(handle).pr_id, null);
  handle.close();
});

test("AUD-09: a second exact match does not make the claim jump away from the pull request it follows", async () => {
  const handle = await claim();
  pr(handle, { id: "p1", number: 51, title: "fixes #1", openedAt: "2026-12-02T00:00:00Z" });
  pr(handle, { id: "p2", number: 52, title: "a second go at #1", openedAt: "2026-12-03T00:00:00Z", body: "Redo of #1" });

  const first = await advanceClaims(handle.db, "2026-12-05T00:00:00Z");
  assert.equal(first.moved, 1);
  assert.equal(claimRow(handle).pr_id, "p2", "the newest exact match is the one followed first");

  const second = await advanceClaims(handle.db, "2026-12-06T00:00:00Z");
  assert.equal(second.moved, 0);
  assert.equal(claimRow(handle).pr_id, "p2", "the claim moved away from the pull request it was following");
  handle.close();
});
