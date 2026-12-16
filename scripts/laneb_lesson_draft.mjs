#!/usr/bin/env node
/**
 * The dry-run lesson draft (M6): what one approved lesson would actually publish, produced by
 * the same functions the Worker uses, with no GitHub call anywhere in it.
 *
 *   node scripts/laneb_lesson_draft.mjs
 *
 * It writes `docs/evidence/lessons-draft/<id>.md` (the file that would be committed on the
 * `lessons/<id>` branch) and prints where it went. The input is a realistic lesson written in
 * a member's own words, including the things that must not travel: a repository name, a
 * maintainer's login, a link, an issue number and a commit sha.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { anonymise, draftBody } from "../src/lessons.ts";
import { pathForTarget } from "../src/upstream.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const ID = "dry-run-1";

/** The member's own words, with everything identifying in them on purpose. */
const RAW = [
  "I opened a pull request against acme/rocket before reading its CONTRIBUTING file.",
  "maintainer-ana asked for changes twice in the same day, and I pushed to @maintainer-ana's review",
  "comment thread instead of the branch, which made the diff harder to read.",
  "Next time: read the contributing rules first, ask in issue #412 which branch to target, and",
  "rebase onto the current base (the commit was c1b2c3d4e5f6) before requesting review again.",
  "The discussion is at https://github.com/acme/rocket/pull/412 for reference.",
].join(" ");

// The people the platform already knows about on this member's pull requests: the reviewer who
// asked for changes. The dry run passes them the same way the opt-in route builds them.
const anonymised = anonymise(RAW, { login: "fixture-dev", repo: "acme/rocket", people: ["maintainer-ana"] });
const draft = draftBody({ id: ID, target: "bundle", text: anonymised, repoRef: "a public repository" });

const outDir = join(ROOT, "docs", "evidence", "lessons-draft");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, `${ID}.md`);
writeFileSync(outPath, draft);

const leaked = ["acme", "rocket", "maintainer-ana", "fixture-dev", "github.com", "#412", "c1b2c3d4e5f6"].filter((needle) =>
  draft.includes(needle),
);

console.log(`The draft a bundle lesson would publish: docs/evidence/lessons-draft/${ID}.md`);
console.log(`It would land at ${pathForTarget("bundle", ID)} on branch lessons/${ID}.`);
console.log(leaked.length === 0 ? "Anonymisation: clean (nothing identifying is in the draft)." : `Anonymisation LEAKED: ${leaked.join(", ")}`);
if (leaked.length > 0) process.exitCode = 1;
