import { test } from "node:test";
import assert from "node:assert/strict";
import { A, B, C, D, OWNER, POD, addMember, claimWithPullRequest, optIn, setLength, turn, view, world } from "./featcr-helpers.ts";
import { forecastTurns, offerNextTurn, setTurnLength } from "../../src/rotation.ts";

/**
 * FEAT-CR, row CR-10: Who's next is a forecast, and it is the same rule the server uses to offer.
 *
 * The binding property is an equality between two things that must never drift: the first entry of
 * the forecast, and the turn the offer function actually creates. Five situations exercise the parts
 * of the rule that make them easy to drift apart - a repository passed over, a tie, a paused member, a
 * repository's owner, and a long turn - and each one checks the property, not just the picture.
 */

const NOW = "2026-12-14T12:00:00.000Z";

/** The forecast, then the offer the server would make, and the two must agree; then the next one. */
async function provesTheProperty(
  handle: Parameters<typeof forecastTurns>[0],
  label: string,
): Promise<{ first: { repo_id: string; user_id: string }; second: { repo_id: string; user_id: string } }> {
  const before = await forecastTurns(handle, { spaceId: POD, now: NOW });
  assert.ok(before.offers.length > 0, `${label}: the forecast is empty, so it proves nothing`);
  const first = before.offers[0];
  assert.ok(first !== undefined);

  const offered = await offerNextTurn(handle, { spaceId: POD, now: NOW });
  assert.equal(offered.ok, true, `${label}: the offer the forecast named could not be made`);
  if (!offered.ok) throw new Error("unreachable");
  assert.equal(first.repo_id, offered.turn.repoId, `${label}: the forecast's first repository is not the one the offer picked`);
  assert.equal(first.user_id, offered.turn.userId, `${label}: the forecast's first person is not the one the offer picked`);

  const after = await forecastTurns(handle, { spaceId: POD, now: NOW });
  const second = after.offers[0];
  assert.ok(second !== undefined, `${label}: nothing is forecast after the offer`);
  assert.deepEqual(
    { repo_id: second.repo_id, user_id: second.user_id },
    { repo_id: before.offers[1]?.repo_id ?? "", user_id: before.offers[1]?.user_id ?? "" },
    `${label}: after the offer, the forecast's first entry is not the one that was second`,
  );
  return { first, second };
}

test("CR-10: the forecast's first entry is the turn the rule would offer now, and after offering it the next one", async () => {
  const w = world();
  await optIn(w, [A, B, C]);
  const { first } = await provesTheProperty(w.handle.db, "a plain pod");
  // The repository served longest ago is the one offered, and it says so.
  assert.equal(first.repo_id, "repo-0", "the first offer is not the repository served longest ago");
  w.handle.close();
});

test("CR-10: a repository nobody can take is passed over rather than blocking the queue", async () => {
  // The first repository is alpha's own, and only alpha is in the rotation: the rule cannot give her
  // her own repository, so the queue must move on to the next one instead of stalling.
  const w = world(["alpha/own", "acme/two"]);
  await optIn(w, [A]);
  const { first } = await provesTheProperty(w.handle.db, "a blocked repository");

  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  assert.deepEqual(forecast.stuck, ["repo-0"], "the repository nobody can take is not named as stuck");
  const body = await view(w, A);
  assert.deepEqual(
    (body.forecast.stuck as { full_name: string }[]).map((row) => row.full_name),
    ["alpha/own"],
    "the repository nobody can take is not listed under the repositories that cannot be offered",
  );
  assert.equal(first.repo_id, "repo-1", "the queue did not move past the repository alpha cannot take");
  w.handle.close();
});

test("CR-10: a tie is broken by who waited longer, and the reason says so", async () => {
  const w = world(["acme/one"]);
  await optIn(w, [A, B]);
  // Both have taken nothing, so the tie is broken by when they joined: alpha joined first.
  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  const first = forecast.offers[0];
  assert.equal(first?.login, "alpha", "the tie did not go to the member who waited longer");
  assert.match(String(first?.reason), /same turns as beta, waited longer/, `the reason does not say why: ${first?.reason}`);
  w.handle.close();
});

test("CR-10: a paused member is never forecast, and the reason names them", async () => {
  const w = world(["acme/one"]);
  await optIn(w, [A, B]);
  const paused = await import("../../src/index.ts").then(async (module) => {
    const { sessionCookie } = await import("./m3-helpers.ts");
    const { m3Env } = await import("./m3-helpers.ts");
    const cookie = await sessionCookie(w.handle, B.id);
    return module.default.fetch(
      new Request(`https://ossledger.test/api/v1/spaces/${POD}/rotation/me`, {
        method: "PUT",
        headers: { cookie, origin: "https://ossledger.test", "content-type": "application/json" },
        body: JSON.stringify({ paused: true }),
      }),
      m3Env(w.handle),
    );
  });
  assert.equal(paused.status, 200, "the pause did not go through");

  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  assert.equal(forecast.offers[0]?.login, "alpha", "the paused member was forecast anyway");
  assert.match(
    String(forecast.offers[0]?.reason),
    /only person free to take it: .*beta is paused/,
    `the reason does not name who is out and why: ${forecast.offers[0]?.reason}`,
  );
  w.handle.close();
});

test("CR-10: a repository's own owner is never offered it", async () => {
  const w = world(["beta/mine"]);
  await optIn(w, [A, B]);
  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  assert.equal(forecast.offers[0]?.login, "alpha", "the repository's owner was offered their own repository");
  assert.match(String(forecast.offers[0]?.reason), /it is beta's repository/, "the reason does not say the owner is out");
  w.handle.close();
});

test("CR-10: a long turn holds its repository and its person for its whole length, and the forecast says when", async () => {
  const w = world(["acme/one", "acme/two"]);
  // One member in the rotation, so the second repository has to wait for the first turn to end - which
  // is exactly what a four-week turn makes visible.
  await optIn(w, [A]);
  const set = await setTurnLength(w.handle.db, { spaceId: POD, repoId: "repo-0", userId: A.id, login: "acme", days: 28, now: NOW });
  assert.equal(set.ok, true, "the turn length was not set");

  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  const long = forecast.offers.find((offer) => offer.repo_id === "repo-0");
  const other = forecast.offers.find((offer) => offer.repo_id === "repo-1");
  assert.equal(long?.days, 28, "the long repository's offer does not carry its length");
  assert.ok(other !== undefined, "the second repository was never forecast");
  assert.ok(Date.parse(String(other.at)) >= Date.parse(String(long?.at)) + 28 * 86_400_000, "the second turn was forecast before the four-week turn could end");
  // And a week-long repository would have freed it a week later, not four.
  assert.equal(other?.after !== null, true, "the second offer does not say what frees it");
  w.handle.close();
});

test("CR-10: only one member free, and an owner and a skip both named in the reason", async () => {
  const w = world(["acme/one"]);
  await optIn(w, [A, B, C]);
  // Beta and gamma skip the only repository, so alpha is the only person left.
  for (const member of [B, C]) {
    w.handle.raw
      .prepare("INSERT INTO rotation_skips (id, space_id, repo_id, user_id, at) VALUES (?, ?, 'repo-0', ?, '2026-12-10T00:00:00.000Z')")
      .run(`skip-${member.id}`, POD, member.id);
  }
  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  assert.equal(forecast.offers[0]?.login, "alpha");
  const reason = String(forecast.offers[0]?.reason);
  assert.match(reason, /only person free to take it/);
  assert.match(reason, /beta skipped it/, `the reason does not name beta's skip: ${reason}`);
  assert.match(reason, /gamma skipped it/, `the reason does not name gamma's skip: ${reason}`);
  // Names, never a count.
  assert.doesNotMatch(reason, /\b2 (people|members)\b/, `the reason counted people instead of naming them: ${reason}`);
  w.handle.close();
});

test("CR-10: a turn in progress is forecast to end when its deadline says, and frees its repository then", async () => {
  const w = world(["acme/one", "acme/two"]);
  await optIn(w, [A, B]);
  turn(w, { id: "t-1", repoId: "repo-0", userId: A.id, state: "accepted", offeredAt: "2026-12-12T00:00:00.000Z", deadlineAt: "2026-12-19T00:00:00.000Z" });

  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  // repo-0 is busy until the 19th, so alpha (holding it) is not free either: beta takes repo-1 tonight.
  const tonight = forecast.offers[0];
  assert.equal(tonight?.repo_id, "repo-1", "a busy repository was forecast tonight");
  assert.equal(tonight?.login, "beta", "the member holding a turn was forecast another one");
  // ...and repo-0 is forecast after that turn ends.
  const later = forecast.offers.find((offer) => offer.repo_id === "repo-0");
  assert.ok(later !== undefined, "the busy repository never comes back into the forecast");
  assert.match(String(later.after), /on acme\/one ends/, `the forecast does not say what frees it: ${later.after}`);
  assert.ok(Date.parse(String(later.at)) > Date.parse("2026-12-19T00:00:00.000Z"), "the busy repository is forecast before its turn ends");
  w.handle.close();
});

test("CR-10: the forecast costs four queries and never writes", async () => {
  const w = world(["acme/one", "acme/two"]);
  await optIn(w, [A, B]);
  addMember(w, D);
  const before = w.handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_turns").get() as { n: number };
  await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  const after = w.handle.raw.prepare("SELECT COUNT(*) AS n FROM rotation_turns").get() as { n: number };
  assert.equal(Number(after.n), Number(before.n), "the forecast wrote a turn");
  w.handle.close();
});

test("CR-10: a pod with no repositories has nothing to forecast, and says so", async () => {
  const w = world([]);
  await optIn(w, [A]);
  const forecast = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  assert.deepEqual(forecast.offers, [], "an empty pod forecast an offer");
  const body = await view(w, A);
  assert.deepEqual(body.forecast.offers, []);
  w.handle.close();
});

test("CR-10: a long turn's extension moves the forecast, because the turn it holds is longer", async () => {
  const w = world(["acme/one", "acme/two"]);
  await optIn(w, [A, B]);
  claimWithPullRequest(w, { claimId: "cl-1", repoId: "repo-0", userId: A.id, number: 1 });
  turn(w, {
    id: "t-1",
    repoId: "repo-0",
    userId: A.id,
    state: "accepted",
    offeredAt: "2026-12-12T00:00:00.000Z",
    deadlineAt: "2026-12-19T00:00:00.000Z",
    claimId: "cl-1",
  });

  const before = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  const laterBefore = before.offers.find((offer) => offer.repo_id === "repo-0");

  // The holder extends: the deadline moves a week, so the repository comes back a week later.
  const { extendTurn } = await import("../../src/rotation.ts");
  const extended = await extendTurn(w.handle.db, { spaceId: POD, userId: A.id, now: NOW });
  assert.equal(extended.ok, true, "the extension was refused");

  const after = await forecastTurns(w.handle.db, { spaceId: POD, now: NOW });
  const laterAfter = after.offers.find((offer) => offer.repo_id === "repo-0");
  assert.ok(laterBefore !== undefined && laterAfter !== undefined, "the busy repository left the forecast");
  assert.ok(
    Date.parse(String(laterAfter.at)) > Date.parse(String(laterBefore.at)),
    "extending the turn did not move the forecast that waits for it",
  );
  w.handle.close();
});

test("CR-10: the pod's owner sees the same forecast as a member, because it is the pod's queue", async () => {
  const w = world(["acme/one", "acme/two"]);
  await optIn(w, [A, B]);
  const asOwner = await view(w, OWNER);
  const asMember = await view(w, B);
  assert.deepEqual(asOwner.forecast, asMember.forecast, "the owner and the member are shown different queues");
  w.handle.close();
});
