import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";

/**
 * Fixture for the feature lane 2 (FEAT-2) tests: five members, two pods and one repository.
 *
 * Times are relative to the real clock, because the Worker reads the clock itself: a request
 * "inside its seven days" has a lapse two days ahead, and one "past them" lapsed yesterday.
 */

export const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
export const A = { id: "u-a", githubId: "2002", login: "alpha" };
export const B = { id: "u-b", githubId: "3003", login: "beta" };
export const C = { id: "u-c", githubId: "4004", login: "gamma" };
export const OUT = { id: "u-out", githubId: "5005", login: "outsider" };
export const ORIGIN = "https://ossledger.test";
export const POD = "sp-1";
export const OTHER_POD = "sp-2";
export const REPO = "r-1";

const DAY = 86_400_000;
export const iso = (offsetDays: number): string => new Date(Date.now() + offsetDays * DAY).toISOString();

/**
 * A fresh database: `acme/rocket` and two pods, each owned by OWNER with A, B and C in it and
 * every one of them sharing.
 */
export function fresh(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B, C, OUT]) seedMember(handle, member);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, 'acme', 'rocket', 0)").run(REPO);

  for (const pod of [POD, OTHER_POD]) {
    handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(pod, `Pod ${pod}`, OWNER.id, `CODE-${pod.toUpperCase()}`);
    for (const member of [OWNER, A, B, C]) {
      handle.raw
        .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, '2026-12-02T00:00:00Z')")
        .run(pod, member.id, member.id === OWNER.id ? "owner" : "member");
      handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, pod);
    }
  }
  return handle;
}

/**
 * One of a member's own pull requests in `acme/rocket`, open and confirmed unless told otherwise.
 * @returns the pull request's id
 */
export function ownPr(
  handle: SqliteDb,
  userId: string,
  number: number,
  options: { state?: "open" | "closed" | "merged"; confirmed?: number; title?: string } = {},
): string {
  const id = `pr-${userId.replace("u-", "")}-${number}`;
  const state = options.state ?? "open";
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, closed_at, merged_at, pr_url) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-01T00:00:00Z', ?, ?, ?)",
    )
    .run(
      id,
      userId,
      REPO,
      number,
      options.title ?? `Pull request ${number} by ${userId.replace("u-", "")}`,
      state,
      options.confirmed ?? 1,
      state === "open" ? null : iso(-1),
      state === "merged" ? iso(-1) : null,
      `https://github.com/acme/rocket/pull/${number}`,
    );
  return id;
}

/** Stop a member sharing with a pod (their membership stays). */
export function stopSharing(handle: SqliteDb, userId: string, spaceId = POD): void {
  handle.raw.prepare("UPDATE sharing_prefs SET share_activity = 0 WHERE user_id = ? AND space_id = ?").run(userId, spaceId);
}

/** Add a member to the fixture, in the pod and sharing unless told otherwise. */
export function addMember(
  handle: SqliteDb,
  member: { id: string; githubId: string; login: string },
  options: { spaceId?: string; sharing?: boolean } = {},
): void {
  seedMember(handle, member);
  const spaceId = options.spaceId ?? POD;
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', '2026-12-02T00:00:00Z')")
    .run(spaceId, member.id);
  handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, ?)")
    .run(member.id, spaceId, options.sharing === false ? 0 : 1);
}

export interface TaskInput {
  repoId?: string;
  number: number;
  title?: string;
  labels?: string[];
  points?: number | null;
  doneWhen?: string | null;
}

/** One open issue in `acme/rocket`, with the owner's terms if given. */
export function task(handle: SqliteDb, input: TaskInput): void {
  handle.raw
    .prepare(
      "INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when) " +
        "VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00Z', ?, ?)",
    )
    .run(
      input.repoId ?? REPO,
      input.number,
      input.title ?? `Issue ${input.number}`,
      JSON.stringify(input.labels ?? []),
      `https://github.com/acme/rocket/issues/${input.number}`,
      input.points ?? null,
      input.doneWhen ?? null,
    );
}

/** A live claim, as the claim route would have written it. */
export function claim(
  handle: SqliteDb,
  input: { id?: string; spaceId?: string; userId: string; issue: number; state?: string; prId?: string | null },
): string {
  const id = input.id ?? `cl-${input.userId.replace("u-", "")}-${input.issue}`;
  handle.raw
    .prepare(
      "INSERT INTO claims (id, space_id, repo_id, issue_number, user_id, state, pr_id, claimed_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z')",
    )
    .run(id, input.spaceId ?? POD, REPO, input.issue, input.userId, input.state ?? "claimed", input.prId ?? null);
  return id;
}

export interface RequestInput {
  id: string;
  spaceId?: string;
  requester: string;
  prId: string;
  state?: "open" | "taken" | "done" | "withdrawn" | "lapsed";
  reviewer?: string | null;
  /** Days from now until the request lapses; negative means it has already passed. Default 7. */
  lapseIn?: number;
  note?: string;
}

/** A request row, as the ask route would have written it (or as a test needs it). */
export function request(handle: SqliteDb, input: RequestInput): void {
  const lapseAt = iso(input.lapseIn ?? 7);
  // The request was made seven days before it lapses, whatever the clock says now.
  const requestedAt = new Date(Date.parse(lapseAt) - 7 * DAY).toISOString();
  handle.raw
    .prepare(
      "INSERT INTO pod_review_requests (id, space_id, pr_id, requester_id, note, state, reviewer_id, requested_at, lapse_at, taken_at, done_at, outcome, closed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.id,
      input.spaceId ?? POD,
      input.prId,
      input.requester,
      input.note ?? "",
      input.state ?? "open",
      input.reviewer ?? null,
      requestedAt,
      lapseAt,
      input.reviewer === undefined || input.reviewer === null ? null : iso(-1),
      input.state === "done" ? iso(-1) : null,
      null,
      input.state !== undefined && input.state !== "open" && input.state !== "taken" ? iso(-1) : null,
    );
}

export interface RequestRow {
  state: string;
  reviewer_id: string | null;
  requester_id: string;
  note: string;
  closed_at: string | null;
}

export function row(handle: SqliteDb, id: string): RequestRow {
  return handle.raw
    .prepare("SELECT state, reviewer_id, requester_id, note, closed_at FROM pod_review_requests WHERE id = ?")
    .get(id) as unknown as RequestRow;
}

/** Call a route as a member, with a real session and the Origin header a browser sends. */
export async function call(handle: SqliteDb, method: string, path: string, as: { id: string }, body?: unknown): Promise<Response> {
  const cookie = await sessionCookie(handle, as.id);
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { cookie, origin: ORIGIN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    m3Env(handle),
  );
}

/** The body of a response, parsed. */
export async function bodyOf(response: Response): Promise<Record<string, any>> {
  const text = await response.text();
  return text === "" ? {} : (JSON.parse(text) as Record<string, any>);
}

/** Ask a pod to review a pull request, through the route. */
export function ask(handle: SqliteDb, as: { id: string }, pr: string, note?: string, spaceId = POD): Promise<Response> {
  return call(handle, "POST", `/api/v1/spaces/${spaceId}/reviews`, as, note === undefined ? { pr } : { pr, note });
}
