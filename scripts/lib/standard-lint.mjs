/**
 * Helpers the three Standard lint scripts share (scripts/bundle_lint.mjs, g2_scan.mjs and
 * leak_sweep.mjs): the one argument they take, the extensions they read, and the walk that
 * collects the files to read. Each used to carry its own copy, so a change to one (a new
 * extension, a skipped folder) had to be made three times and was easy to make twice.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** What the lint scripts read: the text a Standard is made of. */
export const TEXT_EXT = new Set([".md", ".json", ".txt", ".yaml", ".yml"]);

/** A licence file is read as text whatever its extension. */
export const WHOLE_FILE_EXEMPT = new Set(["LICENSE"]);

/**
 * Read `--standard <dir>` from the arguments. Anything else is a usage error: the usage line is
 * printed and the process exits 2, as every one of the scripts did on its own.
 * @param {string[]} argv the arguments after the script name
 * @param {string} usage the usage line to print on a bad argument
 * @returns {string | null} the directory named, or null for the default
 */
export function parseStandardArg(argv, usage) {
  let standard = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--standard") {
      standard = argv[i + 1] ?? null;
      i += 1;
    } else {
      console.error(`unknown argument: ${argv[i]}`);
      console.error(usage);
      process.exit(2);
    }
  }
  return standard;
}

/**
 * Every text file under a folder (by extension, plus the licence file), skipping `.git`.
 * A folder that does not exist has no files.
 * @param {string} dir
 * @param {string[]} [files]
 * @returns {string[]} absolute paths
 */
export function walkTextFiles(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === ".git") continue;
      walkTextFiles(full, files);
    } else if (entry.isFile()) {
      const dot = entry.name.lastIndexOf(".");
      const ext = dot === -1 ? "" : entry.name.slice(dot).toLowerCase();
      if (TEXT_EXT.has(ext) || WHOLE_FILE_EXEMPT.has(entry.name)) files.push(full);
    }
  }
  return files;
}
