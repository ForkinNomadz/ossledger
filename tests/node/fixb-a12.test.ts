import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { seedPod } from "./pod-seed.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { IssueFetchError, claimTask, openTasks, syncOpenIssuesForPods } from "../../src/tasks.ts";

/**
 * Gap A12 from the auditor's reconciliation: "a repo added to a pod is assumed public without
 * checking". A pod page must never become a window into private work (D14), so:
 *
 *   - adding a repo checks with GitHub when the pod has a connection (private -> 409, missing ->
 *     404), and
 *   - the refresh checks on EVERY pass: a repo that has turned private (a 404 or 403 from GitHub)
 *     is dropped from the pod's tasks with a reason the pod can see, and none of its data is shown.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const NOW = "2026-12-12T02:00:00Z";

async function pod(withToken = true): Promise<{ handle: SqliteDb; env: ReturnType<typeof m3Env> }> {
  const handle = sqliteDb();
  for (const member of [OWNER, A]) seedMember(handle, member);
  seedPod(handle, [OWNER, A]);
  const env = m3Env(handle);
  if (withToken) await storeToken(handle, env, OWNER.id, "gho_owner_token");
  return { handle, env };
}

/** Stub `fetch` for the repo endpoint: GitHub's answer to GET /repos/:owner/:name. */
function stubGithub(answer: { status: number; body?: unknown }): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return new Response(answer.body === undefined ? "{}" : JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function addRepo(handle: SqliteDb, repo: string): Promise<{ status: number; body: { error?: string } }> {
  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/repos", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: await sessionCookie(handle, OWNER.id),
        origin: "https://ossledger.test",
      },
      body: JSON.stringify({ repo }),
    }),
    m3Env(handle),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as { error?: string }) };
}

test("A12: a private repository is refused when it is added, not discovered later", async () => {
  const { handle } = await pod();
  const stub = stubGithub({ status: 200, body: { full_name: "acme/secret", private: true } });
  try {
    const result = await addRepo(handle, "acme/secret");
    assert.equal(result.status, 409, "a private repository was tracked");
    assert.equal(result.body.error, "private_repo");
  } finally {
    stub.restore();
  }
  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM space_repos").get() as { n: number };
  assert.equal(Number(rows.n), 0);
  handle.close();
});

test("A12: a public repository is added, and a missing one is named as missing", async () => {
  const { handle } = await pod();
  const publicStub = stubGithub({ status: 200, body: { full_name: "acme/rocket", private: false } });
  try {
    const added = await addRepo(handle, "acme/rocket");
    assert.equal(added.status, 201, JSON.stringify(added.body));
  } finally {
    publicStub.restore();
  }
  assert.equal(publicStub.calls.length, 1, "the add did not ask GitHub whether the repository is public");
  assert.match(publicStub.calls[0] ?? "", /\/repos\/acme\/rocket$/);

  const missingStub = stubGithub({ status: 404, body: { message: "Not Found" } });
  try {
    const missing = await addRepo(handle, "acme/nothing-here");
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, "repo_not_found");
  } finally {
    missingStub.restore();
  }
  handle.close();
});

test("A12: a pod with no connection accepts the add, and the refresh is then the gate", async () => {
  const { handle } = await pod(false);
  const stub = stubGithub({ status: 200, body: { full_name: "acme/rocket", private: false } });
  try {
    const added = await addRepo(handle, "acme/rocket");
    assert.equal(added.status, 201);
  } finally {
    stub.restore();
  }
  assert.equal(stub.calls.length, 0, "GitHub was asked with no connection at all");
  handle.close();
});

test("A12: a repo that turns private is dropped from the pod, its data is gone, and the pod is told why", async () => {
  const { handle, env } = await pod();
  const stub = stubGithub({ status: 200, body: { full_name: "acme/rocket", private: false } });
  try {
    assert.equal((await addRepo(handle, "acme/rocket")).status, 201);
    // Two open issues and a live claim on one of them.
    const repoRow = handle.raw.prepare("SELECT id FROM repos WHERE name = 'rocket'").get() as { id: string };
    for (const number of [1, 2]) {
      handle.raw
        .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, ?, ?, '[]', ?, '2026-12-01T00:00:00Z')")
        .run(repoRow.id, number, `Issue ${number}`, `https://github.com/acme/rocket/issues/${number}`);
    }
    const claimed = await claimTask(handle.db, { spaceId: "sp-1", userId: A.id, repoId: repoRow.id, issue: 1, now: "2026-12-10T00:00:00Z" });
    assert.equal(claimed.ok, true);
  } finally {
    stub.restore();
  }
  assert.equal((await openTasks(handle.db, "sp-1")).length, 2);

  // The next refresh: GitHub now answers 404 for it, which is what a repository made private
  // looks like to a connection without access to it.
  const result = await syncOpenIssuesForPods(env, NOW, {
    readMemberToken: async () => "gho_token",
    fetchIssues: async ({ repo }) => {
      throw new IssueFetchError(404, `GitHub answered 404 for ${repo.full_name}`);
    },
  });
  assert.equal(result.failed, 1);

  // None of its data is shown any more.
  assert.deepEqual(await openTasks(handle.db, "sp-1"), [], "a private repository's issues are still in the pod's tasks");
  const links = handle.raw.prepare("SELECT COUNT(*) AS n FROM space_repos").get() as { n: number };
  assert.equal(Number(links.n), 0, "the private repository is still linked to the pod");
  const issues = handle.raw.prepare("SELECT COUNT(*) AS n FROM open_issues").get() as { n: number };
  assert.equal(Number(issues.n), 0, "the private repository's issues are still stored");
  const claim = handle.raw.prepare("SELECT state FROM claims").get() as { state: string };
  assert.equal(claim.state, "dropped", "a live claim was left hanging on a repository nobody can work in");
  const repo = handle.raw.prepare("SELECT is_private FROM repos WHERE name = 'rocket'").get() as { is_private: number };
  assert.equal(Number(repo.is_private), 1, "the repository is not marked private, so it will be retried for ever");

  const sync = handle.raw.prepare("SELECT outcome, reason FROM pod_issue_sync WHERE space_id = 'sp-1'").get() as {
    outcome: string;
    reason: string;
  };
  assert.equal(sync.outcome, "failed");
  assert.match(sync.reason, /no longer public/);

  // And the Repos view says so to a member, rather than quietly showing one repo fewer.
  const reposView = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/repos", { headers: { cookie: await sessionCookie(handle, A.id) } }),
    m3Env(handle),
  );
  const body = (await reposView.json()) as { repos: { full_name: string }[]; issue_refresh: { outcome: string; note: string } };
  assert.deepEqual(body.repos, [], "the dropped repository is still listed");
  assert.match(body.issue_refresh.note, /no longer public/);
  handle.close();
});

test("A12: a transient failure does NOT drop the repository (only a 404/403 does)", async () => {
  const { handle, env } = await pod();
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r1', 'acme', 'rocket', 0)").run();
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r1', ?, '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw
    .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES ('r1', 1, 'An issue', '[]', 'u1', '2026-12-01T00:00:00Z')")
    .run();

  await syncOpenIssuesForPods(env, NOW, {
    readMemberToken: async () => "gho_token",
    fetchIssues: async ({ repo }) => {
      throw new IssueFetchError(500, `GitHub answered 500 for ${repo.full_name}`);
    },
  });

  const links = handle.raw.prepare("SELECT COUNT(*) AS n FROM space_repos").get() as { n: number };
  assert.equal(Number(links.n), 1, "a 500 dropped the repository from the pod");
  assert.equal((await openTasks(handle.db, "sp-1")).length, 1);
  handle.close();
});
