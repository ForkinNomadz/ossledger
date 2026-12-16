#!/usr/bin/env node
/**
 * G2 - no personal or private references (docs/tech-spec.md gates table).
 *
 *   node scripts/g2_scan.mjs [--standard <dir>]        (default: ./contributor-standard)
 *
 * The Standard is public (D20), so nothing in it may carry the operator's private
 * context: no home paths, no Discord ids, no e-mail addresses, and no term from the private
 * term list (scripts/private-terms.txt or OSSLEDGER_PRIVATE_TERMS).
 *
 * Attribution is not a personal reference, but it is not a hole either. Exemptions are line-level:
 *
 *   - a LICENSE file is exempt as a whole file - it is licence text and nothing else;
 *   - in every other file, only attribution LINES are exempt:
 *       `Author credit: ...`             `Copyright (c) YYYY ...`
 *       `Original composition ...: ...`  `author: ...` / `maintainer: ...` (frontmatter)
 *     Every other line, including every other line of a NOTICE.md, is scanned. A personal
 *     convention hidden in a notice file fails, which is what the whole-file exemption missed;
 *
 * Every exemption is printed with its file, line and reason, so the allowance class can be audited
 * rather than trusted.
 *
 * Exit: 0 clean, 1 any finding.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { WHOLE_FILE_EXEMPT, parseStandardArg, walkTextFiles } from "./lib/standard-lint.mjs";

const standardArg = parseStandardArg(process.argv.slice(2), "usage: node scripts/g2_scan.mjs [--standard <dir>]");

const ROOT = resolve(standardArg ?? "contributor-standard");

/**
 * Project-specific terms (an operator's own name, private tool names) are never written into
 * this file. List one per line in `scripts/private-terms.txt` (gitignored), or set
 * `OSSLEDGER_PRIVATE_TERMS` to a comma-separated list. Each term becomes its own rule, so a hit
 * names the term it matched.
 */
function privateTermRules() {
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
    description: `private term "${term}"`,
    re: new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"),
  }));
}

const RULES = [
  { id: "home-path", description: "absolute home path", re: /\/home\/[A-Za-z0-9._-]+/g },
  { id: "discord-id", description: "Discord snowflake", re: /\b\d{17,20}\b/g },
  { id: "email-address", description: "e-mail address", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  ...privateTermRules(),
];

const ALLOWED_SPANS = [];

/** Whole-file exemption: the licence text, nothing else (the shared set, scripts/lib/standard-lint.mjs). */

/**
 * Line-level exemptions. Each pattern captures the CREDIT SENTENCE only - the rest of the line is
 * still scanned, so "Original composition: <name>. Always sign commits as <name>." fails on the
 * second half. The host repository's three attribution constructs are: "Author credit: ...",
 * "Copyright (c) YYYY ...", "Original composition / operational synthesis ...", plus the `author:`
 * frontmatter field.
 */
const ATTRIBUTION_LINES = [
  { id: "author-credit", re: /^\s*Author credit: [^\n]*?\.\s?/i },
  { id: "copyright", re: /^\s*Copyright \(c\) \d{4} [^\n]*?\.\s?/i },
  { id: "original-work", re: /^\s*Original (?:composition|operational synthesis)[^\n]*?\.\s?/i },
  { id: "frontmatter-field", re: /^\s*(?:author|maintainer): [^\n]*$/i },
];

/** The whole Standard folder: root files, the persona, and every member skill, copied members included. */
function standardFiles() {
  return walkTextFiles(ROOT);
}

const findings = [];
const allowances = [];
const exemptFiles = [];
let scanned = 0;

for (const path of standardFiles()) {
  const info = statSync(path);
  if (info.size === 0 || info.size > 1024 * 1024) continue;

  const rel = relative(ROOT, path);
  const basename = path.split("/").pop() ?? "";

  if (WHOLE_FILE_EXEMPT.has(basename)) {
    exemptFiles.push(rel);
    continue;
  }

  scanned += 1;

  readFileSync(path, "utf8")
    .split("\n")
    .forEach((rawLine, index) => {
      let line = rawLine;

      for (const exemption of ATTRIBUTION_LINES) {
        const hit = exemption.re.exec(line);
        if (!hit) continue;
        allowances.push(
          `${rel}:${index + 1} [${exemption.id}] ${hit[0].trim().slice(0, 90)}${hit[0].length < line.length ? " (rest of the line still scanned)" : ""}`,
        );
        line =
          " ".repeat(hit.index) + " ".repeat(hit[0].length) + line.slice(hit.index + hit[0].length);
        break;
      }

      for (const span of ALLOWED_SPANS) {
        if (!line.includes(span)) continue;
        allowances.push(`${rel}:${index + 1} [repo-url] "${span}"`);
        line = line.split(span).join(" ".repeat(span.length));
      }

      for (const rule of RULES) {
        rule.re.lastIndex = 0;
        let match;
        while ((match = rule.re.exec(line)) !== null) {
          findings.push({
            rel,
            line: index + 1,
            rule: rule.id,
            description: rule.description,
            value: match[0],
          });
          if (match[0].length === 0) break;
        }
      }
    });
}

function report(stream) {
  if (exemptFiles.length > 0) {
    stream(
      `G2 note: ${exemptFiles.length} whole file(s) exempt (licence text only): ${exemptFiles.join(", ")}`,
    );
  }
  if (allowances.length > 0) {
    stream(`G2 note: ${allowances.length} attribution line(s) exempt, listed not hidden:`);
    for (const entry of allowances) stream(`  ALLOWED ${entry}`);
  }
}

const scannedNote = `${scanned} scanned files, ${RULES.length} patterns`;

if (findings.length === 0) {
  console.log(`G2 no-personal-refs: clean - ${scannedNote}, 0 findings`);
  report(console.log);
  process.exit(0);
}

console.error(`G2 no-personal-refs: FAIL - ${findings.length} finding(s) in ${scannedNote}`);
report(console.error);
for (const finding of findings) {
  console.error(
    `  ${finding.rel}:${finding.line}  [${finding.rule}] ${finding.description}  "${finding.value}"`,
  );
}
process.exit(1);
