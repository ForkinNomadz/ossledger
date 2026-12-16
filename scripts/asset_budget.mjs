#!/usr/bin/env node
/**
 * Asset budget: the interface's files against the limits the preflight measured.
 *
 * docs/evidence/M2u/preflight.txt set the budget this phase is held to:
 *   Worker bundle under 256 KiB uncompressed   (reported by `wrangler deploy --dry-run`)
 *   any single asset file under 128 KiB
 *   code and styles under 512 KiB
 *   fonts under 768 KiB (they were fetched at build time when the budget was set; the
 *   owner confirmed the licence and they are committed now, so they are measured here
 *   rather than excluded)
 *
 * Static assets are served by Cloudflare's asset layer, so these sizes cost no Worker CPU
 * and no request from the free tier's daily budget; the budget exists to keep the page
 * fast and to catch a file that has quietly grown into something that should be split.
 *
 *   node scripts/asset_budget.mjs          # report, exit 1 if over budget
 *   node scripts/asset_budget.mjs --json   # machine-readable
 */

import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const PUBLIC = join(ROOT, "public");
const JSON_OUT = process.argv.includes("--json");

const LIMITS = {
  file: 128 * 1024,
  /**
   * Everything except the font files.
   *
   * 512 KiB was the figure the preflight measured. Screens added later took the interface past
   * it - the pod's Credits and Rotation tabs, then Activity, Metrics and Leaderboard, then the
   * pod's Discord channel, the agent endpoint's guide and the How it works reader - so the budget
   * moved with each addition: 640 KiB, then 704 KiB from 2026-12-15 by the owner, leaving room
   * for the next screen. The tree measured 664.2 KiB at that point; nothing unused was found to
   * trim.
   */
  total: 704 * 1024,
  /** The committed faces, fifteen of them at about 25 KiB each. */
  fonts: 768 * 1024,
  worker: 256 * 1024,
};

/** @type {string[]} */
const fontFiles = [];

/**
 * @param {string} dir
 * @param {string[]} [out]
 */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Fonts are measured on their own line (LIMITS.fonts): they are committed, and
      // their weight should not hide a stylesheet or a client module that grew.
      if (entry.name === "fonts") {
        fontFiles.push(...walk(path));
        continue;
      }
      walk(path, out);
    } else {
      out.push(path);
    }
  }
  return out;
}

const files = walk(PUBLIC)
  .map((path) => ({ path: relative(ROOT, path), bytes: statSync(path).size }))
  .sort((a, b) => b.bytes - a.bytes);

const total = files.reduce((sum, file) => sum + file.bytes, 0);
const fonts = fontFiles
  .map((path) => ({ path: relative(ROOT, path), bytes: statSync(path).size }))
  .filter((file) => file.path.endsWith(".woff2"))
  .sort((a, b) => a.path.localeCompare(b.path));
const fontTotal = fonts.reduce((sum, file) => sum + file.bytes, 0);
const oversized = [...files, ...fonts].filter((file) => file.bytes > LIMITS.file);
const over = total > LIMITS.total || fontTotal > LIMITS.fonts || oversized.length > 0;

const kib = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;

if (JSON_OUT) {
  console.log(JSON.stringify({ files, fonts, total, fontTotal, limits: LIMITS, over }, null, 2));
} else {
  console.log("Asset budget (public/)");
  console.log("");
  for (const file of files) console.log(`  ${kib(file.bytes).padStart(10)}  ${file.path}`);
  console.log("");
  console.log(`  ${kib(total).padStart(10)}  code, styles and shaders, against ${kib(LIMITS.total)}`);
  console.log("");
  console.log(`  ${fonts.length} font files`);
  console.log(`  ${kib(fontTotal).padStart(10)}  fonts, against ${kib(LIMITS.fonts)}`);
  console.log(`  ${kib(LIMITS.file).padStart(10)}  per-file limit`);
  console.log("");
  console.log(over ? "OVER BUDGET" : "within budget");
}

process.exit(over ? 1 : 0);
