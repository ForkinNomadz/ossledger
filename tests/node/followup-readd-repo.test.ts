import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";

/**
 * Follow-up job 3 (owner decision): a repository dropped from a pod because it turned private can
 * be added back by the pod's owner once it is public again, and the public check runs again at
 * that moment. Still private is refused; public again is accepted.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };

async function pod(withToken = true): Promise<SqliteDb> {
  const handle = sqliteDb();
  for (const member of [OWNER, A]) seedMember(handle, member);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  for (const [userId, role] of [[OWNER.id, "owner"], [A.id, "member"]] as const) {
    handle.raw.prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, '2026-12-01T00:00:00Z')").run(userId, role);
  }
  if (withToken) await storeToken(handle, m3Env(handle), OWNER.id, "gho_owner_token");
  // The state a drop leaves: the repository row marked private, no link to any pod.
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-dropped', 'acme', 'rocket', 1)").run();
  return handle;
}

function stubGithub(answer: { status: number; body?: unknown }): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return new Response(answer.body === undefined ? "{}" : JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

async function addRepo(handle: SqliteDb, as: { id: string }, repo: string): Promise<{ status: number; error?: string; id?: string }> {
  const response = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces/sp-1/repos", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: await sessionCookie(handle, as.id), origin: "https://ossledger.test" },
      body: JSON.stringify({ repo }),
    }),
    m3Env(handle),
  );
  const body = (await response.json()) as { error?: string; id?: string };
  return { status: response.status, ...body };
}

const flag = (handle: SqliteDb): number => Number((handle.raw.prepare("SELECT is_private FROM repos WHERE id = 'r-dropped'").get() as { is_private: number }).is_private);
const links = (handle: SqliteDb): number => Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM space_repos").get() as { n: number }).n);

test("follow-up 3: a dropped repository that is still private is refused, and the check ran again", async () => {
  const handle = await pod();
  const stub = stubGithub({ status: 200, body: { full_name: "acme/rocket", private: true } });
  try {
    const result = await addRepo(handle, OWNER, "acme/rocket");
    assert.equal(result.status, 409);
    assert.equal(result.error, "private_repo");
  } finally {
    stub.restore();
  }
  assert.equal(stub.calls.length, 1, "the public check did not run again");
  assert.equal(flag(handle), 1, "a repository GitHub still calls private lost its flag");
  assert.equal(links(handle), 0);
  handle.close();
});

test("follow-up 3: a dropped repository that is public again is accepted, linked, and no longer flagged", async () => {
  const handle = await pod();
  const stub = stubGithub({ status: 200, body: { full_name: "acme/rocket", private: false } });
  try {
    const result = await addRepo(handle, OWNER, "acme/rocket");
    assert.equal(result.status, 201, JSON.stringify(result));
    assert.equal(result.id, "r-dropped", "a new repository row was made instead of reusing the dropped one");
  } finally {
    stub.restore();
  }
  assert.equal(stub.calls.length, 1, "the public check did not run again");
  assert.equal(flag(handle), 0, "the repository is still flagged private after it was accepted");
  assert.equal(links(handle), 1);
  handle.close();
});

test("follow-up 3: with no connection to check with, a dropped repository stays out", async () => {
  const handle = await pod(false);
  const stub = stubGithub({ status: 200, body: { full_name: "acme/rocket", private: false } });
  try {
    const result = await addRepo(handle, OWNER, "acme/rocket");
    assert.equal(result.status, 409, "a dropped repository came back without anything having checked that it is public");
  } finally {
    stub.restore();
  }
  assert.equal(stub.calls.length, 0);
  assert.equal(flag(handle), 1);
  assert.equal(links(handle), 0);
  handle.close();
});

test("follow-up 3: only the pod's owner can add it back", async () => {
  const handle = await pod();
  const stub = stubGithub({ status: 200, body: { full_name: "acme/rocket", private: false } });
  try {
    const result = await addRepo(handle, A, "acme/rocket");
    assert.equal(result.status, 403);
  } finally {
    stub.restore();
  }
  assert.equal(flag(handle), 1);
  assert.equal(links(handle), 0);
  handle.close();
});

test("follow-up 3: a dropped repository GitHub no longer finds is named as missing, not re-added", async () => {
  const handle = await pod();
  const stub = stubGithub({ status: 404, body: { message: "Not Found" } });
  try {
    const result = await addRepo(handle, OWNER, "acme/rocket");
    assert.equal(result.status, 404);
    assert.equal(result.error, "repo_not_found");
  } finally {
    stub.restore();
  }
  assert.equal(flag(handle), 1);
  handle.close();
});
