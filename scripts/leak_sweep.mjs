#!/usr/bin/env node
/**
 * Leak sweep for a public skill folder (the Contributor Standard lives in contributor-standard/).
 *
 *   node scripts/leak_sweep.mjs [--standard <dir>]
 *
 * A wider sweep than G2: the folder is meant to be copied into anyone's agent setup, so anything
 * that looks like private context is a finding. The classes below ship with the script:
 *
 *   home-path        an absolute home path
 *   private-home     a reference to a harness directory (a dot-directory such as `.hermes`)
 *   internal-id      an internal ticket or board identifier (`t_` plus hex)
 *   private-term     any term listed, one per line, in `scripts/private-terms.txt` (gitignored;
 *                    never committed) or given in `OSSLEDGER_PRIVATE_TERMS` (comma-separated)
 *
 * Attribution lines are exempt exactly as G2 exempts them (the credit sentence only), and every
 * exemption is printed. Everything else is a finding, including a private convention hidden in a
 * notice file.
 *
 * Exit: 0 no findings, 1 findings, 2 bad usage.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { WHOLE_FILE_EXEMPT, parseStandardArg, walkTextFiles } from "./lib/standard-lint.mjs";

const standardArg = parseStandardArg(process.argv.slice(2), "usage: node scripts/leak_sweep.mjs [--standard <dir>]");
const STANDARD = resolve(standardArg ?? "contributor-standard");
if (!existsSync(STANDARD)) {
  console.error(`leak sweep: no Standard folder at ${STANDARD}`);
  process.exit(2);
}

/** Project-specific terms are never committed. One per line in scripts/private-terms.txt, or a
 * comma-separated list in OSSLEDGER_PRIVATE_TERMS. */
function privateTermClasses() {
  const terms = [];
  const file = new URL("./private-terms.txt", import.meta.url);
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const term = line.trim();
      if (term && !term.startsWith("#")) terms.push(term);
    }
  }
  for (const term of (process.env.OSSLEDGER_PRIVATE_TERMS ?? "").split(",")) {
    if (term.trim()) terms.push(term.trim());
  }
  return terms.map((term, index) => ({
    id: `private-term-${index + 1}`,
    re: new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"),
  }));
}

const CLASSES = [
  { id: "home-path", re: /(?:~\/|\/home\/|\/Users\/|\/root\/)[A-Za-z0-9._-]*/g },
  { id: "private-home", re: /\.hermes[A-Za-z0-9._/-]*/g },
  { id: "internal-id", re: /\bt_[0-9a-f]{6,}\b/g },
  ...privateTermClasses(),
];

// A credit line may sit in a list, so a leading bullet is allowed. The exemption is still the credit
// sentence only: anything after it on the same line is scanned.
const ATTRIBUTION_LINES = [
  /^\s*(?:[-*]\s*)?Author credit: [^\n]*?\.\s?/i,
  /^\s*(?:[-*]\s*)?Copyright \(c\) \d{4} [^\n]*?\.\s?/i,
  /^\s*(?:[-*]\s*)?Original (?:composition|operational synthesis)[^\n]*?\.\s?/i,
  /^\s*(?:[-*]\s*)?(?:author|maintainer): [^\n]*$/i,
];

const findings = [];
const exemptions = [];
let scanned = 0;

for (const path of walkTextFiles(STANDARD)) {
  const info = statSync(path);
  if (info.size === 0) continue;
  const rel = relative(STANDARD, path);
  if (WHOLE_FILE_EXEMPT.has(path.split("/").pop())) {
    exemptions.push(`${rel}: whole file exempt (licence text only)`);
    continue;
  }
  scanned += 1;
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((rawLine, index) => {
      let line = rawLine;
      for (const re of ATTRIBUTION_LINES) {
        const hit = re.exec(line);
        if (!hit) continue;
        exemptions.push(`${rel}:${index + 1} attribution line kept: ${hit[0].trim().slice(0, 80)}`);
        line = " ".repeat(hit.index) + " ".repeat(hit[0].length) + line.slice(hit.index + hit[0].length);
        break;
      }
      for (const rule of CLASSES) {
        rule.re.lastIndex = 0;
        let match;
        while ((match = rule.re.exec(line)) !== null) {
          findings.push({ rel, line: index + 1, id: rule.id, value: match[0] });
          if (match[0].length === 0) break;
        }
      }
    });
}

console.log(`leak sweep: ${relative(process.cwd(), STANDARD) || STANDARD} - ${scanned} text files, ${CLASSES.length} classes`);
for (const exemption of exemptions) console.log(`  EXEMPT ${exemption}`);

if (findings.length === 0) {
  console.log(`leak sweep: clean - 0 findings in ${scanned} files`);
  process.exit(0);
}
console.error(`leak sweep: ${findings.length} finding(s)`);
for (const finding of findings) {
  console.error(`  ${finding.rel}:${finding.line}  [${finding.id}]  "${finding.value}"`);
}
process.exit(1);
