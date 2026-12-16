import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// The REST mapper now lives here as the parity oracle for the GraphQL read
// (owner-approved item 1 of the final M2 round). These assertions validate the oracle,
// which is what the parity test compares the GraphQL mapper against.
import { mapRestTimelinePage as mapTimelinePage } from "./rest-oracle.ts";
import type { PrEventRow } from "../../src/timeline.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(here, "..", "..", "fixtures");

function loadPage(name: string): Record<string, unknown>[] {
  return JSON.parse(readFileSync(join(fixtureDir, name), "utf8")) as Record<string, unknown>[];
}

const page = loadPage("github-timeline-page-50.json");
const longBodiesPage = loadPage("github-timeline-page-50-long-bodies.json");
const rows = mapTimelinePage(page) as PrEventRow[];

const ofType = (type: string): PrEventRow[] => rows.filter((row) => row.type === type);
const rawOfType = (type: string): Record<string, unknown>[] =>
  page.filter((event) => event["event"] === type);

test("the fixtures are 50-event pages of realistic size", () => {
  assert.equal(page.length, 50);
  assert.equal(longBodiesPage.length, 50);

  // A real public timeline page averages about 5 KB per event (measured 2026-12-10).
  // The fixture must stay in that range or the CPU measurement it feeds is fiction.
  const mean = (events: unknown[]): number =>
    events.reduce<number>((total, event) => total + JSON.stringify(event).length, 0) / events.length;

  assert.ok(mean(page) > 4000, `primary fixture mean ${Math.round(mean(page))} B/event is too small`);
  assert.ok(mean(longBodiesPage) > mean(page), "the long-bodies fixture must be the larger sample");
});

test("mapping a realistic 50-event page keeps the ledger types and drops the rest", () => {
  assert.equal(rows.length, 28, "28 of the 50 fixture events are ledger types");

  const kept = new Set(rows.map((row) => row.type));
  for (const dropped of [
    "labeled",
    "mentioned",
    "subscribed",
    "renamed",
    "cross-referenced",
    "review_requested",
    "head_ref_deleted",
  ]) {
    assert.equal(kept.has(dropped), false, `${dropped} must not reach the ledger`);
  }

  // Deterministic: same input, same rows.
  assert.deepEqual(mapTimelinePage(page), rows);
});

test("committed: keyed by the commit sha, no login, dated by the commit", () => {
  const committed = ofType("committed");
  assert.equal(committed.length, 8);

  for (const row of committed) {
    assert.match(row.github_event_id, /^[0-9a-f]{40}$/, "the event key is the commit sha");
    assert.equal(row.actor_login, "", "a commit has an author name, not a login");
    assert.equal(row.actor_is_bot, 0);
    assert.match(row.at, /^\d{4}-\d{2}-\d{2}T/, "dated from author/committer date");
  }

  // Same keys, in the same order, as the shas in the payload.
  assert.deepEqual(
    committed.map((row) => row.github_event_id),
    rawOfType("committed").map((event) => event["sha"]),
  );
});

test("reviewed: login and association come from `user` and the top level", () => {
  const reviewed = ofType("reviewed");
  assert.equal(reviewed.length, 8);

  const raw = rawOfType("reviewed");
  reviewed.forEach((row, index) => {
    const event = raw[index] as {
      user: { login: string };
      author_association: string;
      submitted_at: string;
    };
    assert.equal(row.actor_login, event.user.login, "login must come from `user`, not `actor`");
    assert.equal(
      row.actor_association,
      event.author_association,
      "association is at the top level on reviewed events",
    );
    assert.equal(row.at, event.submitted_at, "timestamp is submitted_at");
    assert.match(row.github_event_id, /^\d+$/);
  });
});

test("commented: login from `user`, association from the top level", () => {
  const commented = ofType("commented");
  assert.equal(commented.length, 6);

  const raw = rawOfType("commented");
  commented.forEach((row, index) => {
    const event = raw[index] as {
      user: { login: string };
      actor: { login: string };
      author_association: string;
      created_at: string;
    };
    assert.equal(row.actor_login, event.user.login);
    assert.equal(row.actor_login, event.actor.login, "user and actor agree on a comment");
    assert.equal(row.actor_association, event.author_association);
    assert.equal(row.at, event.created_at);
  });
});

for (const type of ["closed", "merged", "reopened", "head_ref_force_pushed", "ready_for_review"]) {
  test(`${type}: login and timestamp come from actor and created_at`, () => {
    const matched = ofType(type);
    assert.ok(matched.length > 0, `fixture has no ${type} event to test`);

    const raw = rawOfType(type);
    matched.forEach((row, index) => {
      const event = raw[index] as { actor: { login: string }; created_at: string };
      assert.equal(row.actor_login, event.actor.login);
      assert.equal(row.at, event.created_at);
      assert.match(row.github_event_id, /^\d+$/);
    });
  });
}

test("bot detection covers both the type field and the [bot] login suffix", () => {
  const mapped = mapTimelinePage([
    { id: 1, event: "commented", user: { login: "dependabot[bot]", type: "User" }, created_at: "2026-01-01T00:00:00Z" },
    { id: 2, event: "commented", actor: { login: "github-actions", type: "Bot" }, created_at: "2026-01-01T00:00:00Z" },
    { id: 3, event: "commented", user: { login: "maint-one", type: "User" }, created_at: "2026-01-01T00:00:00Z" },
  ]);

  assert.deepEqual(mapped.map((row) => row.actor_is_bot), [1, 1, 0]);
});

test("an event with neither an id nor a sha is dropped, not keyed on nothing", () => {
  const mapped = mapTimelinePage([
    { event: "commented", user: { login: "member-alpha" }, created_at: "2026-01-01T00:00:00Z" },
    { event: "committed", author: { date: "2026-01-01T00:00:00Z" } },
  ]);
  assert.deepEqual(mapped, []);
});

test("a committed event with no login still carries its date and a null association", () => {
  const [row] = mapTimelinePage([
    {
      event: "committed",
      sha: "a".repeat(40),
      author: { name: "Member Alpha", email: "member@example.test", date: "2026-01-01T00:00:00Z" },
      committer: { name: "GitHub", email: "noreply@example.test", date: "2026-01-01T00:00:05Z" },
    },
  ]);
  assert.equal(row?.github_event_id, "a".repeat(40));
  assert.equal(row?.actor_login, "");
  assert.equal(row?.actor_association, null);
  assert.equal(row?.at, "2026-01-01T00:00:00Z");
});

test("a reviewed event prefers submitted_at over created_at", () => {
  const [row] = mapTimelinePage([
    {
      id: 11,
      event: "reviewed",
      user: { login: "reviewer-anna", type: "User" },
      author_association: "MEMBER",
      created_at: "2026-01-01T00:00:00Z",
      submitted_at: "2026-01-02T00:00:00Z",
    },
  ]);
  assert.equal(row?.at, "2026-01-02T00:00:00Z");
  assert.equal(row?.actor_association, "MEMBER");
});

test("malformed input is refused rather than silently emptied", () => {
  assert.throws(() => mapTimelinePage({ not: "an array" }), /must be a JSON array/);
  assert.deepEqual(mapTimelinePage([null, "x", 5]), []);
});
