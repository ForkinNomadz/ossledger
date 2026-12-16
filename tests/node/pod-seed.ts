import type { SqliteDb } from "./sqlite-d1.ts";

/** A member as the tests name one: the three fields `seedMember` writes. */
export interface SeedMember {
  id: string;
  githubId: string;
  login: string;
}

/**
 * The pod most tests need: `sp-1`, called "Pod", invite code `C1`, made on 1 December 2026 and
 * owned by the first member listed. Each member joined in the order given, one day apart from
 * 1 December, and nothing else is written: who shares, which repositories the pod tracks and
 * what happened in it are each test's own business.
 *
 * One definition instead of the same two inserts written out in every test file.
 * @param handle a database that already holds the members
 * @param members the owner first
 */
export function seedPod(handle: SqliteDb, members: readonly SeedMember[]): void {
  const [owner, ...rest] = members;
  if (owner === undefined) throw new Error("seedPod needs an owner");
  handle.raw
    .prepare("INSERT INTO spaces (id, name, owner_id, invite_code, created_at) VALUES ('sp-1', 'Pod', ?, 'C1', '2026-12-01T00:00:00Z')")
    .run(owner.id);
  handle.raw
    .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'owner', '2026-12-01T00:00:00Z')")
    .run(owner.id);
  rest.forEach((member, index) => {
    const day = new Date(Date.UTC(2026, 11, 2 + index)).toISOString().slice(0, 10);
    handle.raw
      .prepare("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES ('sp-1', ?, 'member', ?)")
      .run(member.id, `${day}T00:00:00Z`);
  });
}

/** The public repository `acme/rocket` the pod usually tracks, as `r-acme`. */
export function seedRocketRepo(handle: SqliteDb): void {
  handle.raw.prepare("INSERT INTO repos (id, owner, name, is_private) VALUES ('r-acme', 'acme', 'rocket', 0)").run();
}
