#!/usr/bin/env node
/**
 * The gate's rule about skipped tests (follow-up job 6): a skipped test is never a pass for the
 * rule it was written to hold. A test may be skipped only for a reason listed in
 * `scripts/allowed-skips.txt`; any other skip fails the gate, so a missing optional dependency
 * cannot quietly turn a rule off while everything still reports green.
 *
 *   node scripts/check_skips.mjs <log> [<log> ...]
 *
 * Reads the output of `node --test` and of `python -m unittest -v`. Exit 0 when every skip is
 * allow-listed (or there are none), 1 otherwise.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ALLOW_FILE = fileURLToPath(new URL("./allowed-skips.txt", import.meta.url).toString());

/** The allow-list: one reason substring per line; blank lines and `#` comments are ignored. */
export function readAllowList(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/**
 * Every skipped test in a log, with its reason.
 * @param {string} log
 * @returns {{ test: string, reason: string }[]}
 */
export function findSkips(log) {
  const skips = [];
  for (const line of log.split("\n")) {
    // unittest -v: `test_x (mod.Class.test_x) ... skipped 'the reason'`
    const unittest = /^(.*?)\s+\.\.\.\s+skipped\s+'(.*)'\s*$/.exec(line);
    if (unittest !== null) {
      skips.push({ test: (unittest[1] ?? "").trim(), reason: unittest[2] ?? "" });
      continue;
    }
    // node --test spec reporter: `﹣ name (0.1ms) # the reason` (or `# SKIP` with none given)
    const node = /^\s*﹣\s+(.*?)(?:\s+\([\d.]+ms\))?\s+#\s*(.*)$/.exec(line);
    if (node !== null) {
      const reason = (node[2] ?? "").trim();
      skips.push({ test: (node[1] ?? "").trim(), reason: reason === "SKIP" ? "" : reason });
    }
  }
  return skips;
}

/**
 * The skips that are not allow-listed.
 * @param {{ test: string, reason: string }[]} skips
 * @param {string[]} allowed
 */
export function unallowedSkips(skips, allowed) {
  return skips.filter((skip) => !allowed.some((reason) => skip.reason.includes(reason)));
}

/**
 * The skip count a runner's own summary declares (`ℹ skipped N` from node, `skipped=N` from
 * unittest), or 0. A skip the line parser could not read still shows up here, so a runner whose
 * output format changes cannot hide a skip from the gate.
 * @param {string} log
 * @returns {number}
 */
export function declaredSkips(log) {
  const node = /^ℹ skipped (\d+)/m.exec(log);
  const python = /\(.*?skipped=(\d+).*?\)/.exec(log);
  return Number(node?.[1] ?? 0) + Number(python?.[1] ?? 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const logs = process.argv.slice(2);
  if (logs.length === 0) {
    console.error("usage: node scripts/check_skips.mjs <log> [<log> ...]");
    process.exit(2);
  }
  const allowed = readAllowList(readFileSync(ALLOW_FILE, "utf8"));
  const all = [];
  let unattributed = 0;
  for (const file of logs) {
    const text = readFileSync(file, "utf8");
    const found = findSkips(text);
    all.push(...found);
    unattributed += Math.max(0, declaredSkips(text) - found.length);
  }
  const bad = unallowedSkips(all, allowed);
  console.log(`skipped tests: ${all.length}, allow-listed: ${all.length - bad.length}, not allowed: ${bad.length}, unattributed: ${unattributed}`);
  for (const skip of bad) console.log(`  NOT ALLOWED  ${skip.test}  (${skip.reason === "" ? "no reason given" : skip.reason})`);
  if (unattributed > 0) console.log("  UNATTRIBUTED  a runner reported more skips than could be read from its output, so they cannot be checked");
  process.exit(bad.length === 0 && unattributed === 0 ? 0 : 1);
}
