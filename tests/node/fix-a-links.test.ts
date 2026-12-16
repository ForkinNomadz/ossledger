import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";

/**
 * A11: the pod Activity page's "See all N" link opens exactly the list it names.
 *
 * It said "See all 12" for a pod member and pointed at `#/prs/needs` - the *caller's* own
 * "Needs you" queue, in a different page, about a different person. A member following it landed
 * on their own pull requests and had no way to know the page had changed subject.
 *
 * The link now opens that member's whole open list on the pod's own activity page, and the API
 * serves it: `?member=<login>`.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };
const B = { id: "u-b", githubId: "3003", login: "beta" };

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

function fixture(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A, B]) seedMember(handle, member);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  for (const [userId, at] of [
    [OWNER.id, "2026-12-01T00:00:00Z"],
    [A.id, "2026-12-02T00:00:00Z"],
    [B.id, "2026-12-03T00:00:00Z"],
  ] as [string, string][]) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, ?)")
      .run(userId, userId === OWNER.id ? "owner" : "member", at);
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
      .run(userId);
  }

  // A has five open pull requests, each a genuinely different change (different words, because
  // the fold treats two titles that differ only in a number as the same change), so "See all 5"
  // has five to show.
  const titles = ["Fix the parser", "Add a cache", "Update the docs", "Add tests", "Tighten typing"];
  for (const [offset, title] of titles.entries()) {
    const index = offset + 1;
    handle.raw
      .prepare(
        "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url) " +
          "VALUES (?, ?, 'r-1', ?, ?, 'open', 1, '2026-12-0" + (index + 1) + "T00:00:00Z', ?)",
      )
      .run(`pr-a${index}`, A.id, index, title, `https://github.com/acme/rocket/pull/${index}`);
  }
  // And one of B's, so "everything on the page" is not accidentally just A's list.
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, pr_url) " +
        "VALUES ('pr-b1', ?, 'r-1', 90, 'Beta change', 'open', 1, '2026-12-09T00:00:00Z', 'https://github.com/acme/rocket/pull/90')",
    )
    .run(B.id);
  return handle;
}

async function call(handle: SqliteDb, userId: string, path: string): Promise<{ status: number; body: any; raw: string }> {
  const cookie = await sessionCookie(handle, userId);
  const response = await worker.fetch(
    new Request(`https://ossledger.test${path}`, { headers: { cookie } }),
    m3Env(handle),
  );
  const raw = await response.text();
  return { status: response.status, body: raw === "" ? null : JSON.parse(raw), raw };
}

test("A11: ?member= serves that member's whole open list, not the page's first three", async () => {
  const handle = fixture();
  const all = await call(handle, A.id, "/api/v1/spaces/sp-1/activity");
  assert.equal(all.status, 200, all.raw);
  const alphaAll = all.body.members.find((row: { login: string }) => row.login === A.login);
  assert.equal(alphaAll.shown.length, 3, "the unfiltered page shows more than the three most recent groups");
  assert.equal(alphaAll.more_display, "See all 5", `the link does not name the member's list: ${alphaAll.more_display}`);

  const one = await call(handle, A.id, "/api/v1/spaces/sp-1/activity?member=alpha");
  assert.equal(one.status, 200, one.raw);
  assert.equal(one.body.member_filter, "alpha");
  assert.equal(one.body.members.length, 1, "the filtered page still lists other members");
  assert.equal(one.body.members[0].login, A.login);
  assert.equal(one.body.members[0].shown.length, 5, "the filtered page does not show the whole list it named");
  assert.deepEqual(
    one.body.members[0].shown.map((row: { title: string }) => row.title),
    ["Tighten typing", "Add tests", "Update the docs", "Add a cache", "Fix the parser"],
    "the filtered list is not the same pull requests the page named",
  );
  assert.equal(one.body.members[0].more_display, "", "the filtered page still offers a link to itself");
  assert.equal(one.raw.includes(B.login), false, "the filtered page still names another member");
  handle.close();
});

test("A11: the activity page never points at the caller's own pull-request queue", () => {
  // FEAT-AML replaced the old "See all N" link with the board's "and N more" cards and the
  // timeline's Member filter; the rule the old link broke still holds - the pod's activity page
  // never opens the caller's own Needs-you queue - and the `?member=` deep link still narrows the
  // board to that member rather than being dropped.
  const activity = readFileSync(join(ROOT, "public", "app", "pages", "pod-activity.js"), "utf8");
  assert.equal(
    /#\/prs\//.test(activity),
    false,
    "the activity page still points at the caller's own pull-request page",
  );
  const main = readFileSync(join(ROOT, "public", "app", "main.js"), "utf8");
  assert.match(main, /payload\.member = hashQuery\(window\.location\.hash\)\.get\("member"\)/, "the ?member= deep link was dropped");
  const pods = readFileSync(join(ROOT, "public", "app", "pages", "pods.js"), "utf8");
  assert.match(pods, /activityTabView\(pod, payload\.activity, ctx, typeof payload\.member === "string" \? payload\.member : ""\)/, "the deep link is not passed to the Activity tab");
});

test("A11: a member who shares but has nothing open still gets their (empty) list", async () => {
  // The filter is about membership and sharing, not about having work: a member with no open pull
  // requests is still a member, and answering 404 for them would be a different lie.
  const handle = fixture();
  handle.raw.prepare("UPDATE pull_requests SET state = 'closed' WHERE user_id = ?").run(B.id);
  const empty = await call(handle, A.id, "/api/v1/spaces/sp-1/activity?member=beta");
  assert.equal(empty.status, 200, empty.raw);
  assert.equal(empty.body.members.length, 0, "an empty list should have no member entry to show");
  assert.equal(empty.body.member_filter, "beta");
  handle.close();
});

test("A11: a login that shares nothing with the pod is not confirmed as an empty list", async () => {
  // `?member=` must not become a way to ask about somebody who opted out: the answer is the same
  // 404 an outsider gets (AUD-01).
  const handle = fixture();
  handle.raw.prepare("UPDATE sharing_prefs SET share_activity = 0 WHERE user_id = ?").run(B.id);
  const outsider = await call(handle, A.id, "/api/v1/spaces/sp-1/activity?member=beta");
  assert.equal(outsider.status, 404, outsider.raw);
  assert.deepEqual(outsider.body, { error: "not_found" });
  handle.close();
});
