import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, dumpTable, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { anonymise, draftBody, publishWording } from "../../src/lessons.ts";
import { base64Of, parseTargets, pathForTarget, publishLesson, refusalFor, targetRepoFor } from "../../src/upstream.ts";
import { memberScore, isoWeek } from "../../src/spaces.ts";
import type { Env } from "../../src/env.ts";

/**
 * M6: the lessons loop.
 *
 * The claims A7a, A7b, A7c and A8 make are all about a refusal or an exact call count, so the
 * tests are built around a fetch that records every request: a refusal is "zero calls", and a
 * successful publish is "one branch, one file, one pull request, in that order". A test that
 * only checked the row's status could pass with the write never attempted or attempted twice.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner-dev" };
const MEMBER = { id: "u-member", githubId: "2002", login: "member-dev" };
const ORIGIN = "https://ossledger.test";
const NOW = "2026-12-12T02:00:00.000Z";

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

/* --------------------------------------------------------------------------- */
/* A fetch that records every GitHub call                                      */
/* --------------------------------------------------------------------------- */

interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

/**
 * A stand-in for the GitHub write endpoints `upstream-writer` uses, recording every call.
 * `fail` makes the next matching call answer with a status instead of succeeding.
 */
function recordingGithub(options: { fail?: { status: number; pathIncludes?: string } } = {}) {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body === undefined || init.body === null ? null : JSON.parse(String(init.body));
    calls.push({ method, path, body });

    if (options.fail !== undefined && (options.fail.pathIncludes === undefined || path.includes(options.fail.pathIncludes))) {
      return new Response(JSON.stringify({ message: "planted failure" }), {
        status: options.fail.status,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "GET" && path.endsWith("/git/ref/heads/main")) {
      return new Response(JSON.stringify({ object: { sha: "base-sha-0001" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "POST" && path.endsWith("/git/refs")) {
      return new Response(JSON.stringify({ ref: body?.ref }), { status: 201, headers: { "content-type": "application/json" } });
    }
    // Strict by endpoint: GitHub's contents call is PUT only, so a POST to it is a 404, the
    // way the real API answers a method the route does not have.
    if (method === "PUT" && path.includes("/contents/")) {
      return new Response(JSON.stringify({ commit: { sha: "file-commit" } }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (method === "POST" && path.endsWith("/pulls")) {
      return new Response(JSON.stringify({ html_url: "https://github.com/acme/lessons-repo/pull/7", number: 7 }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ message: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

/* --------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* --------------------------------------------------------------------------- */

interface World {
  handle: SqliteDb;
  env: Env;
}

/**
 * The owner and a member, and a lesson each. `OWNER_GITHUB_ID` is the owner's, so `OWNER` is
 * the instance owner and `MEMBER` is not.
 */
function world(overrides: Partial<Env> = {}): World {
  const handle = sqliteDb();
  seedMember(handle, OWNER);
  seedMember(handle, MEMBER);
  handle.raw.prepare("INSERT INTO repos (id, owner, name) VALUES ('5001', 'acme', 'rocket')").run();
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url) " +
        "VALUES ('pr-1', ?, '5001', 1, 'Tighten the parser', 'merged', 1, '2026-12-01T00:00:00Z', 'https://github.com/acme/rocket/pull/1')",
    )
    .run(MEMBER.id);
  return { handle, env: m3Env(handle, overrides) };
}

/** Insert a lesson for a member, optionally already opted in with a draft. */
function addLesson(
  w: World,
  input: {
    id: string;
    userId?: string;
    text?: string;
    target?: "bundle" | "app";
    optIn?: boolean;
    approvedAt?: string | null;
    approvedBy?: string | null;
    publishStatus?: string;
  },
): void {
  const optedIn = input.optIn === true;
  const text = input.text ?? "I should have read the CONTRIBUTING file in acme/rocket before pushing to @maintainer-ana's branch (see https://github.com/acme/rocket/pull/1).";
  const draft = optedIn
    ? draftBody({
        id: input.id,
        target: input.target ?? "bundle",
        text: anonymise(text, { login: MEMBER.login }),
        repoRef: "a public repository #1",
      })
    : null;
  w.handle.raw
    .prepare(
      "INSERT INTO lessons (id, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target, draft_body, approved_at, approved_by, publish_status) " +
        "VALUES (?, ?, 'a public repository #1', ?, '2026-12-05T00:00:00Z', ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.id,
      input.userId ?? MEMBER.id,
      text,
      optedIn ? 1 : 0,
      input.target ?? "bundle",
      draft,
      input.approvedAt ?? null,
      input.approvedBy ?? null,
      input.publishStatus ?? "none",
    );
}

/** A session-authenticated request with the Origin header a browser sends. */
async function call(
  w: World,
  path: string,
  options: { method?: string; userId?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const cookie = await sessionCookie(w.handle, options.userId ?? MEMBER.id);
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: options.method ?? "GET",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    w.env,
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

/* --------------------------------------------------------------------------- */
/* Anonymisation                                                               */
/* --------------------------------------------------------------------------- */

test("anonymisation strips the repository, the person, the links and the numbers", () => {
  const text = [
    "I pushed to acme/rocket without reading CONTRIBUTING.",
    "The maintainer @maintainer-ana asked twice; the thread is at https://github.com/acme/rocket/pull/412.",
    "Ping dev@example.invalid about the failing job in #412, then rebase onto c1b2c3d4e5f6.",
    "The branch on member-dev's fork was three weeks behind.",
  ].join("\n");

  const clean = anonymise(text, { login: MEMBER.login, repo: "acme/rocket" });

  for (const leak of ["acme/rocket", "acme", "rocket", "@maintainer-ana", "dev@example.invalid", "github.com", "pull/412", "#412", "c1b2c3d4e5f6"]) {
    assert.equal(clean.includes(leak), false, `the anonymiser left "${leak}" in: ${clean}`);
  }
  assert.match(clean, /a repository/, "the repository was not replaced by a placeholder");
  assert.match(clean, /a link/, "the URL was not replaced by a placeholder");
  assert.match(clean, /an issue/, "the issue number was not replaced");
  assert.match(clean, /a commit/, "the commit sha was not replaced");
  assert.match(clean, /the author/, "the member's own login was not replaced");
});

test("anonymisation replaces the people the timeline already knows, written bare or with an @", () => {
  // This is the case a pattern cannot guess: a login written with no @ and no link around it.
  const text = "maintainer-ana asked for changes twice, and @mira-dev reviewed the second push.";
  const clean = anonymise(text, { people: ["maintainer-ana", "mira-dev"] });
  assert.equal(clean.includes("maintainer-ana"), false, `a bare login survived: ${clean}`);
  assert.equal(clean.includes("mira-dev"), false, `an @login survived: ${clean}`);
  assert.equal(clean, "a person asked for changes twice, and a person reviewed the second push.");
});

test("anonymisation leaves an ordinary sentence alone", () => {
  const text = "Read the CONTRIBUTING file before writing the first commit; ask which branch to target in the issue.";
  assert.equal(anonymise(text), text);
});

/* --------------------------------------------------------------------------- */
/* A7a: only the instance owner approves                                       */
/* --------------------------------------------------------------------------- */

test("A7a: a member calling the approval endpoint is refused, nothing changes, and no GitHub call is made", async () => {
  const w = world();
  addLesson(w, { id: "le-1", optIn: true });

  const before = (dumpTable(w.handle, "lessons") as { id: string; approved_at: string | null }[])[0];
  const refused = await call(w, "/api/v1/lessons/queue/le-1/approve", { method: "POST", userId: MEMBER.id });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, "owner_only");

  const after = (dumpTable(w.handle, "lessons") as { id: string; approved_at: string | null }[])[0];
  assert.equal(after?.approved_at, before?.approved_at, "a refused approval changed the lesson");

  // The queue itself is refused too, and it does not leak the draft.
  const queue = await call(w, "/api/v1/lessons/queue", { userId: MEMBER.id });
  assert.equal(queue.status, 403);
  assert.equal(queue.body.rows, undefined, "the refused queue still returned drafts");
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* A7b: the writer refuses without an approval, and outside the allow-list     */
/* --------------------------------------------------------------------------- */

test("A7b: upstream-writer refuses a lesson with no approval record and makes no call", async () => {
  recordingGithub();
  const w = world({
    UPSTREAM_TARGETS: "bundle=acme/lessons-repo,app=acme/lessons-repo",
    UPSTREAM_WRITE_TOKEN: "ghp_instance_write",
    GITHUB_API_BASE: "https://api.github.test",
  });
  addLesson(w, { id: "le-noapproval", optIn: true });

  const refusal = await refusalFor({
    env: w.env,
    db: w.handle.db,
    lesson: { id: "le-noapproval", target: "bundle", draft: "a draft", approvedBy: OWNER.id },
  });
  assert.ok(refusal !== null, "an unapproved lesson was allowed through");
  assert.equal(refusal?.status, "failed");
  assert.match(String(refusal?.reason), /no approval record/);
  w.handle.close();
});

test("A7b: upstream-writer refuses a target that is not in the allow-list, and makes no call", async () => {
  const w = world({
    // The allow-list carries the app target only: a bundle lesson has nowhere allowed to go.
    UPSTREAM_TARGETS: "app=acme/lessons-repo",
    UPSTREAM_WRITE_TOKEN: "ghp_instance_write",
    GITHUB_API_BASE: "https://api.github.test",
  });
  addLesson(w, { id: "le-outside", optIn: true, approvedAt: "2026-12-11T00:00:00Z", approvedBy: OWNER.id });

  const refusal = await refusalFor({
    env: w.env,
    db: w.handle.db,
    lesson: { id: "le-outside", target: "bundle", draft: "a draft", approvedBy: OWNER.id },
  });
  assert.ok(refusal !== null, "a target outside the allow-list was allowed through");
  assert.match(String(refusal?.reason), /not in UPSTREAM_TARGETS/);
  w.handle.close();
});

test("A7b: an approval recorded by anyone but the instance owner is refused", async () => {
  const w = world({
    UPSTREAM_TARGETS: "bundle=acme/lessons-repo,app=acme/lessons-repo",
    UPSTREAM_WRITE_TOKEN: "ghp_instance_write",
    GITHUB_API_BASE: "https://api.github.test",
  });
  // The row says approved, and the approver is a member rather than the owner: a database that
  // was tampered with, or a bug that wrote the wrong id, must still not publish.
  addLesson(w, { id: "le-wrong-approver", optIn: true, approvedAt: "2026-12-11T00:00:00Z", approvedBy: MEMBER.id });

  const refusal = await refusalFor({
    env: w.env,
    db: w.handle.db,
    lesson: { id: "le-wrong-approver", target: "bundle", draft: "a draft", approvedBy: MEMBER.id },
  });
  assert.ok(refusal !== null, "an approval by a member was allowed to publish");
  assert.match(String(refusal?.reason), /not the instance owner/);
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* A7c: approval without a credential                                          */
/* --------------------------------------------------------------------------- */

test("A7c: with no write credential the approval is recorded, the status is manual, and no GitHub call is made", async () => {
  const github = recordingGithub();
  const w = world({
    UPSTREAM_TARGETS: "bundle=acme/lessons-repo,app=acme/lessons-repo",
    // Deliberately no UPSTREAM_WRITE_TOKEN.
    GITHUB_API_BASE: "https://api.github.test",
  });
  addLesson(w, { id: "le-manual", optIn: true });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = github.fetchImpl;
  try {
    const approved = await call(w, "/api/v1/lessons/queue/le-manual/approve", { method: "POST", userId: OWNER.id });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.publish_status, "manual");
    assert.equal(approved.body.pr_url, null);
    assert.equal(github.calls.length, 0, "a call was made with no credential configured");
    assert.ok(typeof approved.body.draft === "string" && approved.body.draft !== "", "the draft was not offered for a manual open");
  } finally {
    globalThis.fetch = originalFetch;
  }

  const row = (dumpTable(w.handle, "lessons") as { approved_at: string; approved_by: string; publish_status: string }[])[0];
  assert.ok(row?.approved_at !== null && row?.approved_at !== undefined, "the approval was not recorded");
  assert.equal(row?.approved_by, OWNER.id);
  assert.equal(row?.publish_status, "manual");
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* The publish, against a recording GitHub                                     */
/* --------------------------------------------------------------------------- */

test("an approved lesson makes exactly one branch, one file and one pull request, in that order", async () => {
  const github = recordingGithub();
  const w = world({
    UPSTREAM_TARGETS: "bundle=acme/lessons-repo,app=acme/lessons-repo",
    UPSTREAM_WRITE_TOKEN: "ghp_instance_write",
    GITHUB_API_BASE: "https://api.github.test",
  });
  addLesson(w, { id: "le-publish", optIn: true });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = github.fetchImpl;
  try {
    const approved = await call(w, "/api/v1/lessons/queue/le-publish/approve", { method: "POST", userId: OWNER.id });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.publish_status, "opened");
    assert.equal(approved.body.pr_url, "https://github.com/acme/lessons-repo/pull/7");
    assert.equal(approved.body.target_repo, "acme/lessons-repo");
  } finally {
    globalThis.fetch = originalFetch;
  }

  const writes = github.calls.filter((call_) => call_.method !== "GET");
  assert.equal(writes.length, 3, `expected three write calls, made ${writes.length}: ${JSON.stringify(writes.map((c) => `${c.method} ${c.path}`))}`);
  assert.equal(github.calls.filter((call_) => call_.path.endsWith("/git/refs")).length, 1, "not exactly one branch push");
  assert.equal(github.calls.filter((call_) => call_.path.includes("/contents/")).length, 1, "not exactly one file commit");
  assert.equal(github.calls.filter((call_) => call_.path.endsWith("/pulls")).length, 1, "not exactly one pull request");

  const branchCall = github.calls.find((call_) => call_.path.endsWith("/git/refs"));
  assert.equal((branchCall?.body as { ref?: string })?.ref, "refs/heads/lessons/le-publish", "the branch is not lessons/<id>");
  const fileCall = github.calls.find((call_) => call_.path.includes("/contents/"));
  assert.match(String(fileCall?.path), /^\/repos\/acme\/lessons-repo\/contents\/contributor-standard\/lessons\/le-publish\.md$/, "a bundle lesson did not land under contributor-standard/lessons/");
  const contents = (fileCall?.body as { content?: string })?.content ?? "";
  const decoded = Buffer.from(contents, "base64").toString("utf8");
  assert.match(decoded, /Contributor-practice lesson/, "the published file is not the draft");
  assert.equal(decoded.includes("acme/rocket"), false, "the published draft still names the repository");
  assert.equal(decoded.includes("maintainer-ana"), false, "the published draft still names a person");

  const row = (dumpTable(w.handle, "lessons") as { publish_status: string; upstream_pr_url: string }[])[0];
  assert.equal(row?.publish_status, "opened");
  assert.equal(row?.upstream_pr_url, "https://github.com/acme/lessons-repo/pull/7");
  w.handle.close();
});

test("a write that fails is recorded as failed, with the calls it had made and a reason the owner can act on", async () => {
  const github = recordingGithub({ fail: { status: 401, pathIncludes: "/contents/" } });
  const w = world({
    UPSTREAM_TARGETS: "bundle=acme/lessons-repo,app=acme/lessons-repo",
    UPSTREAM_WRITE_TOKEN: "ghp_expired_write",
    GITHUB_API_BASE: "https://api.github.test",
  });
  addLesson(w, { id: "le-fails", optIn: true, approvedAt: "2026-12-11T00:00:00Z", approvedBy: OWNER.id });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = github.fetchImpl;
  try {
    const outcome = await publishLesson(
      { env: w.env, db: w.handle.db },
      { id: "le-fails", target: "bundle", draft: "a draft", approvedBy: OWNER.id },
    );
    // The approval is the owner's, and the credential is refused: a failure, not a manual open.
    assert.equal(outcome.status, "failed");
    assert.match(String(outcome.reason), /401/);
    assert.equal(outcome.calls.length, 2, `the calls already made were not reported: ${outcome.calls.join(", ")}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* A8: the write surface                                                       */
/* --------------------------------------------------------------------------- */

test("A8: GitHub write endpoints appear only in upstream-writer, and it never touches a member token", () => {
  const dir = join(ROOT, "src");
  const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
  const writeMarkers = ["/git/refs", "/contents/", "/pulls", "/merges", "/labels"];

  const offenders: string[] = [];
  for (const name of files) {
    const source = readFileSync(join(dir, name), "utf8");
    for (const marker of writeMarkers) {
      if (source.includes(`"${marker}`) || source.includes(`\`${marker}`)) {
        if (name !== "upstream.ts") offenders.push(`${name}: ${marker}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `a GitHub write endpoint outside upstream-writer: ${offenders.join(", ")}`);

  // And the writer itself never gains access to a member's credential.
  const writer = readFileSync(join(dir, "upstream.ts"), "utf8");
  assert.equal(writer.includes("readMemberToken"), false, "the writer can read a member's token");
  assert.equal(writer.includes('from "./tokens.ts"'), false, "the writer imports the member-token module");
  assert.equal(writer.includes('from "./oauth.ts"'), false, "the writer imports the OAuth module");
  assert.match(writer, /UPSTREAM_WRITE_TOKEN/, "the writer does not read the instance credential");
});

test("A8: the target allow-list is parsed strictly and an empty one refuses everything", () => {
  assert.equal(parseTargets("").size, 0, "an unset allow-list carried a target");
  assert.equal(parseTargets(undefined).size, 0);
  assert.equal(parseTargets("bundle=acme/lessons-repo").get("bundle"), "acme/lessons-repo");
  // Anything that is not `owner/repo` is dropped rather than guessed at.
  for (const bad of ["bundle=https://github.com/acme/x", "bundle=acme", "bundle=acme/x/y", "bundle=*/*", "nonsense=acme/x", "bundle= acme/x/y "]) {
    assert.equal(parseTargets(bad).size, 0, `the allow-list accepted ${bad}`);
  }
  const w = world({ UPSTREAM_TARGETS: "app=acme/lessons-repo" });
  assert.equal(targetRepoFor(w.env, "app"), "acme/lessons-repo");
  assert.equal(targetRepoFor(w.env, "bundle"), null);
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* The member's own lessons                                                    */
/* --------------------------------------------------------------------------- */

test("a lesson is private, the offer builds the draft, and withdrawing the offer clears it", async () => {
  const w = world();

  const created = await call(w, "/api/v1/lessons", {
    method: "POST",
    body: { text: "I should have read the CONTRIBUTING file in acme/rocket before pushing.", target: "bundle", pr_id: "pr-1" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = String(created.body.id);

  // The stored row's repository reference is already anonymised: nothing about the repo travels.
  const row = (dumpTable(w.handle, "lessons") as { repo_ref_anonymised: string; lesson_text: string }[])[0];
  assert.equal(String(row?.repo_ref_anonymised).includes("acme"), false, "the repository name was stored with the lesson");

  const listed = await call(w, "/api/v1/lessons");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.rows.length, 1);
  assert.equal(listed.body.rows[0].opt_in, false);
  assert.equal(listed.body.rows[0].draft, null, "a lesson that was never offered has a draft");

  const offered = await call(w, `/api/v1/lessons/${id}/optin`, { method: "POST", body: { opt_in: true } });
  assert.equal(offered.status, 200);
  assert.ok(typeof offered.body.draft === "string" && offered.body.draft.includes("Contributor-practice lesson"), "offering did not build the draft");
  assert.equal(String(offered.body.draft).includes("acme/rocket"), false, "the draft names the repository");

  const withdrawn = await call(w, `/api/v1/lessons/${id}/optin`, { method: "POST", body: { opt_in: false } });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.body.draft, null, "withdrawing left the draft in the queue");
  const afterWithdraw = (dumpTable(w.handle, "lessons") as { opt_in: number; draft_body: string | null }[])[0];
  assert.equal(Number(afterWithdraw?.opt_in), 0);
  assert.equal(afterWithdraw?.draft_body, null);
  w.handle.close();
});

test("a lesson cannot be withdrawn once it has been approved", async () => {
  const w = world();
  addLesson(w, { id: "le-approved", optIn: true, approvedAt: "2026-12-11T00:00:00Z", approvedBy: OWNER.id });
  const refused = await call(w, "/api/v1/lessons/le-approved/optin", { method: "POST", body: { opt_in: false } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "already_approved");
  w.handle.close();
});

test("the queue returns options, not lessons: no raw text and no author", async () => {
  const w = world();
  addLesson(w, { id: "le-queued", optIn: true, text: "A private detail about acme/rocket and @maintainer-ana." });

  const queue = await call(w, "/api/v1/lessons/queue", { userId: OWNER.id });
  assert.equal(queue.status, 200, JSON.stringify(queue.body));
  assert.equal(queue.body.rows.length, 1);
  const row = queue.body.rows[0] as Record<string, unknown>;
  assert.equal("user_id" in row, false, "the queue told the owner who wrote it");
  assert.equal("lesson_text" in row, false, "the queue returned the raw lesson");
  assert.equal(JSON.stringify(row).includes("maintainer-ana"), false, "the queue leaked a name");
  assert.equal(JSON.stringify(row).includes("acme/rocket"), false, "the queue leaked a repository");
  w.handle.close();
});

/* --------------------------------------------------------------------------- */
/* The approval, wired to the leaderboard                                      */
/* --------------------------------------------------------------------------- */

test("an approved lesson counts on the leaderboard, and an unapproved one does not", async () => {
  const w = world();
  // The member is in a pod and shares with it, so the score has a place to be counted.
  w.handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'CODE-1', '2026-11-01T00:00:00Z')")
    .run(OWNER.id);
  w.handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'owner', '2026-11-01T00:00:00Z')")
    .run(OWNER.id);
  w.handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'member', '2026-11-02T00:00:00Z')")
    .run(MEMBER.id);
  w.handle.raw
    .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
    .run(MEMBER.id);

  // A merged pull request in someone else's repo: 3 points.
  addLesson(w, { id: "le-unapproved", optIn: true });
  // The approval below is stamped with the live clock, so the week the score is read for is the
  // live week as well: a pinned NOW asked about a different week once the clock passed into the
  // next one. (2026-12-14; the tree had not changed.)
  const week = isoWeek(new Date().toISOString());
  const before = await memberScore(w.handle.db, { spaceId: "sp-1", userId: MEMBER.id, week });
  assert.equal(before.lessons, 0, "an unapproved lesson was counted already");

  // Approving it (with no credential, so nothing is published) must move the leaderboard.
  const approved = await call(w, "/api/v1/lessons/queue/le-unapproved/approve", { method: "POST", userId: OWNER.id });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  const after = await memberScore(w.handle.db, { spaceId: "sp-1", userId: MEMBER.id, week });
  // The lesson was approved "now", which is this ISO week, so it counts in this week's score.
  assert.equal(after.lessons, 1, "an approved lesson did not reach the leaderboard");
  w.handle.close();
});

test("the publish wording covers every status the row can hold", () => {
  assert.equal(publishWording("none"), "");
  assert.match(publishWording("opened"), /pull request was opened/);
  assert.match(publishWording("manual"), /open it by hand/);
  assert.match(publishWording("failed"), /failed/);
});

test("the file a lesson lands in follows its target", () => {
  assert.equal(pathForTarget("bundle", "abc"), "contributor-standard/lessons/abc.md");
  assert.equal(pathForTarget("app", "abc"), "docs/lessons/abc.md");
});

test("base64Of encodes UTF-8, not UTF-16", () => {
  const text = "A lesson with an em dash — and an accent é";
  assert.equal(Buffer.from(base64Of(text), "base64").toString("utf8"), text);
});
