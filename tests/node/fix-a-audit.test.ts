import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember, type SqliteDb } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
// The client modules are typed by tsconfig.client.json (checkJs) and by the declaration files
// beside them (public/app/router.d.ts), so they typecheck under this program's tsconfig too.
import { parse } from "../../public/app/router.js";

/**
 * A8: the pod owner's audit link opens the audit view, and only for the owner.
 *
 * The link was `#/pods/credits/audit?pod=…`. The router reads the second path segment as the tab
 * and stops there, so the owner was sent to the *credits* tab - the page they were already on -
 * and the audit view did not exist on the interface at all, though the route behind it did.
 */

const OWNER = { id: "u-owner", githubId: "1001", login: "owner" };
const A = { id: "u-a", githubId: "2002", login: "alpha" };

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

function fixture(): SqliteDb {
  const handle = sqliteDb();
  for (const member of [OWNER, A]) seedMember(handle, member);
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(OWNER.id);
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-1', 'acme', 'rocket', 0)").run();
  for (const [userId, at] of [
    [OWNER.id, "2026-12-01T00:00:00Z"],
    [A.id, "2026-12-02T00:00:00Z"],
  ] as [string, string][]) {
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, ?, ?)")
      .run(userId, userId === OWNER.id ? "owner" : "member", at);
    handle.raw
      .prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, 'sp-1', 1)")
      .run(userId);
  }
  handle.raw
    .prepare(
      "INSERT INTO pull_requests (id, user_id, repo_id, number, title, state, confirmed, opened_at, merged_at, pr_url) " +
        "VALUES ('pr-1', ?, 'r-1', 31, 'Fix the parser', 'merged', 1, '2026-12-01T00:00:00Z', '2026-12-08T10:00:00Z', 'x')",
    )
    .run(A.id);
  handle.raw
    .prepare(
      "INSERT INTO credit_entries (id, space_id, user_id, pr_id, merge_commit, points, rounds, earned, reason, week, created_at) " +
        "VALUES ('ce-1', 'sp-1', ?, 'pr-1', 'abc123', 5, 0, 5, 'points', '2026-W50', '2026-12-09T00:00:00Z')",
    )
    .run(A.id);
  return handle;
}

async function call(handle: SqliteDb, userId: string, path: string): Promise<{ status: number; body: any }> {
  const cookie = await sessionCookie(handle, userId);
  const response = await worker.fetch(new Request(`https://ossledger.test${path}`, { headers: { cookie } }), m3Env(handle));
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

test("A8: the router reads the audit link as a tab, not as the credits page", () => {
  // The exact href the credits card renders. FEAT-CR rebuilt that card in
  // public/app/pages/pod-credits.js, so the href is read from where it is rendered now.
  const page = readFileSync(join(ROOT, "public", "app", "pages", "pod-credits.js"), "utf8");
  const href = /link\.setAttribute\("href", `([^`]*audit[^`]*)`\)/.exec(page)?.[1] ?? "";
  assert.equal(href, "#/pods/audit?pod=${pod.id}", `the audit link points at ${href}`);

  const route = parse(href.replace("${pod.id}", "sp-1"));
  assert.equal(route.page, "pods");
  assert.equal(route.tab, "audit", "the audit link does not land on the audit tab");
});

test("A8: the audit view is a drill-down from the credits tab, and the strip keeps its six", () => {
  const page = readFileSync(join(ROOT, "public", "app", "pages", "pods.js"), "utf8");
  // The audit view is not a seventh tab: the design reference's strip is six, and the audit view
  // is reached from the credits card. The strip shows Credits as current while it is open.
  assert.equal(/key: "audit"/.test(page), false, "the audit view became a tab of its own");
  assert.match(
    page,
    /const shown = current === "audit" \? "credits" : current;/,
    "the strip does not show the credits tab as current while the audit view is open",
  );
  // And the link into it is offered to the pod owner only. FEAT-CR moved the Credits tab's own code
  // into public/app/pages/pod-credits.js, so the rule is asserted where the card is now built - the
  // link, the owner-only condition and the route `#/pods/audit` are the same three things.
  const creditsPage = readFileSync(join(ROOT, "public", "app", "pages", "pod-credits.js"), "utf8");
  assert.match(
    creditsPage,
    /if \(data\.role === "owner"\) \{/,
    "the credits card does not offer the audit view to the owner only",
  );
  assert.match(creditsPage, /#\/pods\/audit\?pod=/, "the owner-only link does not go to the audit view");
  // And the page has a view to render, so the tab is not a dead link.
  assert.match(page, /function auditView\(pod, audit\)/, "the audit tab has no view");
  assert.match(page, /audit === "refused"/, "the audit view has no plain refusal for a non-owner");
});

test("A8: the audit route answers the owner and refuses everybody else", async () => {
  const handle = fixture();
  const owner = await call(handle, OWNER.id, "/api/v1/spaces/sp-1/credits/audit");
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.equal(owner.body.rows.length, 1);
  assert.equal(owner.body.rows[0].login, A.login);
  assert.equal(owner.body.rows[0].merge_commit, "abc123");

  const member = await call(handle, A.id, "/api/v1/spaces/sp-1/credits/audit");
  assert.equal(member.status, 403, "a member who is not the owner read the audit view");
  handle.close();
});
