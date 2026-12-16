import type { Db } from "./d1.ts";

/**
 * Deletion plans, read from the schema instead of written by hand (AUD-02, AUD-03, AUD-21).
 *
 * The bug this replaces was the same list kept twice: `spacesDelete` deleted six tables, the
 * account delete deleted another hand-written list, and neither mentioned the tables that
 * arrived later (`pod_issue_sync`, `credit_entries`, the three rotation tables). A pod with a
 * credit row answered 500 *after* its members were already gone; an account with credits could
 * not be deleted at all. A hand list cannot be right, because the thing it has to match is the
 * schema, and the schema grows.
 *
 * So the list is derived here, from the database's own catalogue:
 *
 *  1. `sqlite_master` gives every table's `CREATE TABLE` text (D1 exposes it read-only).
 *  2. Each table's foreign keys are parsed out of that text: which column points at which table.
 *  3. Every table that reaches the root (`spaces` or `users`) through those foreign keys is
 *     scoped to it, however deep the chain runs.
 *  4. The statements come out children-first, so a foreign key is never violated on the way down.
 *
 * A table added to `schema.sql` tomorrow is covered the day it is added, with no second edit: the
 * A15 test asserts exactly that (it fails if a pod-scoped table is not in the plan).
 */

/** One foreign key: `from` is a column on the table, pointing at `to(toColumn)`. */
export interface ForeignKey {
  from: string;
  to: string;
  toColumn: string;
}

export interface SchemaTable {
  name: string;
  foreignKeys: ForeignKey[];
}

export interface SchemaGraph {
  tables: Map<string, SchemaTable>;
}

/** A column that is an integer flag rather than a reference. */
const NOT_A_COLUMN = new Set([
  "primary",
  "foreign",
  "unique",
  "check",
  "constraint",
  "key",
]);

/**
 * The foreign keys declared in one `CREATE TABLE` statement.
 *
 * Both spellings are read: the inline `column ... REFERENCES other(id)` and the table-level
 * `FOREIGN KEY (column) REFERENCES other(id)`. Comments are removed first, because this repo's
 * schema explains itself in prose and a `--` line mentioning a table is not a foreign key.
 * @param {string} sql
 * @returns {ForeignKey[]}
 */
function foreignKeysIn(sql: string): ForeignKey[] {
  const body = tableBody(sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, ""));
  const keys: ForeignKey[] = [];

  for (const part of splitTopLevel(body)) {
    const text = part.trim();
    if (text === "") continue;

    // Table-level: FOREIGN KEY (a, b) REFERENCES other (x, y)
    const composite = /^foreign\s+key\s*\(([^)]*)\)\s*references\s+["'`]?(\w+)["'`]?\s*\(([^)]*)\)/i.exec(text);
    if (composite !== null) {
      const from = (composite[1] ?? "").split(",").map((name) => name.trim().replace(/["'`]/g, ""));
      const to = (composite[3] ?? "").split(",").map((name) => name.trim().replace(/["'`]/g, ""));
      for (const [index, column] of from.entries()) {
        keys.push({ from: column, to: (composite[2] ?? "").trim(), toColumn: to[index] ?? "id" });
      }
      continue;
    }

    // Column-level: name TYPE ... REFERENCES other (x)
    const column = (/^\s*["'`]?(\w+)["'`]?\s+/.exec(text)?.[1] ?? "").toLowerCase();
    if (column === "" || NOT_A_COLUMN.has(column)) continue;
    const inline = /references\s+["'`]?(\w+)["'`]?\s*\(\s*["'`]?(\w+)["'`]?\s*\)/i.exec(text);
    if (inline !== null) {
      keys.push({ from: column, to: (inline[1] ?? "").trim(), toColumn: (inline[2] ?? "id").trim() });
    }
  }

  return keys;
}

/** Everything between the first "(" of the statement and its matching ")". */
function tableBody(sql: string): string {
  const open = sql.indexOf("(");
  if (open === -1) return "";
  let depth = 0;
  for (let index = open; index < sql.length; index += 1) {
    const character = sql[index];
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return sql.slice(open + 1, index);
    }
  }
  return sql.slice(open + 1);
}

/** Split a column list on its top-level commas, ignoring commas inside brackets. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    else if (character === "," && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * The schema as the database itself reports it.
 *
 * One correction is applied to what the database says: a column that names a member but declares
 * no foreign key is still the member's row. `sync_runs.user_id` is the live example - it carries
 * the id, and the schema deliberately does not constrain it, because a run started before a
 * member signed in may have no member at all. Without this, an account delete left its sync runs
 * behind (A15, caught by the suite the first time the plan was derived rather than hand-listed).
 * @param {Db} db
 * @returns {Promise<SchemaGraph>}
 */
async function readSchemaGraph(db: Db): Promise<SchemaGraph> {
  const rows = (
    await db
      .prepare(
        "SELECT name, COALESCE(sql, '') AS sql FROM sqlite_master " +
          "WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
      )
      .all<{ name: string; sql: string }>()
  ).results;

  const tables = new Map<string, SchemaTable>();
  for (const row of rows) {
    const table: SchemaTable = { name: row.name, foreignKeys: foreignKeysIn(row.sql) };
    if (!table.foreignKeys.some((key) => key.to === "users")) {
      const declared = memberColumnIn(row.sql);
      if (declared !== "") table.foreignKeys.push({ from: declared, to: "users", toColumn: "id" });
    }
    tables.set(row.name, table);
  }
  return { tables };
}

/**
 * The column that holds a member's id, when one is declared: `user_id`, `member_id` or
 * `owner_id`. Empty when the table has none, which is the common case.
 * @param {string} sql
 * @returns {string}
 */
function memberColumnIn(sql: string): string {
  const body = tableBody(sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, ""));
  for (const part of splitTopLevel(body)) {
    const column = (/^\s*["'`]?(\w+)["'`]?\s+/.exec(part)?.[1] ?? "").toLowerCase();
    if (column === "user_id" || column === "member_id" || column === "owner_id") return column;
  }
  return "";
}

/** One hop from a table outwards: `column` here points at `parent(parentKey)`. */
export interface Hop {
  column: string;
  parent: string;
  parentKey: string;
}

/** One table to empty, and the route from it to the root value. */
export interface DeleteStep {
  table: string;
  path: Hop[];
}

/**
 * The shortest foreign-key route from `table` out to `root`, or null when there is none.
 * @param {SchemaGraph} graph
 * @param {string} table
 * @param {string} root
 * @returns {Hop[] | null}
 */
function routeTo(graph: SchemaGraph, table: string, root: string): Hop[] | null {
  const seen = new Set<string>([table]);
  let frontier: { at: string; path: Hop[] }[] = [{ at: table, path: [] }];

  while (frontier.length > 0) {
    const next: { at: string; path: Hop[] }[] = [];
    for (const node of frontier) {
      for (const key of graph.tables.get(node.at)?.foreignKeys ?? []) {
        const path = [...node.path, { column: key.from, parent: key.to, parentKey: key.toColumn }];
        if (key.to === root) return path;
        if (!seen.has(key.to) && graph.tables.has(key.to)) {
          seen.add(key.to);
          next.push({ at: key.to, path });
        }
      }
    }
    frontier = next;
  }

  return null;
}

/**
 * Every table scoped to `root`, deepest first, each with its route to it.
 *
 * "Scoped" means "reaches the root through foreign keys", at any depth - which is the property
 * that matters, not whether somebody remembered to add it to a list. The order is the child
 * before its parent, computed from the graph, so the statements can run as one batch.
 * @param {SchemaGraph} graph
 * @param {string} root
 * @returns {DeleteStep[]}
 */
function scopedTables(graph: SchemaGraph, root: string): DeleteStep[] {
  const steps: DeleteStep[] = [];
  for (const name of graph.tables.keys()) {
    if (name === root) continue;
    const route = routeTo(graph, name, root);
    if (route !== null) steps.push({ table: name, path: route });
  }

  // Children first: a table goes once nothing else still points at it.
  const remaining = new Map(steps.map((step) => [step.table, step]));
  const ordered: DeleteStep[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining.keys()].filter(
      (name) =>
        ![...remaining.keys()].some(
          (other) =>
            other !== name &&
            (graph.tables.get(other)?.foreignKeys ?? []).some((key) => key.to === name),
        ),
    );
    if (ready.length === 0) {
      // A cycle cannot be ordered by this rule; name order at least makes it repeatable. There
      // is none in the schema, and the A15 test would fail on a table it could not order.
      ordered.push(...[...remaining.values()].sort((a, b) => a.table.localeCompare(b.table)));
      break;
    }
    for (const name of ready.sort()) {
      const step = remaining.get(name);
      if (step !== undefined) ordered.push(step);
      remaining.delete(name);
    }
  }
  return ordered;
}

/**
 * The `DELETE` for one step, bound to one root value.
 *
 * A direct child of the root reads `column IN (SELECT key FROM root WHERE key = ?)`; a deeper
 * table nests the same shape through its parents. One generator, so a deep table needs no new
 * code and cannot be half-supported.
 * @param {DeleteStep} step
 * @param {string} root
 * @param {string} rootValue
 * @returns {{ sql: string, values: unknown[] }}
 */
function deleteStatement(step: DeleteStep, root: string, rootValue: string): { sql: string; values: unknown[] } {
  const [first] = step.path;
  const last = step.path[step.path.length - 1];
  if (first === undefined || last === undefined) throw new Error(`no route from ${step.table} to ${root}`);

  // Built from the innermost condition outwards: `id = ?` on the root, then one
  // `column IN (SELECT key FROM parent WHERE …)` per hop back towards the deleted table.
  let condition = `${last.parentKey} = ?`;
  for (let index = step.path.length - 1; index >= 0; index -= 1) {
    const hop = step.path[index];
    if (hop === undefined) break;
    condition = `${hop.column} IN (SELECT ${hop.parentKey} FROM ${hop.parent} WHERE ${condition})`;
  }

  return { sql: `DELETE FROM ${step.table} WHERE ${condition}`, values: [rootValue] };
}

/**
 * The plan for deleting everything a root row owns: `spaces`, or `users`.
 *
 * Statements are returned unbound so the caller can put them in one `db.batch` with whatever
 * else its own rules need (a successor's promotion, an attribution moving to the pod owner).
 * @param {Db} db
 * @param {string} root
 * @param {string} rootValue
 * @returns {Promise<{ sql: string, values: unknown[] }[]>}
 */
export async function deletionPlan(db: Db, root: string, rootValue: string): Promise<{ sql: string; values: unknown[] }[]> {
  const graph = await readSchemaGraph(db);
  return scopedTables(graph, root).map((step) => deleteStatement(step, root, rootValue));
}

/**
 * The tables a plan would empty, without running it. The A15 test uses this to check the plan
 * against the schema, which is how a table that is pod-scoped but unhandled fails the suite.
 * @param {Db} db
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function scopedTableNames(db: Db, root: string): Promise<string[]> {
  const graph = await readSchemaGraph(db);
  return scopedTables(graph, root).map((step) => step.table);
}
