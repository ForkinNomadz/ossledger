import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, C, POD, addMember, claimWithPullRequest, world, optIn, turn } from "./featcr-helpers.ts";
import { nightlyRotation, offerNextTurn } from "../../src/rotation.ts";
import { runNightly } from "../../src/nightly.ts";
import { m3Env } from "./m3-helpers.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import { counted } from "./count-queries.ts";

/**
 * FEAT-CR, row CR-12: offers go out every night, and the night still costs what it used to.
 *
 * The owner's decision was "turns should be offered automatically each night", which puts one more job
 * into an invocation that already has a hard query budget (NFR3/D9: the free plan allows 50 per
 * invocation). So the tests here check both halves: an offer happens where it should, and the whole
 * run's measurement either side of it.
 */

const NOW = "2026-12-14T02:00:00.000Z";

test("CR-12: the night offers the next turn in a pod with a free repository and an able member", async () => {
  const w = world();
  await optIn(w, [A, B, C]);
  const before = w.handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_turns").get() as { n: number };

  const night = await nightlyRotation(w.handle.db, NOW);
  // D23a: one night offers one turn per free repository the pod has - three repositories, three
  // able members, three turns, each to a different person.
  assert.equal(night.offered, 3, "the night offered one turn per free repository");

  const after = w.handle.raw
    .prepare("SELECT state, repo_id, user_id FROM rotation_turns ORDER BY repo_id ASC")
    .all() as { state: string; repo_id: string; user_id: string }[];
  assert.equal(after.length, Number(before.n) + 3);
  assert.deepEqual(after.map((row) => row.state), ["offered", "offered", "offered"], "the offers are not open");
  assert.equal(new Set(after.map((row) => row.repo_id)).size, 3, "one repository was offered twice");
  assert.equal(new Set(after.map((row) => row.user_id)).size, 3, "one member was offered two turns on one night");

  // Nothing is left for a second night: every repository has an open turn and every member holds one.
  const later = await nightlyRotation(w.handle.db, "2026-12-15T02:00:00.000Z");
  assert.equal(later.offered, 0, "a second night offered a turn that was already taken");
  w.handle.close();
});

test("CR-12 (D23a): one night offers at most one turn per able member, even with more free repositories", async () => {
  // Three free repositories, only two able members: two offers, each to a different member, and the
  // third repository waits for a member to be free - a member holds one open turn at a time.
  const w = world();
  await optIn(w, [A, B]);

  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.offered, 2, "the night did not offer one turn per free repository that has an able member");
  const rows = w.handle.raw.prepare("SELECT repo_id, user_id FROM rotation_turns WHERE state = 'offered'").all() as {
    repo_id: string;
    user_id: string;
  }[];
  assert.equal(new Set(rows.map((row) => row.repo_id)).size, rows.length, "one repository was offered twice");
  assert.equal(new Set(rows.map((row) => row.user_id)).size, rows.length, "a member was offered two turns at once");
  w.handle.close();
});

test("CR-12: a pod with every repository busy is offered nothing", async () => {
  const w = world(["acme/one"]);
  await optIn(w, [A, B]);
  turn(w, { id: "t-1", repoId: "repo-0", userId: A.id, state: "accepted", offeredAt: NOW, deadlineAt: "2026-12-21T02:00:00.000Z" });

  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.offered, 0, "a pod with nothing free was offered a turn");
  assert.equal(night.lapsed, 0, "a turn still in date was lapsed");
  w.handle.close();
});

test("CR-12: a pod where everybody is paused or out is offered nothing", async () => {
  const w = world();
  // Nobody opted in at all: the pod may have a free repository, but there is no able member.
  const out = await nightlyRotation(w.handle.db, NOW);
  assert.equal(out.offered, 0, "a pod where nobody has joined was offered a turn");

  // And with everyone paused, still nothing.
  await optIn(w, [A, B, C]);
  for (const member of [A, B, C]) {
    w.handle.raw
      .prepare("UPDATE rotation_members SET paused = 1 WHERE space_id = ? AND user_id = ?")
      .run(POD, member.id);
  }
  const paused = await nightlyRotation(w.handle.db, NOW);
  assert.equal(paused.offered, 0, "a pod where everybody is paused was offered a turn");
  // The starvation guard is what tells the owner, and it fires here.
  assert.equal(paused.starved > 0, true, "nobody was told the pod cannot take its own turns");
  w.handle.close();
});

test("CR-12: a turn released in the same pass can be offered the same night", async () => {
  const w = world(["acme/one", "acme/two"]);
  await optIn(w, [A, B]);
  // One repository busy with a turn that is out of date, one free: the released one must not cost
  // the pod a night, and the person whose turn went back is free again for the guard and the offer.
  turn(w, { id: "t-1", repoId: "repo-0", userId: A.id, state: "accepted", offeredAt: "2026-12-01T00:00:00.000Z", deadlineAt: "2026-12-08T00:00:00.000Z" });

  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.lapsed, 1, "the out-of-date turn was not released");
  assert.equal(night.offered, 2, "the night did not offer both free repositories after releasing one");
  const open = w.handle.raw.prepare("SELECT repo_id, user_id FROM rotation_turns WHERE state = 'offered'").all() as {
    repo_id: string;
    user_id: string;
  }[];
  assert.equal(new Set(open.map((row) => row.repo_id)).size, 2, "the released repository was not offered again");
  assert.equal(new Set(open.map((row) => row.user_id)).size, 2, "the same member was offered both turns");
  w.handle.close();
});

test("R1: the starvation guard reads the pod after the night's releases, so a freed member is not counted as busy", async () => {
  // One repository, two able members; alpha holds a turn whose deadline has passed. Read from before
  // the release, only beta looks able - below the threshold of two - and the owner would be alerted
  // wrongly. The release frees alpha, so the pod has two able members and no alert is raised.
  const w = world(["acme/one"]);
  await optIn(w, [A, B]);
  turn(w, { id: "t-1", repoId: "repo-0", userId: A.id, state: "accepted", offeredAt: "2026-12-01T00:00:00.000Z", deadlineAt: "2026-12-08T00:00:00.000Z" });

  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.lapsed, 1, "the out-of-date turn was not released");
  assert.equal(night.starved, 0, "the guard counted the member it had just freed as busy");
  const alerts = w.handle.raw.prepare("SELECT COUNT(*) AS n FROM alerts WHERE type = 'rotation_starved'").get() as { n: number };
  assert.equal(Number(alerts.n), 0, "a false starvation alert was raised on the night the member was freed");
  w.handle.close();
});

test("CR-12: a merged turn is completed by the pass, and its repository is offered the same night", async () => {
  const w = world(["acme/one"]);
  await optIn(w, [A, B]);
  claimWithPullRequest(w, { claimId: "cl-1", repoId: "repo-0", userId: A.id, state: "merged" });
  turn(w, { id: "t-1", repoId: "repo-0", userId: A.id, state: "accepted", offeredAt: "2026-12-10T00:00:00.000Z", deadlineAt: "2026-12-17T02:00:00.000Z", claimId: "cl-1" });

  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.completed, 1, "the merged turn was not completed");
  assert.equal(night.offered, 1, "the repository the merged turn freed was not offered");
  const states = (w.handle.raw.prepare("SELECT state FROM rotation_turns ORDER BY offered_at").all() as { state: string }[]).map((row) => row.state);
  assert.deepEqual(states, ["completed", "offered"], `the merged turn's repository was left busy: ${states.join(",")}`);
  w.handle.close();
});

test("CR-12: the whole nightly run stays inside the 50-query budget with 20 members, and the offers are inside it", async () => {
  // The worst case the budget is stated for: 20 sharing members, every one in every pod, three pods,
  // and every pod able to take a turn tonight - so the offers actually cost what they cost.
  const handle = sqliteDb();
  const members = Array.from({ length: 20 }, (_, index) => ({ id: `u-${index}`, githubId: `80${index}`, login: `member${index}` }));
  for (const member of members) seedMember(handle, member);
  for (let pod = 0; pod < 3; pod += 1) {
    const owner = members[pod] as (typeof members)[number];
    handle.raw
      .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(`sp-${pod}`, `Pod ${pod}`, owner.id, `CODE${pod}`);
    handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES (?, 'acme', ?, 0)").run(`r-${pod}`, `rocket${pod}`);
    handle.raw
      .prepare("INSERT INTO space_repos (space_id, repo_id, added_by, added_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')")
      .run(`sp-${pod}`, `r-${pod}`, owner.id);
    handle.raw
      .prepare("INSERT INTO open_issues (repo_id, number, title, labels, url, updated_at) VALUES (?, 1, 'An issue', '[]', 'u1', '2026-12-01T00:00:00Z')")
      .run(`r-${pod}`);
    for (const member of members) {
      handle.raw
        .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, '2026-12-02T00:00:00Z')")
        .run(`sp-${pod}`, member.id, member.id === owner.id ? "owner" : "member");
      handle.raw.prepare("INSERT INTO sharing_prefs (user_id, space_id, share_activity) VALUES (?, ?, 1)").run(member.id, `sp-${pod}`);
      handle.raw
        .prepare("INSERT INTO rotation_members (space_id, user_id, opted_in, paused, updated_at) VALUES (?, ?, 1, 0, '2026-12-02T00:00:00Z')")
        .run(`sp-${pod}`, member.id);
    }
  }

  const counter = counted(handle);
  const result = await runNightly({ ...m3Env(handle), DB: counter.db }, NOW);
  const whole = counter.queries();
  // Printed on the way past, and pinned: see the tech-spec's Sync budget, which states 50 per
  // invocation and names tests/node/followup-nightly-budget.test.ts for the whole run. This test is
  // the same budget with the offers actually happening.
  assert.equal(result.error, null, `the nightly run reported an error: ${result.error}`);
  assert.ok(result.rotation !== "not_yet", "the rotation pass did not run");
  assert.equal(result.rotation.offered, 3, `the night offered ${result.rotation.offered} turns, not one per pod`);
  assert.ok(whole <= 50, `the nightly run made ${whole} D1 queries with the offers in it; the free tier allows 50 per invocation`);

  // And the offers are real: one open turn per pod, each for a member who could take it.
  const open = handle.raw.prepare("SELECT space_id, user_id FROM rotation_turns WHERE state = 'offered'").all() as { space_id: string; user_id: string }[];
  assert.equal(open.length, 3, `the night left ${open.length} open turns, not three`);
  assert.equal(new Set(open.map((row) => row.space_id)).size, 3, "one pod was offered two turns and another none");
  handle.close();
});

test("CR-12: 'offer now' still works beside the night, and does not double-book a member", async () => {
  const w = world(["acme/one", "acme/two"]);
  await optIn(w, [A, B]);
  const first = await offerNextTurn(w.handle.db, { spaceId: POD, now: NOW });
  assert.equal(first.ok, true);
  const night = await nightlyRotation(w.handle.db, NOW);
  assert.equal(night.offered, 1, "the night offered nothing after a member sent one early");
  const rows = w.handle.raw.prepare("SELECT user_id FROM rotation_turns WHERE state = 'offered'").all() as { user_id: string }[];
  assert.equal(new Set(rows.map((row) => row.user_id)).size, rows.length, "a member was offered two turns at once");
  w.handle.close();
});
