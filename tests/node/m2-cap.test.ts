import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { FakeGitHub } from "./fake-github.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { runSyncChunk, SEARCH_RESULT_CAP, syncProgress, type Member } from "../../src/sync.ts";
import { MEMBER, NOW, applyTo } from "../../fixtures/metrics-fixture.ts";
import type { Env } from "../../src/env.ts";

/**
 * GitHub's search API serves at most 1,000 results for one query, whatever
 * `total_count` reports. The import stops there and the member is TOLD: a silent
 * truncation would show a dashboard that looks complete and quietly is not.
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };

function envFor(db: Parameters<typeof worker.fetch>[1]["DB"]): Env {
  return {
    DB: db,
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "http://fake.local",
    DEV_USER_GITHUB_ID: MEMBER.githubId,
    DEV_USER_LOGIN: MEMBER.login,
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
  };
}

test("a member past the search cap is imported up to it and told, not silently cut", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh);

  // total_count says 1,500; the search still only serves pages of its own fixture, and
  // the cap is decided by total_count, because that is what GitHub reports.
  gh.totalCount = 1500;

  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(1000),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  const result = await runSyncChunk({
    db: handle.db,
    github: client,
    member: MEMBER_ROW,
    now: () => NOW,
    queryBudget: 1000,
  });
  assert.equal(result.status, "ok");

  const progress = await syncProgress(handle.db, MEMBER_ROW);
  assert.equal(progress.capped, true, "the cap was not recorded on the sync status");
  assert.equal(progress.cap, SEARCH_RESULT_CAP);
  assert.equal(progress.total, 1500, "the reported total is not GitHub's total");

  // The dashboard is the place a member would notice, so the shell carries the notice
  // and the API supplies both numbers it needs.
  const api = await worker.fetch(new Request("https://ossledger.test/api/v1/sync"), envFor(handle.db));
  const body = (await api.json()) as { capped: boolean; cap: number; imported: number; total: number };
  assert.equal(body.capped, true);
  assert.equal(body.cap, 1000);
  assert.equal(body.imported, 8, "the fixture's PRs should still have been imported");
  assert.equal(body.total, 1500);

  // The dashboard is still the place a member notices, but the shell is a static document
  // in M2u: the notice is rendered by the client from these two fields. So the check is
  // that the API carries them and that the client has the wording for them.
  const chromeSource = readFileSync(
    fileURLToPath(new URL("../../public/app/chrome.js", import.meta.url).toString()),
    "utf8",
  );
  assert.match(chromeSource, /sync\.capped !== true/, "the interface never checks the cap");
  assert.match(chromeSource, /GitHub's search returns no more/, "the interface does not explain the cap");
  assert.match(chromeSource, /your most recent \$\{sync\.cap/, "the notice does not use the API's own cap");

  handle.close();
});

test("a member under the cap is not marked as capped", async () => {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);
  const gh = new FakeGitHub();
  applyTo(gh); // 8 PRs

  const client = createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(1000),
    fetchImpl: gh.fetch as unknown as typeof fetch,
    sleep: async () => {},
  });
  await runSyncChunk({ db: handle.db, github: client, member: MEMBER_ROW, now: () => NOW, queryBudget: 1000 });

  const progress = await syncProgress(handle.db, MEMBER_ROW);
  assert.equal(progress.capped, false);
  assert.equal(progress.total, 8);
  handle.close();
});
