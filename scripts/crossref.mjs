#!/usr/bin/env node
/**
 * G6 - cross-reference check (docs/tech-spec.md gates table; caller: scripts/gate.sh).
 *
 * Every FR, NFR, A-test, gate and D-number cited anywhere in the docs must exist
 * where it is defined. Without this, a spec pack slowly fills with references to
 * requirements and tests that were renamed or never written, and a phase report
 * can claim a gate against a number that means nothing.
 *
 * Definitions are read from the files that own them, never from a copy:
 *   FR, NFR  -> docs/prd.md          (- **FR3 Metrics**: ...)
 *   A, G     -> docs/tech-spec.md    (test matrix and gates tables)
 *   D        -> docs/decisions.md    (## D7 - ...)
 *
 * Exit: 0 consistent, 1 dangling citation or numbering gap.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const read = (relPath) => readFileSync(join(ROOT, relPath), "utf8");

const DEFINITIONS = new Map([
  [
    "FR",
    {
      source: "docs/prd.md",
      ids: [...read("docs/prd.md").matchAll(/^- \*\*(FR\d+) /gm)].map((m) => m[1]),
    },
  ],
  [
    "NFR",
    {
      source: "docs/prd.md",
      ids: [...read("docs/prd.md").matchAll(/^- \*\*(NFR\d+) /gm)].map((m) => m[1]),
    },
  ],
  [
    "A",
    {
      source: "docs/tech-spec.md",
      ids: [...read("docs/tech-spec.md").matchAll(/^\| (A\d+[a-z]?) \|/gm)].map((m) => m[1]),
    },
  ],
  [
    "G",
    {
      source: "docs/tech-spec.md",
      ids: [...read("docs/tech-spec.md").matchAll(/^\| (G\d) /gm)].map((m) => m[1]),
    },
  ],
  [
    "D",
    {
      source: "docs/decisions.md",
      ids: [...read("docs/decisions.md").matchAll(/^## (D\d+[a-z]?)\s/gm)].map((m) => m[1]),
    },
  ],
]);

const defined = new Set();
for (const entry of DEFINITIONS.values()) {
  for (const id of entry.ids) defined.add(id);
}

/**
 * A lettered family also satisfies its parent number: the test matrix defines
 * A7a/A7b/A7c and the docs legitimately write "A7a-c" or "A7" to mean the whole
 * family. The reverse does not hold - A7 alone never satisfies A7b.
 */
const families = new Map(); // parent id -> [lettered ids]
for (const id of defined) {
  const match = /^([A-Z]+\d+)([a-z])$/.exec(id);
  if (!match) continue;
  const parent = match[1];
  const members = families.get(parent) ?? [];
  members.push(id);
  families.set(parent, members);
}

const resolves = (id) => defined.has(id) || families.has(id);

/** Markdown files that cite ids: docs/**, plus the two root files. */
function markdownFiles() {
  const files = ["AGENTS.md", "README.md"].map((name) => join(ROOT, name));

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(full);
      }
    }
  };
  walk(join(ROOT, "docs"));
  return files;
}

const CITATION = /\b(NFR\d+|FR\d+|A\d+[a-z]?|G\d|D\d+[a-z]?)\b/g;

const cited = new Map(); // id -> [file:line]
const dangling = [];
const danglingSeen = new Set();

for (const file of markdownFiles()) {
  const rel = relative(ROOT, file);
  const lines = readFileSync(file, "utf8").split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    CITATION.lastIndex = 0;
    let match;
    while ((match = CITATION.exec(line)) !== null) {
      const id = match[1];
      const where = `${rel}:${i + 1}`;
      const at = cited.get(id) ?? [];
      at.push(where);
      cited.set(id, at);
      if (!resolves(id)) {
        const key = `${where}:${id}`;
        if (danglingSeen.has(key)) continue;
        danglingSeen.add(key);
        dangling.push({ id, where });
      }
    }
  }
}

/** A1..A23 and G1..G6 must be complete - a gap means a renumbered test. */
const gaps = [];
for (const [prefix, entry] of DEFINITIONS) {
  if (prefix === "FR" || prefix === "NFR" || prefix === "D") continue;
  const numbers = new Set(entry.ids.map((id) => Number.parseInt(id.replace(/^[A-Z]+/, ""), 10)));
  const max = Math.max(...numbers);
  for (let n = 1; n <= max; n += 1) {
    if (!numbers.has(n)) gaps.push(`${prefix}${n} is missing from ${entry.source} (numbering gap before ${prefix}${max})`);
  }
}

const neverCited = [...defined].filter((id) => !cited.has(id)).sort();

let failed = false;

if (dangling.length > 0) {
  failed = true;
  console.error(`G6 cross-reference: FAIL - ${dangling.length} citation(s) point at nothing`);
  for (const item of dangling) console.error(`  ${item.where}  cites ${item.id}, which is not defined`);
}

if (gaps.length > 0) {
  failed = true;
  console.error(`G6 cross-reference: FAIL - ${gaps.length} numbering gap(s)`);
  for (const gap of gaps) console.error(`  ${gap}`);
}

const counted = [...DEFINITIONS].map(([prefix, entry]) => `${prefix}=${entry.ids.length}`).join(" ");

if (!failed) {
  const citedTotal = [...cited.keys()].filter((id) => resolves(id)).length;
  console.log(
    `G6 cross-reference: clean - defines ${counted}; ${citedTotal} distinct ids cited across ${markdownFiles().length} markdown files; 0 dangling`,
  );
  if (neverCited.length > 0) {
    console.log(`  note: defined but never cited: ${neverCited.join(", ")}`);
  }
  process.exit(0);
}

process.exit(1);
