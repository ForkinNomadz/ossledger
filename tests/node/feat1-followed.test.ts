import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie, storeToken } from "./m3-helpers.ts";
import { dueFollow, followsFor, refreshFollow, refreshFollowedForMember, MAX_FILTER_LABELS } from "../../src/followed.ts";
import type { Env } from "../../src/env.ts";

/**
 * FEAT-1 (D22): followed repositories with label filters.
 *
 * A31 - B reads, unfollows and relabels only B's own follows; A's id is not found and A's rows
 *       are untouched (the A13 walk covers the same ground from the route table; this is the
 *       behaviour with a real GitHub answer behind it).
 * A32 - a private, a missing, and a malformed `owner/name` are refused and nothing is written.
 * A33 - only the issues nobody is assigned to are listed, and a pull request in GitHub's issue
 *       results is never an issue.
 * A34 - a filter shows "N match, of M open", and a chosen label that has gone is FLAGGED rather
 *       than reported as zero matches.
 * A35 - a repository GitHub stops answering for is dropped with a visible reason, and what was
 *       cached for it goes.
 * A36 - a failed fetch is recorded and the last complete set stays; it is never an empty list.
 * A37 - two members follow the same repository: each sees their own rows, counts and refresh.
 */

const A = { id: "u-a", githubId: "1001", login: "alpha" };
const B = { id: "u-b", githubId: "2002", login: "beta" };
const ORIGIN = "https://ossledger.test";
const A_TOKEN = "gho_alpha_own_token";
const B_TOKEN = "gho_beta_own_token";

/* --------------------------------------------------------------------------- */
/* A stand-in GitHub: repository lookups and the issues endpoint, by page       */
/* --------------------------------------------------------------------------- */

interface IssueSpec {
  number: number;
  title: string;
  labels?: string[];
  assigned?: boolean;
  /** True for an entry GitHub returns in the issues list that is really a pull request. */
  pullRequest?: boolean;
  updated?: string;
}

interface RepoSpec {
  id: number;
  private?: boolean;
  /** Absent means GitHub answers 404 for this repository. */
  pages?: IssueSpec[][] | ((page: number) => IssueSpec[] | null);
  /** The issues endpoint answers this status instead of a page. */
  issuesStatus?: number;
  catalogue?: string[];
}

interface Fake {
  fetch: typeof fetch;
  calls: { url: string; token: string | null }[];
}

/**
 * @param {Record<string, RepoSpec>} repos keyed `owner/name`
 * @returns {Fake}
 */
function fakeGithub(repos: Record<string, RepoSpec>): Fake {
  const calls: { url: string; token: string | null }[] = [];

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname;
    const headers = new Headers(init?.headers ?? {});
    const token = headers.get("authorization");
    calls.push({ url: path + (new URL(url).search === "" ? "" : new URL(url).search), token });

    const match = /^\/repos\/([^/]+)\/([^/]+?)(\/issues|\/labels)?$/.exec(path);
    if (match === null) {
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }
    const full = `${match[1]}/${match[2]}`;
    const spec = repos[full];
    const wantsIssues = match[3] !== undefined;

    if (!wantsIssues) {
      if (spec === undefined) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return new Response(
        JSON.stringify({ id: spec.id, private: spec.private === true, full_name: full }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (spec === undefined) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    if (match[3] === "/labels") {
      const labels = Array.isArray(spec.pages) ? spec.pages.flat().flatMap((issue) => issue.labels ?? []) : [];
      return Response.json([...new Set(spec.catalogue ?? labels)].map((name) => ({ name })));
    }
    if (spec.issuesStatus !== undefined) {
      return new Response(JSON.stringify({ message: "synthetic failure" }), { status: spec.issuesStatus });
    }
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    const pages = typeof spec.pages === "function" ? [spec.pages(page) ?? []] : (spec.pages ?? []);
    const list = pages[page - 1] ?? [];
    const body = list.map((issue) => ({
      number: issue.number,
      title: issue.title,
      labels: (issue.labels ?? []).map((name) => ({ name })),
      html_url: `https://github.com/${full}/issues/${issue.number}`,
      updated_at: issue.updated ?? "2026-12-07T09:00:00Z",
      assignees: issue.assigned === true ? [{ login: "someone" }] : [],
      assignee: issue.assigned === true ? { login: "someone" } : null,
      ...(issue.pullRequest === true ? { pull_request: { url: "https://api.github.com/pulls/1" } } : {}),
    }));
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };

  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}

/** Run `body` with the stand-in GitHub installed as the global fetch, as the Worker uses it. */
async function withGithub<T>(fake: Fake, body: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
  }
}

/* --------------------------------------------------------------------------- */
/* The member, and the calls                                                    */
/* --------------------------------------------------------------------------- */

async function world(tokens: { member: { id: string }; token: string }[] = [{ member: A, token: A_TOKEN }]): Promise<SqliteDb> {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedMember(handle, B);
  for (const entry of tokens) await storeToken(handle, m3Env(handle), entry.member.id, entry.token);
  return handle;
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  handle: SqliteDb,
  member: { id: string },
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<Answer> {
  const cookie = await sessionCookie(handle, member.id);
  const headers: Record<string, string> = { cookie, accept: "application/json" };
  if (method !== "GET") {
    headers.origin = ORIGIN;
    headers["content-type"] = "application/json";
  }
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    m3Env(handle) as Env,
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

function issue(number: number, title: string, extra: Partial<IssueSpec> = {}): IssueSpec {
  return { number, title, ...extra };
}

/** The read model, typed enough for the assertions. */
interface View {
  repos: {
    id: string;
    full_name: string;
    labels: string[];
    filter_on: boolean;
    missing_labels: string[];
    label_missing: boolean;
    counts_display: string;
    open: number;
    matched: number;
    outcome: string;
    note: string;
  }[];
  dropped: { id: string; full_name: string; reason: string }[];
  issues: { follow_id: string; repo: string; number: number; title: string; labels: string[] }[];
  total: number;
  any_filter: boolean;
}

async function view(handle: SqliteDb, member: { id: string } = A): Promise<View> {
  const answer = await call(handle, member, "GET", "/api/v1/followed");
  assert.equal(answer.status, 200, `GET /followed answered ${answer.status}`);
  return answer.body as unknown as View;
}

/* --------------------------------------------------------------------------- */
/* Following (A32) and the follow's own read                                    */
/* --------------------------------------------------------------------------- */

test("following resolves the repository with the member's OWN token, and lists what it saw", async () => {
  const handle = await world();
  const fake = fakeGithub({
    "acme/rocket": {
      id: 5001,
      pages: [
        [
          issue(1, "Add a --json flag", { labels: ["good first issue"], updated: "2026-12-07T10:00:00Z" }),
          issue(2, "Document the retry policy", { labels: ["docs"], updated: "2026-12-06T10:00:00Z" }),
        ],
      ],
    },
  });

  const answer = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  assert.equal(answer.status, 201);
  assert.equal(answer.body["full_name"], "acme/rocket");
  assert.equal(answer.body["outcome"], "ok", "the first look did not run inside the follow");

  // The token used was A's own, never an instance credential and never B's.
  assert.ok(fake.calls.length >= 2, `expected a lookup and a page, saw ${fake.calls.length} calls`);
  assert.deepEqual([...new Set(fake.calls.map((entry) => entry.token))], [`Bearer ${A_TOKEN}`]);

  const read = await view(handle);
  assert.deepEqual(read.repos.map((repo) => repo.full_name), ["acme/rocket"]);
  assert.equal(read.repos[0]?.counts_display, "2 open");
  assert.deepEqual(read.issues.map((row) => row.number).sort(), [1, 2]);
  assert.equal(read.total, 2);
  assert.equal(read.issues[0]?.repo, "acme/rocket");
  assert.equal(read.repos[0]?.outcome, "ok");
  handle.close();
});

test("A32: a private repository, a missing one and a malformed name are refused, and nothing is written", async () => {
  const handle = await world();
  const fake = fakeGithub({ "acme/secret": { id: 5002, private: true } });

  const private1 = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/secret" }));
  assert.equal(private1.status, 409);
  assert.equal(private1.body["error"], "private_repo");

  const missing = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/nothing" }));
  assert.equal(missing.status, 404);
  assert.equal(missing.body["error"], "repo_not_found");

  const before = fake.calls.length;
  for (const repo of ["acme", "acme/rocket/extra", "", "   ", 42]) {
    const bad = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo }));
    assert.equal(bad.status, 400, `"${String(repo)}" was accepted`);
    assert.equal(bad.body["error"], "repo_required");
  }
  assert.equal(fake.calls.length, before, "a malformed name spent a GitHub call");

  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM followed_repos").get() as { n: number };
  assert.equal(Number(rows.n), 0, "a refused follow was written anyway");
  handle.close();
});

test("A33: only the issues nobody is assigned to are listed, and a pull request is never an issue", async () => {
  const handle = await world();
  const fake = fakeGithub({
    "acme/rocket": {
      id: 5001,
      pages: [
        [
          issue(1, "Nobody has this one"),
          issue(2, "Somebody is on it", { assigned: true }),
          issue(3, "This is a pull request", { pullRequest: true }),
          issue(4, "Also free", { labels: ["help wanted"] }),
        ],
      ],
    },
  });

  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  const read = await view(handle);

  assert.deepEqual(read.issues.map((row) => row.number).sort(), [1, 4], "an assigned issue or a pull request was listed");
  assert.equal(read.total, 2);
  assert.equal(read.repos[0]?.open, 2);
  const stored = handle.raw.prepare("SELECT number FROM followed_issues ORDER BY number").all() as { number: number }[];
  assert.deepEqual(stored.map((row) => row.number), [1, 4], "the assigned issue was stored as a task");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* The label filter (A34)                                                       */
/* --------------------------------------------------------------------------- */

test("A34: a filter shows both numbers and matches ANY one of the chosen labels", async () => {
  const handle = await world();
  const fake = fakeGithub({
    "acme/rocket": {
      id: 5001,
      pages: [
        [
          issue(1, "A bug", { labels: ["bug"] }),
          issue(2, "A bug that is also easy", { labels: ["bug", "good first issue"] }),
          issue(3, "Docs only", { labels: ["docs"] }),
        ],
      ],
    },
  });

  const followed = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  const followId = String(followed.body["id"]);

  const set = await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, { labels: ["docs"] });
  assert.equal(set.status, 200);
  const docs = await view(handle);
  assert.equal(docs.repos[0]?.filter_on, true);
  assert.equal(docs.repos[0]?.counts_display, "1 match, of 3 open");
  assert.deepEqual(docs.issues.map((row) => row.number), [3]);

  // Any one of the chosen labels is enough: "bug" and "docs" together keep all three.
  const both = await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, { labels: ["BUG", "docs"] });
  assert.equal(both.status, 200);
  const all = await view(handle);
  assert.deepEqual(all.repos[0]?.labels, ["BUG", "docs"]);
  assert.equal(all.repos[0]?.counts_display, "3 match, of 3 open");
  assert.equal(all.repos[0]?.label_missing, false);

  // Clearing it is the default, and it shows the open count alone.
  await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, { labels: [] });
  const off = await view(handle);
  assert.equal(off.repos[0]?.filter_on, false);
  assert.equal(off.repos[0]?.counts_display, "3 open");
  assert.equal(off.any_filter, false);
  handle.close();
});

test("A34: a chosen label that is gone is flagged, never shown as zero matches", async () => {
  const handle = await world();
  const fake = fakeGithub({
    "acme/rocket": {
      id: 5001,
      pages: [[issue(1, "A bug", { labels: ["bug"] }), issue(2, "Another bug", { labels: ["bug"] })]],
    },
  });
  const followed = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  const followId = String(followed.body["id"]);

  // A label the repository no longer carries at all.
  await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, { labels: ["good first issue"] });
  const gone = await view(handle);
  assert.equal(gone.repos[0]?.label_missing, true, "the missing label was not flagged");
  assert.deepEqual(gone.repos[0]?.missing_labels, ["good first issue"]);
  assert.match(String(gone.repos[0]?.counts_display), /No match/, `it said "${gone.repos[0]?.counts_display}"`);
  assert.doesNotMatch(String(gone.repos[0]?.counts_display), /^0 match|, of \d+ open$/, "a zero-match count was shown for a label that has gone");

  // One label still there and one gone: both numbers stand, and the gone one is named.
  await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, { labels: ["bug", "help wanted"] });
  const mixed = await view(handle);
  assert.equal(mixed.repos[0]?.label_missing, false);
  assert.deepEqual(mixed.repos[0]?.missing_labels, ["help wanted"]);
  assert.equal(mixed.repos[0]?.counts_display, "2 match, of 2 open");
  handle.close();
});

test("a defined label with no open issues is not marked missing", async () => {
  const handle = await world();
  const fake = fakeGithub({ "acme/rocket": { id: 5001, pages: [[issue(1, "Open")]], catalogue: ["unused"] } });
  const answer = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  await call(handle, A, "PUT", `/api/v1/followed/${answer.body["id"]}/labels`, { labels: ["unused"] });
  const row = (await view(handle)).repos[0];
  assert.equal(row?.label_missing, false);
  assert.equal(row?.counts_display, "0 match, of 1 open");
  handle.close();
});

test("a partial refresh preserves the published version of an issue with the same number", async () => {
  const handle = await world();
  const repo: RepoSpec = { id: 5001, pages: [[issue(1, "Last complete title")]] };
  const fake = fakeGithub({ "acme/rocket": repo });
  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  repo.pages = [Array.from({ length: 100 }, (_, index) => issue(index + 1, "Staged title"))];
  handle.raw.prepare("UPDATE followed_repos SET refreshed_at = '2026-12-01T00:00:00Z'").run();
  const pending = await withGithub(fake, () => refreshFollowedForMember(m3Env(handle), A, {
    token: A_TOKEN, now: "2026-12-13T10:00:00Z", callBudget: 1,
  }));
  assert.equal(pending?.outcome, "paging");
  repo.issuesStatus = 500;
  const failed = await withGithub(fake, () => refreshFollowedForMember(m3Env(handle), A, {
    token: A_TOKEN, now: "2026-12-13T10:10:00Z", callBudget: 1,
  }));
  assert.equal(failed?.outcome, "failed");
  assert.deepEqual((await view(handle)).issues.map((entry) => entry.title), ["Last complete title"]);
  handle.close();
});

test("a refresh started from a stale cursor cannot disturb the published snapshot", async () => {
  const handle = await world();
  const repo: RepoSpec = { id: 5001, pages: [[issue(1, "Original")]] };
  const fake = fakeGithub({ "acme/rocket": repo });
  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  const stale = (await followsFor(handle.db, A.id))[0];
  assert.ok(stale);

  repo.pages = [[issue(1, "New published issue")]];
  const winning = await withGithub(fake, () => refreshFollow(m3Env(handle), {
    follow: stale, token: A_TOKEN, now: "2026-12-14T10:00:00Z", callBudget: 2,
  }));
  assert.equal(winning.outcome, "ok");

  repo.pages = [Array.from({ length: 100 }, (_, index) => issue(index + 1, "Stale work"))];
  await withGithub(fake, () => refreshFollow(m3Env(handle), {
    follow: stale, token: A_TOKEN, now: "2026-12-14T10:01:00Z", callBudget: 1,
  }));
  assert.deepEqual((await view(handle)).issues.map((entry) => entry.title), ["New published issue"]);
  handle.close();
});

test("the label filter refuses junk instead of storing it", async () => {
  const handle = await world();
  const fake = fakeGithub({ "acme/rocket": { id: 5001, pages: [[]] } });
  const followed = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  const followId = String(followed.body["id"]);

  const notArray = await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, { labels: "bug" });
  assert.equal(notArray.status, 400);
  assert.equal(notArray.body["error"], "labels_required");

  const notStrings = await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, { labels: [1] });
  assert.equal(notStrings.status, 400);

  const tooMany = await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, {
    labels: Array.from({ length: MAX_FILTER_LABELS + 1 }, (_, index) => `label-${index}`),
  });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.body["error"], "too_many_labels");

  const tooLong = await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, {
    labels: ["x".repeat(65)],
  });
  assert.equal(tooLong.status, 400);

  // Duplicates are one label, whichever case they are written in.
  const dupes = await call(handle, A, "PUT", `/api/v1/followed/${followId}/labels`, {
    labels: ["Bug", "bug", " bug ", ""],
  });
  assert.equal(dupes.status, 200);
  assert.deepEqual(dupes.body["labels"], ["Bug"]);
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Dropped (A35) and failed (A36)                                               */
/* --------------------------------------------------------------------------- */

test("A35: a repository GitHub stops answering for is dropped with a visible reason, and its issues go", async () => {
  const handle = await world();
  const repo: RepoSpec = { id: 5001, pages: [[issue(1, "An issue")]] };
  const fake = fakeGithub({ "acme/rocket": repo });
  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  assert.equal((await view(handle)).issues.length, 1);

  // GitHub now answers 404: the repository is gone, or it is not public any more.
  repo.issuesStatus = 404;
  handle.raw
    .prepare("UPDATE followed_repos SET refreshed_at = '2026-12-01T00:00:00Z'")
    .run();
  const result = await withGithub(fake, () => refreshFollowedForMember(m3Env(handle) as Env, A, { token: A_TOKEN, now: "2026-12-13T10:00:00Z" }));
  assert.equal(result?.outcome, "dropped");

  const read = await view(handle);
  assert.deepEqual(read.repos, [], "a dropped repository was still listed among the followed ones");
  assert.deepEqual(read.dropped.map((entry) => entry.full_name), ["acme/rocket"]);
  assert.match(String(read.dropped[0]?.reason), /404/);
  assert.equal(read.issues.length, 0, "the dropped repository's issues were still listed");
  const stored = handle.raw.prepare("SELECT COUNT(*) AS n FROM followed_issues").get() as { n: number };
  assert.equal(Number(stored.n), 0, "the dropped repository's cached issues were kept");
  handle.close();
});

test("A36: a failed fetch is recorded, the last complete set stays, and it is never an empty list", async () => {
  const handle = await world();
  const repo: RepoSpec = { id: 5001, pages: [[issue(1, "An issue"), issue(2, "Another issue")]] };
  const fake = fakeGithub({ "acme/rocket": repo });
  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));

  repo.issuesStatus = 500;
  handle.raw.prepare("UPDATE followed_repos SET refreshed_at = '2026-12-01T00:00:00Z'").run();
  const result = await withGithub(fake, () => refreshFollowedForMember(m3Env(handle) as Env, A, { token: A_TOKEN, now: "2026-12-13T10:00:00Z" }));
  assert.equal(result?.outcome, "failed");
  assert.match(String(result?.reason), /500|synthetic/, `reason was "${result?.reason}"`);

  const read = await view(handle);
  assert.equal(read.issues.length, 2, "a failed refresh emptied the list");
  assert.equal(read.repos[0]?.outcome, "failed");
  assert.match(String(read.repos[0]?.note), /^Could not be refreshed:/);
  handle.close();
});

test("A36: before a complete refresh there is no list and no invented count, only the reason", async () => {
  const handle = await world();
  const fake = fakeGithub({ "acme/rocket": { id: 5001, issuesStatus: 500 } });
  const answer = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  assert.equal(answer.status, 201);
  assert.equal(answer.body["outcome"], "failed");

  const read = await view(handle);
  assert.deepEqual(read.issues, []);
  assert.equal(read.repos[0]?.counts_display, "Not counted yet");
  assert.match(String(read.repos[0]?.note), /^Could not be refreshed:/);
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Paging, and once a day ("paged fully, spread across ticks")                  */
/* --------------------------------------------------------------------------- */

test("paged fully: a repository bigger than one visit is read over pages, and the set is whole", async () => {
  const handle = await world();
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => issue(from + index, `Issue ${from + index}`));
  // 450 open issues: five pages, two more than the follow's own three calls can read.
  const fake = fakeGithub({
    "acme/rocket": { id: 5001, pages: [page(1, 100), page(101, 100), page(201, 100), page(301, 100), page(401, 50)] },
  });

  const followed = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  assert.equal(followed.status, 201);
  assert.equal(followed.body["outcome"], "paging", "the follow claimed a complete read of a half-read set");
  const afterFollow = await view(handle);
  assert.deepEqual(afterFollow.issues, [], "a half-read set was published");
  assert.equal(afterFollow.repos[0]?.counts_display, "Not counted yet");

  // The next visit continues from where the last one stopped, and finishes the set.
  const state = handle.raw.prepare("SELECT refreshing, refresh_page FROM followed_repos").get() as {
    refreshing: number;
    refresh_page: number;
  };
  assert.equal(Number(state.refreshing), 1);
  assert.equal(Number(state.refresh_page), 4);

  handle.raw.prepare("UPDATE followed_repos SET refreshed_at = '2026-12-01T00:00:00Z'").run();
  const done = await withGithub(fake, () => refreshFollowedForMember(m3Env(handle) as Env, A, { token: A_TOKEN, now: "2026-12-13T10:00:00Z" }));
  assert.equal(done?.outcome, "ok");

  const read = await view(handle);
  assert.equal(read.repos[0]?.open, 450, "the whole set was not counted");
  // The page caps what it lists at 300 and says so; the count is the real one.
  assert.equal(read.issues.length, 300, "the list was not capped at the stated maximum");
  assert.equal(
    Number((handle.raw.prepare("SELECT COUNT(*) AS n FROM followed_issues").get() as { n: number }).n),
    450,
    "the whole set was not stored",
  );
  const numbered = new Set(
    (handle.raw.prepare("SELECT number FROM followed_issues").all() as { number: number }[]).map((row) => row.number),
  );
  assert.ok(numbered.has(1) && numbered.has(450), "the set is missing its ends");
  handle.close();
});

test("once a day: a repository refreshed today is not fetched again, and one that has waited is", async () => {
  const handle = await world();
  const fake = fakeGithub({ "acme/rocket": { id: 5001, pages: [[issue(1, "An issue")]] } });
  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));

  const callsAfterFollow = fake.calls.length;
  assert.equal(await dueFollow(handle.db, A.id, "2026-12-13T10:00:00Z"), null, "a repository refreshed just now was due again");
  const nothing = await withGithub(fake, () => refreshFollowedForMember(m3Env(handle) as Env, A, { token: A_TOKEN, now: "2026-12-13T10:00:00Z" }));
  assert.equal(nothing, null);
  assert.equal(fake.calls.length, callsAfterFollow, "a call was spent on a repository that was not due");

  handle.raw
    .prepare("UPDATE followed_repos SET refreshed_at = '2026-12-11T09:00:00Z'")
    .run();
  const due = await dueFollow(handle.db, A.id, "2026-12-13T10:00:00Z");
  assert.equal(due?.owner, "acme", "a repository that had waited two days was not due");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Two members, one repository (A37)                                            */
/* --------------------------------------------------------------------------- */

test("A37: two members follow the same repository, and one member's failure is not the other's list", async () => {
  const handle = await world([
    { member: A, token: A_TOKEN },
    { member: B, token: B_TOKEN },
  ]);
  const repo: RepoSpec = { id: 5001, pages: [[issue(1, "An issue"), issue(2, "Another issue")]] };
  const fake = fakeGithub({ "acme/rocket": repo });

  const followedA = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  const followedB = await withGithub(fake, () => call(handle, B, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  assert.notEqual(followedA.body["id"], followedB.body["id"], "two members shared one follow row");

  // A's next refresh fails; B's set is untouched and B never sees A's rows.
  repo.issuesStatus = 500;
  handle.raw.prepare("UPDATE followed_repos SET refreshed_at = '2026-12-01T00:00:00Z' WHERE user_id = ?").run(A.id);
  const failed = await withGithub(fake, () => refreshFollowedForMember(m3Env(handle) as Env, A, { token: A_TOKEN, now: "2026-12-13T10:00:00Z" }));
  assert.equal(failed?.outcome, "failed");

  const aView = await view(handle, A);
  const bView = await view(handle, B);
  assert.equal(aView.issues.length, 2, "A's last complete set was emptied by A's own failure");
  assert.equal(aView.repos[0]?.outcome, "failed");
  assert.equal(bView.issues.length, 2, "B's list changed because A's refresh failed");
  assert.equal(bView.repos[0]?.outcome, "ok");
  assert.notEqual(aView.repos[0]?.id, bView.repos[0]?.id);

  // The tokens stayed each member's own: A's refresh never used B's credential.
  const aCalls = fake.calls.filter((entry) => entry.token === `Bearer ${A_TOKEN}`).length;
  const bCalls = fake.calls.filter((entry) => entry.token === `Bearer ${B_TOKEN}`).length;
  assert.ok(aCalls > 0 && bCalls > 0, "one member's follow was resolved with the other's token");

  // Unfollowing is one member's own: B's row survives A's removal.
  const removed = await call(handle, A, "DELETE", `/api/v1/followed?id=${String(followedA.body["id"])}`);
  assert.equal(removed.status, 200);
  assert.equal((await view(handle, A)).repos.length, 0);
  assert.equal((await view(handle, B)).repos.length, 1, "A's unfollow removed B's repository");
  assert.equal((await view(handle, B)).issues.length, 2, "A's unfollow cleared B's cached issues");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Nothing about a followed repository reaches a pod (D22)                      */
/* --------------------------------------------------------------------------- */

test("a followed repository appears on no pod page: not its issues, not a count, not its name", async () => {
  const handle = await world();
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-a', 'A pod', ?, 'CODE-A', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-a', ?, 'owner', '2026-12-01T00:00:00Z')")
    .run(A.id);
  handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-a', 1)").run(A.id);

  const fake = fakeGithub({ "acme/rocket": { id: 5001, pages: [[issue(1, "A followed issue", { labels: ["bug"] })]] } });
  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));

  const podReads = [
    "/api/v1/spaces/sp-a/repos",
    "/api/v1/spaces/sp-a/tasks",
    "/api/v1/spaces/sp-a/activity",
    "/api/v1/spaces/sp-a/metrics",
    "/api/v1/spaces/sp-a/leaderboard",
    "/api/v1/spaces/sp-a/rotation",
  ];
  for (const path of podReads) {
    const answer = await call(handle, A, "GET", path);
    assert.equal(answer.status, 200, `${path} answered ${answer.status}`);
    const text = JSON.stringify(answer.body);
    assert.doesNotMatch(text, /acme\/rocket/, `${path} named the followed repository`);
    assert.doesNotMatch(text, /A followed issue/, `${path} listed the followed repository's issue`);
  }
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Lifecycle: the rows go with the account (A15), unfollow takes its issues     */
/* --------------------------------------------------------------------------- */

test("A15: deleting the account takes the follows and the issues cached for them", async () => {
  const handle = await world([
    { member: A, token: A_TOKEN },
    { member: B, token: B_TOKEN },
  ]);
  const fake = fakeGithub({ "acme/rocket": { id: 5001, pages: [[issue(1, "An issue")]] } });
  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));

  const deleted = await call(handle, A, "DELETE", "/api/v1/me");
  assert.ok(deleted.status === 200 || deleted.status === 204, `DELETE /me answered ${deleted.status}`);
  for (const sql of [
    "SELECT COUNT(*) AS n FROM followed_repos WHERE user_id = 'u-a'",
    "SELECT COUNT(*) AS n FROM followed_issues",
  ]) {
    const row = handle.raw.prepare(sql).get() as { n: number };
    assert.equal(Number(row.n), 0, `a followed row survived the account delete: ${sql}`);
  }
  handle.close();
});

test("unfollowing takes the cached issues with it, and an unknown id is not found", async () => {
  const handle = await world();
  const fake = fakeGithub({ "acme/rocket": { id: 5001, pages: [[issue(1, "An issue")]] } });
  const followed = await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));
  const followId = String(followed.body["id"]);

  const unknown = await call(handle, A, "DELETE", "/api/v1/followed?id=does-not-exist");
  assert.equal(unknown.status, 404);

  const removed = await call(handle, A, "DELETE", `/api/v1/followed?id=${followId}`);
  assert.equal(removed.status, 200);
  const issues = handle.raw.prepare("SELECT COUNT(*) AS n FROM followed_issues").get() as { n: number };
  assert.equal(Number(issues.n), 0, "the cached issues outlived the follow");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* Hostile text                                                                 */
/* --------------------------------------------------------------------------- */

test("a hostile title is stored and returned as text, never as markup", async () => {
  const handle = await world();
  const hostile = '<script>alert("x")</script> & <img src=x onerror=alert(1)>';
  const fake = fakeGithub({ "acme/rocket": { id: 5001, pages: [[issue(7, hostile, { labels: ['<b>"bold"</b>'] })]] } });
  await withGithub(fake, () => call(handle, A, "POST", "/api/v1/followed", { repo: "acme/rocket" }));

  const read = await view(handle);
  assert.equal(read.issues[0]?.title, hostile, "the title was altered on the way through");
  assert.deepEqual(read.issues[0]?.labels, ['<b>"bold"</b>']);
  // The interface renders text nodes only (public/app/dom.js), and the browser run checks that
  // nothing on the page executed. Here the contract is that the API hands back plain text.
  assert.doesNotMatch(JSON.stringify(read), /\\u003cscript/, "the API escaped the title into something else");
  handle.close();
});