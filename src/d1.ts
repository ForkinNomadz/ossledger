/**
 * Minimal database surface the engine is written against.
 *
 * It is deliberately narrower than D1's own types: the engine only needs
 * `prepare().bind().{first,all,run}` and `batch()`, and writing to that smaller
 * shape is what lets the same code run against local D1 in workerd (M2 evidence)
 * and against real SQLite in the node test suite, where UNIQUE constraints,
 * CHECKs and EXPLAIN QUERY PLAN all behave exactly as they will in D1.
 *
 * D1's own objects satisfy this interface; nothing here re-implements SQL.
 */
export interface DbStatement {
  bind(...values: unknown[]): DbStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface Db {
  prepare(sql: string): DbStatement;
  batch(statements: DbStatement[]): Promise<unknown>;
}

/**
 * How many rows a write touched.
 *
 * D1 answers `{ success, meta: { changes }, results }`; the test harness's local SQLite
 * answers `{ changes }`. Reading only one of the two is how a delete can look like it
 * changed nothing in production while passing locally, so both are read here, once.
 */
export function affectedRows(result: unknown): number {
  if (typeof result !== "object" || result === null) return 0;
  const shape = result as { changes?: unknown; meta?: { changes?: unknown } };
  if (typeof shape.meta?.changes === "number") return shape.meta.changes;
  if (typeof shape.changes === "number") return shape.changes;
  return 0;
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}
