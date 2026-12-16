import type { Db, DbStatement } from "../../src/d1.ts";
import type { SqliteDb } from "./sqlite-d1.ts";

/**
 * A D1 handle that counts queries, for the pinned-count tests.
 *
 * A batch is one query (that is what the free plan bills), and everything else is one query per
 * statement. A test pins an exact number rather than a ceiling: a figure added to a read changes the
 * number, and whoever added it has to say why in the test's own comment.
 * @param {SqliteDb} handle
 */
export function counted(handle: SqliteDb): { db: Db; queries: () => number; reset: () => void } {
  let count = 0;
  const inBatch = new Set<DbStatement>();
  /** @param {DbStatement} statement */
  const wrap = (statement: DbStatement): DbStatement => {
    const wrapper: DbStatement = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: async <T>() => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.first<T>();
      },
      all: async <T>() => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.all<T>();
      },
      run: async () => {
        if (!inBatch.has(wrapper)) count += 1;
        return statement.run();
      },
    };
    return wrapper;
  };
  return {
    db: {
      prepare: (sql: string) => wrap(handle.db.prepare(sql)),
      batch: async (statements: DbStatement[]) => {
        count += 1;
        for (const statement of statements) inBatch.add(statement);
        return handle.db.batch(statements);
      },
    },
    queries: () => count,
    reset: () => {
      count = 0;
    },
  };
}
