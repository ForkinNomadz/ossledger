import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { runNightly } from "../../src/nightly.ts";
import { writeCredits } from "../../src/credits.ts";
import { IssueFetchError, syncOpenIssues, syncOpenIssuesForPods } from "../../src/tasks.ts";

/**
 * AUD-05: the nightly open-issue refresh REPLACED the whole open set with the fetched first page,
 * so a task's owner-set points and its "done when" line were erased (and the next credit
 * recompute repriced the work to zero), a failed fetch wiped the open set to nothing and still
 * reported `outcome: "ok"`, and only the first 100 issues were ever read (gap A9).
 *
 * Probe modes from the audit: `business refresh`, `business failedFetch`, `business closed`.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const NOW = "2026-12-12T00:00:00Z";

/** What GitHub's issues API answers, as the nightly's reader receives it. */
interface GithubIssue {
  number: number;
  title: string;
  labels: string[];
  html_url: string;
}

/** What a `fetchIssues` dependency returns. */
interface FetchedIssueLike {
  number: number;
  title: string;
  labels: string[];
  url: string;
}

/**
 * A pod owned by OWNER with A in it, tracking acme/rocket, one open issue worth 5 points with a
 * "done when" line, and one merged pull request by A that closed it.
 */
async function pod(): Promise<{ handle: SqliteDb; env: ReturnType<typeof m3Env> }> {
  const handle = sqliteDb();
  for (const member of [OWNER, A]) seedMember(handle, member);

  seedPod(handle, [OWNER, A]);
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);

  // Issue 1 carries the repository owner's terms. Issue 2 carries only a label.
  handle.raw
    .prepare(
      "INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when) " +
        "VALUES ('r-acme', 1, 'A task', '[]', 'u1', '2026-12-01T00:00:00Z', 5, 'The flaky test passes ten times in a row')",
    )
    .run();
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('r-acme', 2, 'Another', '[\"good first issue\"]', 'u2', '2026-12-01T00:00:00Z')")
    .run();

  // A merged pull request by A, linked to issue 1 by the description the sync now stores.
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url, body_excerpt) " +
        "VALUES ('pr-1', ?, 'r-acme', 11, 'Do the task', 'merged', 1, '2026-12-01T00:00:00Z', '2026-12-08T10:00:00Z', 'https://github.com/acme/rocket/pull/11', 'Closes #1')",
    )
    .run(A.id);
  // The timeline event that says who merged it (AUD-07 reads this).
  handle.raw
    .prepare("INSERT INTO pr_events (github_event_id, pr_id, type, actor_login, at) VALUES ('ev-merge', 'pr-1', 'merged', 'maintainer-ana', '2026-12-08T10:00:00Z')")
    .run();

  const env = m3Env(handle);
  await storeToken(handle, env, OWNER.id, "gho_owner_token");
  await writeCredits(handle.db, { spaceId: "sp-1", now: NOW });
  return { handle, env };
}

/** The owner's terms, as stored. */
function terms(handle: SqliteDb, issue: number): { points: number | null; done_when: string | null } {
  const row = handle.raw
    .prepare("SELECT points, done_when FROM open_issues WHERE repo_id = 'r-acme' AND number = ?")
    .get(issue) as { points: number | null; done_when: string | null } | undefined;
  // node:sqlite returns null-prototype objects, so the fields are copied out explicitly.
  return { points: row === undefined ? null : row.points, done_when: row === undefined ? null : row.done_when };
}

function entry(handle: SqliteDb): { earned: number; reason: string } | undefined {
  return handle.raw.prepare("SELECT earned, reason FROM credit_entries WHERE space_id = 'sp-1'").get() as
    | { earned: number; reason: string }
    | undefined;
}

function syncRow(handle: SqliteDb): { outcome: string; reason: string | null } {
  return handle.raw.prepare("SELECT outcome, reason FROM pod_issue_sync WHERE space_id = 'sp-1'").get() as {
    outcome: string;
    reason: string | null;
  };
}

/** Stub `fetch` for the nightly's issue reader: pages of issues, or a status code. */
function stubFetch(pages: GithubIssue[][] | { status: number }): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (!Array.isArray(pages)) return new Response("{}", { status: pages.status });
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    return Response.json(pages[page - 1] ?? []);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("AUD-05 refresh: a refresh keeps the owner's points and the 'done when' line", async () => {
  const { handle, env } = await pod();
  assert.equal(terms(handle, 1).points, 5, "the seeded task lost its points before the refresh");
  assert.equal(terms(handle, 1).done_when, "The flaky test passes ten times in a row");
  assert.equal(entry(handle)?.earned, 5);

  const stub = stubFetch([[{ number: 1, title: "A task (retitled on GitHub)", labels: [], html_url: "u1" }]]);
  try {
    const result = await runNightly(env, NOW);
    assert.equal(result.error, null);
    assert.equal((result.issue_sync as { failed: number }).failed, 0);
  } finally {
    stub.restore();
  }

  // The refresh replaced the title and kept every term somebody set.
  const after = terms(handle, 1);
  assert.equal(after.points, 5, "the refresh erased the owner's points");
  assert.equal(after.done_when, "The flaky test passes ten times in a row", "the refresh erased the 'done when' line");
  const title = handle.raw.prepare("SELECT title FROM open_issues WHERE repo_id = 'r-acme' AND number = 1").get() as { title: string };
  assert.equal(title.title, "A task (retitled on GitHub)", "the refresh did not bring GitHub's own title");
  assert.equal(syncRow(handle).outcome, "ok");

  // And the recompute that follows an unchanged refresh does not move the balance (A28's promise).
  assert.equal(entry(handle)?.earned, 5, "a refresh repriced an earned entry");
  handle.close();
});

test("AUD-05 failedFetch: a failed fetch is recorded as failed, says why, and never empties the open set", async () => {
  const { handle, env } = await pod();
  const before = handle.raw.prepare("SELECT COUNT(*) AS n FROM open_issues").get() as { n: number };
  assert.equal(Number(before.n), 2);

  const stub = stubFetch({ status: 503 });
  try {
    const result = await runNightly(env, NOW);
    // The nightly never fails for one repo, but the pod's record must not claim it worked.
    assert.equal(result.error, null);
    assert.equal((result.issue_sync as { failed: number }).failed, 1, "the failed refresh was not counted");
  } finally {
    stub.restore();
  }

  const row = syncRow(handle);
  assert.equal(row.outcome, "failed", "a failed fetch was recorded as a success");
  assert.match(String(row.reason), /503/, "the record does not say what went wrong");
  assert.match(String(row.reason), /acme\/rocket/, "the record does not say which repository");

  const after = handle.raw.prepare("SELECT COUNT(*) AS n FROM open_issues").get() as { n: number };
  assert.equal(Number(after.n), 2, "a failed fetch emptied the open set");
  assert.equal(terms(handle, 1).points, 5, "the seeded task lost its points before the refresh");
  assert.equal(terms(handle, 1).done_when, "The flaky test passes ten times in a row");
  assert.equal(entry(handle)?.earned, 5, "a failed fetch repriced an earned entry");

  // It is visible where the owner looks, not only in the database.
  const repos = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/repos", {
      headers: { cookie: await sessionCookie(handle, OWNER.id) },
    }),
    m3Env(handle),
  );
  const body = (await repos.json()) as { issue_refresh: { outcome: string; note: string } };
  assert.equal(body.issue_refresh.outcome, "failed");
  assert.match(body.issue_refresh.note, /could not be refreshed/);
  assert.match(body.issue_refresh.note, /503/);
  handle.close();
});

test("AUD-05 closed: an issue that closes leaves the open set, and the earned credit stays earned", async () => {
  const { handle, env } = await pod();
  assert.equal(entry(handle)?.earned, 5);

  // GitHub now reports only issue 2: issue 1 was closed by the merge.
  const stub = stubFetch([[{ number: 2, title: "Another", labels: ["good first issue"], html_url: "u2" }]]);
  try {
    await runNightly(env, NOW);
  } finally {
    stub.restore();
  }

  const open = handle.raw.prepare("SELECT number FROM open_issues WHERE repo_id = 'r-acme' ORDER BY number").all() as { number: number }[];
  assert.deepEqual(open.map((row) => Number(row.number)), [2], "the closed issue is still in the open set");

  // D24 earn-only: the recompute that ran in the same nightly cannot take the 5 back, even
  // though the task it came from is no longer in the open set (it can no longer be priced).
  const after = entry(handle);
  assert.equal(after?.earned, 5, "a closed issue repriced an earned credit to zero");
  assert.equal(after?.reason, "earned");
  handle.close();
});

test("A9: the refresh reads every page, not just the first 100 issues", async () => {
  const { handle } = await pod();
  const pages: FetchedIssueLike[][] = [
    Array.from({ length: 100 }, (_, i) => ({ number: 1000 + i, title: `Issue ${1000 + i}`, labels: [] , url: `u${1000 + i}` })),
    Array.from({ length: 50 }, (_, i) => ({ number: 2000 + i, title: `Issue ${2000 + i}`, labels: [], url: `u${2000 + i}` })),
  ];
  const seen: number[] = [];
  const result = await syncOpenIssues(m3Env(handle), NOW, async (_repo, page) => {
    seen.push(page);
    return pages[page - 1] ?? [];
  });

  assert.deepEqual(seen, [1, 2], "the second page was never asked for");
  assert.equal(result.issues, 150);
  const stored = handle.raw.prepare("SELECT COUNT(*) AS n FROM open_issues WHERE repo_id = 'r-acme'").get() as { n: number };
  assert.equal(Number(stored.n), 150, "more than 100 open issues were truncated");
  // Issue 1 is no longer in GitHub's answer, so it left the set; the owner's terms on it are
  // still in the audit trail through the credit entry that earned them.
  assert.equal(entry(handle)?.earned, 5);
  handle.close();
});

test("A9: a repo whose open issues exceed the page ceiling is refused, never half-stored", async () => {
  const { handle } = await pod();
  const full = (page: number): FetchedIssueLike[] =>
    Array.from({ length: 100 }, (_, i) => ({ number: page * 1000 + i, title: `Issue ${page * 1000 + i}`, labels: [], url: `u${page}${i}` }));

  const before = handle.raw.prepare("SELECT COUNT(*) AS n FROM open_issues").get() as { n: number };
  const result = await syncOpenIssues(m3Env(handle), NOW, async (_repo, page) => full(page));
  assert.equal(result.repos, 0, "an incomplete read was stored as the open set");
  const after = handle.raw.prepare("SELECT COUNT(*) AS n FROM open_issues").get() as { n: number };
  assert.equal(Number(after.n), Number(before.n), "a refused refresh changed the stored open set");
  handle.close();
});

test("AUD-05: the pod record names the failure and the run keeps going to the next pod", async () => {
  const { handle, env } = await pod();
  // A second pod with its own repo, so a failing pod must not stop the healthy one.
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-two', 'acme', 'slowcoach', 0)").run();
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-two', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);

  const calls: string[] = [];
  const result = await syncOpenIssuesForPods(env, NOW, {
    readMemberToken: async () => "token",
    fetchIssues: async ({ repo, page }) => {
      calls.push(`${repo.full_name}:${page}`);
      if (repo.full_name === "acme/rocket") throw new IssueFetchError(500, "GitHub answered 500 for acme/rocket");
      return [{ number: 1, title: "Slow", labels: [], url: "u" }];
    },
  });

  assert.deepEqual(calls, ["acme/rocket:1", "acme/slowcoach:1"], "the healthy repo was not read after the failing one");
  assert.equal(result.failed, 1);
  assert.equal(result.issues, 1);
  assert.equal(syncRow(handle).outcome, "failed");
  handle.close();
});
