import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { seedPod, seedRocketRepo } from "./pod-seed.ts";
import { LABEL_POINTS } from "../../src/credits.ts";
import type { Env } from "../../src/env.ts";

/**
 * FIX-PAGES FP-3 (audit bug B3): Find work never showed a task's points or its "done when" line.
 *
 * The route already answers both, and the number comes from the server's own `taskPoints` - the
 * function credits use - so the browser never recomputes it. These tests hold the route's answer
 * for the three kinds of task (a points label, the owner's number, none at all) and hold the page
 * to reading it: the points and where they came from, the done-when line when there is one, and a
 * sort by points.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const PAGE = readFileSync(join(ROOT, "public", "app", "pages", "work.js"), "utf8");
const A = { id: "u-a", githubId: "1001", login: "fixture-dev" };
const ORIGIN = "https://ossledger.test";

function world(): { handle: SqliteDb; env: Env } {
  const handle = sqliteDb();
  seedMember(handle, A);
  seedPod(handle, [A]);
  seedRocketRepo(handle);
  handle.raw
    .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES ('sp-1', 'r-acme', ?, '2026-12-01T00:00:00Z')")
    .run(A.id);
  const issue = handle.raw.prepare(
    "INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at, points, done_when) VALUES ('r-acme', ?, ?, ?, ?, '2026-12-10T00:00:00Z', ?, ?)",
  );
  // A labelled task: its points come from the label map.
  issue.run(1, "Tighten the parser error path", '["size/l"]', "https://github.com/acme/rocket/issues/1", null, "The retry loop stops after three attempts.");
  // An owner-set task: the number is the repo owner's.
  issue.run(2, "Document the retry budget", '["documentation"]', "https://github.com/acme/rocket/issues/2", 5, null);
  // A task with no points at all.
  issue.run(3, "Tidy the changelog", "[]", "https://github.com/acme/rocket/issues/3", null, null);
  return { handle, env: m3Env(handle) };
}

async function call(w: { handle: SqliteDb; env: Env }, path: string): Promise<{ status: number; body: any }> {
  const cookie = await sessionCookie(w.handle, A.id);
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie, origin: ORIGIN } }), w.env);
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

test("FP-3: the tasks route returns points and their source for a labelled, an owner-set and an unpointed task", async () => {
  const w = world();
  const read = await call(w, "/api/v1/spaces/sp-1/tasks");
  assert.equal(read.status, 200);
  const tasks = read.body.tasks as {
    issue_number: number;
    points: number | null;
    points_source: string;
    points_display: string;
    done_when: string | null;
  }[];
  const byNumber = new Map(tasks.map((task) => [task.issue_number, task]));

  const labelled = byNumber.get(1);
  assert.equal(labelled?.points, LABEL_POINTS["size/l"], "a labelled task did not take its points from the label map");
  assert.equal(labelled?.points_source, "label", "a labelled task did not say its points came from a label");
  assert.equal(labelled?.points_display, `${LABEL_POINTS["size/l"]} points`);
  assert.equal(labelled?.done_when, "The retry loop stops after three attempts.", "the done-when line is missing from the route");

  const owned = byNumber.get(2);
  assert.equal(owned?.points, 5);
  assert.equal(owned?.points_source, "owner", "an owner-set task did not say its points came from the owner");
  assert.equal(owned?.done_when, null);

  const none = byNumber.get(3);
  assert.equal(none?.points, null, "a task with no points was given some");
  assert.equal(none?.points_source, "none");
  assert.equal(none?.points_display, "No points", "a task with no points does not say so plainly");
  w.handle.close();
});

test("FP-3: the page shows the points, where they come from, the done-when line and a points sort", () => {
  assert.match(PAGE, /task\.points_display/, "Find work never shows the task's points");
  assert.match(PAGE, /task\.points_source/, "Find work never says where the points came from");
  assert.match(PAGE, /task\.done_when/, "Find work never shows the done-when line");
  assert.match(PAGE, /from a points label/, "the page does not name the label as the source of its points");
  assert.match(PAGE, /set by the pod owner/, "the page does not name the owner as the source of its points");
  assert.match(PAGE, /Points, high to low/, "Find work cannot be sorted by points");
  // The number is the server's: the browser must not carry the label map or another points rule.
  assert.ok(
    !/taskPoints|LABEL_POINTS|size\/xl|good first issue|breaking change/.test(PAGE),
    "the page computes a task's points itself instead of reading the server's number",
  );
});
