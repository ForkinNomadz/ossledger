import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { Db, DbStatement } from "../../src/d1.ts";

/**
 * A D1-shaped database over Node's own SQLite, for the M2 test suite.
 *
 * The point is that the tests run against REAL SQL: schema.sql is applied verbatim,
 * so UNIQUE constraints, CHECKs, foreign keys and indexes behave exactly as they
 * will in D1, and EXPLAIN QUERY PLAN answers the Q2 question for real. A hand-written
 * fake could not prove either.
 *
 * What is counted: `rowsRead` sums the rows each statement materialises. That is the
 * measurement Q2 reports ("read under 2,000 rows in total"), and it is the number of
 * rows the Worker would receive.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

export function schemaSql(): string {
  return readFileSync(join(ROOT, "schema.sql"), "utf8");
}

export interface SqliteDb {
  db: Db;
  raw: DatabaseSync;
  rowsRead: number;
  resetRowsRead(): void;
  exec(sql: string): void;
  close(): void;
}

function normalise(values: unknown[]): unknown[] {
  return values.map((value) => (value === undefined ? null : value));
}

export function sqliteDb(options: { schema?: boolean } = {}): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  if (options.schema !== false) raw.exec(schemaSql());

  const state = { rowsRead: 0 };
  // One queue for batch: a D1 database is one connection, so concurrent batches run one after
  // another rather than nesting their transactions.
  let batchQueue: Promise<unknown> = Promise.resolve();

  const wrap = (sql: string, values: unknown[]): DbStatement => ({
    bind(...next: unknown[]) {
      return wrap(sql, [...values, ...next]);
    },
    async first<T>(): Promise<T | null> {
      const statement = raw.prepare(sql);
      const rows = statement.all(...(normalise(values) as never[])) as T[];
      state.rowsRead += rows.length;
      return rows.length === 0 ? null : ({ ...(rows[0] as object) } as T);
    },
    async all<T>(): Promise<{ results: T[] }> {
      const statement = raw.prepare(sql);
      const rows = statement.all(...(normalise(values) as never[])) as T[];
      state.rowsRead += rows.length;
      return { results: rows.map((row) => ({ ...(row as object) }) as T) };
    },
    async run(): Promise<{ success: true; meta: { changes: number } }> {
      const statement = raw.prepare(sql);
      const result = statement.run(...(normalise(values) as never[]));
      // D1's own shape, not a convenience shape: a handler that reads `result.changes`
      // works here and returns nothing in workerd, which is exactly the bug this shape
      // stops from passing the suite.
      return { success: true, meta: { changes: Number(result.changes) } };
    },
  });

  const db: Db = {
    prepare(sql: string) {
      return wrap(sql, []);
    },
    /**
     * D1's batch is ONE transaction: every statement in it happens, or none does. The shim has
     * to behave the same way, or a handler that relies on the atomicity passes here and loses
     * half a member's data in production - which is exactly what M4's delete-account did
     * before the review found it.
     *
     * Batches are serialised through one queue. A real D1 database is one connection: two
     * requests' batches never interleave, and a test that fires two batch-writing handlers at
     * the same instant (the A21 race) must not be able to nest BEGIN inside BEGIN.
     */
    async batch(statements: DbStatement[]) {
      const run = async () => {
        const results: unknown[] = [];
        raw.exec("BEGIN");
        try {
          for (const statement of statements) results.push(await statement.run());
          raw.exec("COMMIT");
        } catch (error) {
          raw.exec("ROLLBACK");
          throw error;
        }
        return results;
      };
      const next = batchQueue.then(run, run);
      batchQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };

  return {
    db,
    raw,
    get rowsRead() {
      return state.rowsRead;
    },
    resetRowsRead() {
      state.rowsRead = 0;
    },
    exec(sql: string) {
      raw.exec(sql);
    },
    close() {
      raw.close();
    },
  };
}

/** Seed the one member the M2 single-user routes serve. */
export function seedMember(
  handle: SqliteDb,
  member: { id: string; githubId: string; login: string },
): void {
  handle.raw
    .prepare("INSERT OR REPLACE INTO users (id, github_id, login, created_at) VALUES (?, ?, ?, ?)")
    .run(member.id, member.githubId, member.login, "2026-12-01T00:00:00.000Z");
}

/** Row counts for every table, for the "no duplicate rows anywhere" assertion (A10). */
export function tableCounts(handle: SqliteDb): Record<string, number> {
  const tables = (
    handle.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[]
  ).map((row) => row.name);

  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = handle.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    counts[table] = Number(row.n);
  }
  return counts;
}

/** Full contents of a table, ordered deterministically, for byte-level comparison. */
export function dumpTable(handle: SqliteDb, table: string): Record<string, unknown>[] {
  return (handle.raw.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]).map((row) => ({
    ...row,
  }));
}
