import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Audit gap A1 (fix round, lane C): how the Fontshare fonts are credited.
 *
 * The fonts are used with the font maker's permission, given to the project owner (the owner
 * confirmed it on 2026-12-14). The notices say exactly that, never that confirmation is still
 * pending, and never that the ITF licence itself allows redistributing the font files. The fonts stay: this test also checks that they were not removed.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const FONTS = join(ROOT, "public", "app", "fonts");
const ITF_FAMILIES = ["array", "supreme", "azeret-mono", "clash-display", "satoshi", "cabinet-grotesk", "general-sans"];

/** What the licence file says before its own, unmodified text begins. */
function noteOf(family: string): string {
  const text = readFileSync(join(FONTS, family, "LICENCE.txt"), "utf8");
  const divider = text.indexOf("------------------------------------------------------------------------");
  assert.ok(divider > 0, `${family}/LICENCE.txt lost the line that separates our note from the licence text`);
  return text.slice(0, divider);
}

const CLAIMS_THE_LICENCE_ALLOWS_IT =
  /licence (itself )?(permits|allows|says so)|which the licence permits|permitted and\s+recommended|terms allow it|confirmed[^.]*(fine|allow)/i;

test("A1: each ITF font folder's note says the fonts are used with the font maker's permission, given to the project owner", () => {
  for (const family of ITF_FAMILIES) {
    const note = noteOf(family);
    assert.match(note, /font maker's permission/i, `${family}: the note does not credit the font maker's permission`);
    assert.match(note, /given to the project\s+owner/i, `${family}: the note does not say to whom the permission was given`);
    assert.doesNotMatch(note, /pending/i, `${family}: the note still says the permission is pending`);
    assert.doesNotMatch(note, CLAIMS_THE_LICENCE_ALLOWS_IT, `${family}: the note claims the ITF licence allows redistribution`);
  }
});

test("A1: THIRD-PARTY-NOTICES.md says the same, and never that the ITF licence allows redistribution", () => {
  const notices = readFileSync(join(ROOT, "THIRD-PARTY-NOTICES.md"), "utf8");
  const start = notices.indexOf("## Fonts");
  assert.ok(start >= 0, "no Fonts section");
  const end = notices.indexOf("\n## ", start + 5);
  const fonts = notices.slice(start, end < 0 ? undefined : end);
  assert.match(fonts, /font maker's permission/i);
  assert.match(fonts, /given to the project\s+owner/i);
  assert.doesNotMatch(fonts, /pending/i, "THIRD-PARTY-NOTICES.md still says the permission is pending");
  assert.doesNotMatch(fonts, CLAIMS_THE_LICENCE_ALLOWS_IT, "THIRD-PARTY-NOTICES.md claims the ITF licence allows redistribution");
  assert.doesNotMatch(fonts, /Self-hosting by end users/, "the self-hosting sentence is still quoted as permission");

  const design = readFileSync(join(ROOT, "design", "README.md"), "utf8");
  assert.doesNotMatch(design, /fine to use \(2026-12-11\), so the font files may be committed/, "design/README.md still presents the owner's confirmation as settled permission");
});

test("A1: the fonts are still there", () => {
  for (const family of [...ITF_FAMILIES, "jetbrains-mono"]) {
    const files = readdirSync(join(FONTS, family)).filter((name) => name.endsWith(".woff2"));
    assert.ok(files.length > 0, `${family}: the font files were removed`);
  }
  assert.ok(existsSync(join(FONTS, "jetbrains-mono", "LICENSE.txt")));
});
