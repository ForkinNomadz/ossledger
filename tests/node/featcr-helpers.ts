import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";

/**
 * FEAT-CR's fixtures: a pod that takes turns, and the routes that drive it.
 *
 * The rotation tests each need the same small world - a pod, four members, repositories owned by
 * somebody outside it - so it is built once here rather than copied into five files. Nothing in this
 * module is an assertion: the tests hold the rules.
 */

export const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
export const A = { id: "u-a", githubId: "2002", login: "alpha" };
export const B = { id: "u-b", githubId: "3003", login: "beta" };
export const C = { id: "u-c", githubId: "4004", login: "gamma" };
export const D = { id: "u-d", githubId: "5005", login: "delta" };
export const POD = "sp-1";

export interface World {
  handle: SqliteDb;
  repoIds: string[];
}

/** A pod owned by OWNER with A, B and C in it (D joins only when a test asks), three repos. */
export function world(repos: string[] = ["acme/one", "acme/two", "acme/three"]): World {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B, C]) seedMember(handle, member);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, 'Pod', ?, 'CODE-1', '2026-12-01T00:00:00Z')")
    .run(POD, OWNER.id);
  for (const [userId, at] of [
    [OWNER.id, "2026-12-01T00:00:00Z"],
    [A.id, "2026-12-02T00:00:00Z"],
    [B.id, "2026-12-03T00:00:00Z"],
    [C.id, "2026-12-04T00:00:00Z"],
  ] as [string, string][]) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)")
      .run(POD, userId, userId === OWNER.id ? "owner" : "member", at);
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)")
      .run(userId, POD);
  }

  const repoIds: string[] = [];
  for (const [index, full] of repos.entries()) {
    const [owner, name] = full.split("/");
    const id = `repo-${index}`;
    repoIds.push(id);
    handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, ?, ?, 0)").run(id, owner ?? "", name ?? "");
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(POD, id, OWNER.id);
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, 1, 'An issue', '[]', ?, '2026-12-01T00:00:00Z')")
      .run(id, `https://github.com/${full}/issues/1`);
  }
  return { handle, repoIds };
}

/** Add a member who shares and is in the pod. */
export function addMember(w: World, member: { id: string; githubId: string; login: string }, joinedAt = "2026-12-05T00:00:00Z"): void {
  seedMember(w.handle, member);
  w.handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)")
    .run(POD, member.id, joinedAt);
  w.handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)")
    .run(member.id, POD);
}

/** Opt a member in through the route, the way the interface does. */
export async function optIn(w: World, users: { id: string }[]): Promise<void> {
  for (const user of users) {
    const cookie = await sessionCookie(w.handle, user.id);
    const response = await worker.fetch(
      new Request(`https://ossledger.test/api/v1/spaces/${POD}/rotation/me`, {
        method: "PUT",
        headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
        body: JSON.stringify({ opted_in: true }),
      }),
      m3Env(w.handle),
    );
    if (response.status !== 200) throw new Error(`opt-in failed: ${response.status}`);
  }
}

/** Call one of the rotation routes as a member. */
export async function call(
  w: World,
  method: string,
  path: string,
  as: { id: string },
  body?: unknown,
): Promise<{ status: number; body: Record<string, any> }> {
  const cookie = await sessionCookie(w.handle, as.id);
  const response = await worker.fetch(
    new Request(`https://ossledger.test${path}`, {
      method,
      headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    m3Env(w.handle),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, any>) };
}

/** The rotation tab as a member sees it. */
export async function view(w: World, as: { id: string }): Promise<Record<string, any>> {
  const answer = await call(w, "GET", `/api/v1/spaces/${POD}/rotation`, as);
  if (answer.status !== 200) throw new Error(`the rotation read answered ${answer.status}`);
  return answer.body;
}

/** Give a repository a turn length, as its owner (whose GitHub login must match the repo's). */
export async function setLength(w: World, repoId: string, days: number, as: { id: string }): Promise<{ status: number; body: Record<string, any> }> {
  return call(w, "PUT", `/api/v1/spaces/${POD}/rotation/repos/${repoId}/turn-length`, as, { turn_days: days });
}

/** One open turn, written as the offer route writes it. */
export function turn(
  w: World,
  input: { id: string; repoId: string; userId: string; state?: "offered" | "accepted"; offeredAt?: string; deadlineAt?: string; claimId?: string | null },
): void {
  w.handle.raw
    .prepare(
      "INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.id,
      POD,
      input.repoId,
      input.userId,
      input.state ?? "offered",
      input.claimId ?? null,
      input.offeredAt ?? "2026-12-10T00:00:00.000Z",
      input.deadlineAt ?? "2026-12-17T00:00:00.000Z",
    );
}

/** A claim, and the pull request it points at, for a turn that is being worked. */
export function claimWithPullRequest(
  w: World,
  input: { claimId: string; repoId: string; userId: string; issue?: number; number?: number; prId?: string; draft?: boolean; openedAt?: string; state?: string },
): void {
  const prId = input.prId ?? `pr-${input.claimId}`;
  const number = input.number ?? 1;
  w.handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, is_draft, confirmed, opened_at, pr_url) " +
        "VALUES (?, ?, ?, ?, 'Work in progress', 'open', ?, 1, ?, ?)",
    )
    .run(
      prId,
      input.userId,
      input.repoId,
      number,
      input.draft === false ? 0 : 1,
      input.openedAt ?? "2026-12-10T00:00:00.000Z",
      `https://github.com/acme/work/pull/${number}`,
    );
  w.handle.raw
    .prepare(
      "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')",
    )
    .run(input.claimId, POD, input.repoId, input.issue ?? 1, input.userId, input.state ?? "pr_opened", prId);
}
