import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import { createGithubClient, newBudget } from "../../src/github.ts";
import { runSyncChunk, syncProgress, type Member, type SyncChunkResult } from "../../src/sync.ts";
import { syncView } from "../../src/dashboard.ts";
import { MEMBER, NOW } from "../../fixtures/metrics-fixture.ts";

/**
 * A 271-pull-request account, synced chunk by chunk at 10 GitHub calls a chunk.
 *
 * This is the shape the eight-PR fixture could not show, reproduced from a real run: the
 * import finished (271 of 271) and read history for 27 pull requests, then the detail
 * phase stopped making progress - 244 stayed without history across 38 further chunks,
 * each stored as status 'failed' with "github call budget exhausted after 10 calls", so
 * the dashboard said the last sync failed when nothing had, and Overview showed 0 "In
 * your own repos" for an account with about 30.
 *
 * The cause, proved by the first test here: the detail queue was `final_synced_at IS
 * NULL`, and the UPDATE only set that column for CLOSED or MERGED pull requests
 * (`CASE WHEN ? = 1 THEN ? ELSE NULL`). An open pull request was read, and then
 * immediately put back in the queue, for ever - so the queue could not empty, every
 * chunk re-read the same open rows and inserted nothing, and `awaiting_detail` never
 * fell. The 27 that *were* read were the closed and merged ones.
 *
 * The numbers here are the reviewer's: 271 pull requests, 10 calls a chunk.
 */

const MEMBER_ROW: Member = { id: MEMBER.id, githubId: MEMBER.githubId, login: MEMBER.login };
const PRS_TOTAL = 271;
const REPOS = 20;
const CALLS_PER_CHUNK = 10;
/** Closed/merged in the mix, so the queue has both kinds of row. */
const FINISHED_EVERY = 9;

/**
 * @param {number} prs
 * @param {number} repos
 */
function bigAccount(prs: number, repos: number): FakeGitHub {
  const gh = new FakeGitHub();
  for (let r = 0; r < repos; r += 1) {
    gh.repos.set(`acme/repo-${r}`, { id: 9000 + r, full_name: `acme/repo-${r}`, language: "Rust" });
  }

  const items: Record<string, unknown>[] = [];
  for (let i = 0; i < prs; i += 1) {
    const repo = i % repos;
    const finished = i % FINISHED_EVERY === 0;
    items.push({
      id: 700000 + i,
      number: i + 1,
      title: `PR ${i + 1}`,
      state: finished ? "closed" : "open",
      html_url: `https://github.com/acme/repo-${repo}/pull/${i + 1}`,
      created_at: "2026-11-01T00:00:00Z",
      draft: false,
      repository_url: `https://api.github.com/repos/acme/repo-${repo}`,
      user: { id: Number(MEMBER.githubId), login: MEMBER.login, type: "User" },
      pull_request: { merged_at: null, base: { ref: "main" } },
    });
    gh.timelines.set(`acme/repo-${repo}#${i + 1}`, [
      [
        {
          id: 800000 + i,
          event: "commented",
          actor: { login: "maint", id: 7, type: "User" },
          created_at: "2026-11-02T00:00:00Z",
        },
      ],
    ]);
  }

  gh.totalCount = prs;
  // Three search pages: 100, 100, 71 - the shape a 271-PR account really has.
  gh.searchPages = [items.slice(0, 100), items.slice(100, 200), items.slice(200)];
  return gh;
}

function clientFor(gh: FakeGitHub) {
  return createGithubClient({
    base: "http://fake.local",
    token: "x",
    budget: newBudget(CALLS_PER_CHUNK),
    fetchImpl: gh.fetch,
    sleep: async () => {},
  });
}

interface ChunkRecord {
  result: SyncChunkResult;
  pending: number;
  discoveryComplete: boolean;
}

/**
 * Run chunks until the queue is empty, the way a cron tick would: a fresh call budget per
 * chunk, and no chunk allowed to throw.
 * @param {number} maxChunks
 */
async function drain(gh: FakeGitHub, maxChunks: number) {
  const handle = sqliteDb();
  seedMember(handle, MEMBER_ROW);

  const chunks: ChunkRecord[] = [];
  for (let round = 0; round < maxChunks; round += 1) {
    const result = await runSyncChunk({
      db: handle.db,
      github: clientFor(gh),
      member: MEMBER_ROW,
      now: () => NOW,
    });
    const progress = await syncProgress(handle.db, MEMBER_ROW);
    chunks.push({ result, pending: progress.awaiting_detail, discoveryComplete: progress.discovery_complete });
    if (progress.discovery_complete && progress.awaiting_detail === 0) break;
  }

  return { handle, chunks };
}

test("a 271-pull-request account finishes its history and the queue empties", async () => {
  const gh = bigAccount(PRS_TOTAL, REPOS);
  const { handle, chunks } = await drain(gh, 80);
  const progress = await syncProgress(handle.db, MEMBER_ROW);

  const imported = chunks.findIndex((chunk) => chunk.result.progress.imported === PRS_TOTAL);
  const firstDetail = chunks.findIndex((chunk) => chunk.result.inserted.events > 0);
  const detailChunks = chunks.filter((chunk) => chunk.result.inserted.events > 0).length;

  console.log(
    `chunks to finish: ${chunks.length} (import complete at chunk ${imported + 1}, ` +
      `first history read at chunk ${firstDetail + 1}, ${detailChunks} chunks read history)`,
  );

  assert.equal(progress.imported, PRS_TOTAL, "not every pull request was imported");
  assert.equal(progress.awaiting_detail, 0, `${progress.awaiting_detail} pull requests never got their history`);
  assert.ok(detailChunks >= 25, `only ${detailChunks} chunks read any history at all`);
  assert.ok(chunks.some((chunk) => chunk.result.passComplete), "no chunk ever completed a detail pass");

  // The account is not a one-chunk job, and it is not a hundred-chunk job either: with ten
  // calls a chunk and one call a pull request, 271 pull requests plus three search pages
  // is about thirty chunks. This is the figure the report quotes.
  assert.ok(chunks.length >= 25 && chunks.length <= 45, `${chunks.length} chunks is not the expected shape`);

  handle.close();
});

test("no chunk after the import stalls: every one either reads history or has nothing left to do", async () => {
  const gh = bigAccount(PRS_TOTAL, REPOS);
  const { handle, chunks } = await drain(gh, 80);
  handle.close();

  const firstImportDone = chunks.findIndex((chunk) => chunk.result.progress.imported === PRS_TOTAL);
  assert.ok(firstImportDone >= 0, "the import never completed");

  const stalled = chunks
    .slice(firstImportDone)
    .map((chunk, index) => ({ chunk, index: index + firstImportDone }))
    .filter(({ chunk }) => chunk.result.githubCalls >= CALLS_PER_CHUNK && chunk.result.inserted.events === 0);

  assert.deepEqual(
    stalled.map(({ index }) => index + 1),
    [],
    "these chunks spent the whole call budget and read no history at all - the stall",
  );
});

test("a chunk that stops on its budget is stored as a normal stop, not a failure", async () => {
  const gh = bigAccount(PRS_TOTAL, REPOS);
  const { handle, chunks } = await drain(gh, 80);

  const runs = (
    await handle.db
      .prepare("SELECT status, error FROM sync_runs ORDER BY started_at, id")
      .all<{ status: string; error: string | null }>()
  ).results;

  const budgetStops = chunks.filter((chunk) => chunk.result.status === "budget_exhausted").length;
  assert.ok(budgetStops > 5, "the fixture did not produce budget stops to check");

  assert.deepEqual(
    [...new Set(runs.map((run) => run.status))],
    ["ok"],
    "a budget stop was stored as a failed run",
  );
  assert.deepEqual(
    runs.filter((run) => run.error !== null).map((run) => run.error),
    [],
    "a budget stop was stored with an error message",
  );

  // And the page: the sync view must not put a failure banner up for a normal stop.
  const view = syncView(await syncProgress(handle.db, MEMBER_ROW));
  assert.equal(view.failed, false, "the sync view reported a failure after a budget stop");
  assert.equal(view.banner, null, "the sync view showed a banner after a budget stop");
  assert.equal(view.state, "ok", `the sync view said ${view.state}`);

  handle.close();
});

test("the re-scan keeps running after the queue is empty", async () => {
  const gh = bigAccount(PRS_TOTAL, REPOS);
  const { handle } = await drain(gh, 80);
  const searchesBefore = gh.calls.filter((url) => url.includes("/search/issues")).length;

  // Two more chunks on a finished account: discovery re-scans, nothing new to read.
  for (let round = 0; round < 2; round += 1) {
    const result = await runSyncChunk({
      db: handle.db,
      github: clientFor(gh),
      member: MEMBER_ROW,
      now: () => NOW,
    });
    assert.equal(result.status === "ok" || result.status === "budget_exhausted", true, `chunk reported ${result.status}`);
  }
  const searchesAfter = gh.calls.filter((url) => url.includes("/search/issues")).length;
  assert.ok(searchesAfter > searchesBefore, "the change-detecting re-scan stopped running");

  // A finished pass re-reads the OPEN pull requests (a comment may have arrived) and not
  // the closed ones.
  const progress = await syncProgress(handle.db, MEMBER_ROW);
  assert.equal(progress.awaiting_detail, 0, "finished work went back into the never-read queue");
  handle.close();
});
