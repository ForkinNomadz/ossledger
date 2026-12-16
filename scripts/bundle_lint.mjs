#!/usr/bin/env node
/**
 * Structural lint for the OSS Contributor Standard (docs/tech-spec.md, "Standard layout").
 *
 *   node scripts/bundle_lint.mjs [--standard <dir>]      (default: ./contributor-standard)
 *
 * The Standard is one folder in this repository (D20), so this lint owns the contract the host
 * repository used to enforce, plus the ones the move creates:
 *
 *   1. one LICENSE and one NOTICE.md at the folder root, no per-skill copies
 *   2. LICENSE is byte-for-byte the recorded text: the sha256 is the contract, so prose cannot be
 *      appended to a licence file
 *   3. bundle.json and persona.json agree on the members in procedure order, every member has a
 *      SKILL.md whose frontmatter name matches its directory, every skill directory is a member, and
 *      each member carries the five required sections
 *   4. every rule in contributor.md has a unique id, a real body and the marker `yields-to: target-repo`;
 *      all nine public gates are present
 *   5. every relative markdown link resolves, and no link escapes the folder (self-containment)
 *   6. the route table in the workflow skill names only real members, and every other member is
 *      reachable from it
 *
 * Exit: 0 clean, 1 any failure, 2 bad usage.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { parseStandardArg } from "./lib/standard-lint.mjs";

const standardArg = parseStandardArg(process.argv.slice(2), "usage: node scripts/bundle_lint.mjs [--standard <dir>]");

const STANDARD = resolve(standardArg ?? "contributor-standard");
const problems = [];
const notes = [];
const fail = (message) => problems.push(message);
const read = (rel) => readFileSync(join(STANDARD, rel), "utf8");
const has = (rel) => existsSync(join(STANDARD, rel)) && statSync(join(STANDARD, rel)).isFile();

if (!existsSync(STANDARD)) {
  console.error(`structural lint: no Standard folder at ${STANDARD}`);
  process.exit(1);
}

const EXPECTED_LICENCE_SHA256 = "53b1fbe1cc8bc1c73b26134a01739227be8babfd97513a717783b67e3522c742";
const PUBLIC_GATES = ["S1", "S2", "C1", "C2", "C3", "T1", "L1", "B1", "F1"];
const REQUIRED_SECTIONS = ["When to use", "Method", "Stop conditions", "Completion", "Provenance"];
const WORKFLOW = "skills/oss-contribution-workflow";
const CONTRIBUTOR = `${WORKFLOW}/references/contributor.md`;

// ---------------------------------------------------------------- licence + notice
if (!has("LICENSE")) {
  fail("missing LICENSE at the folder root");
} else {
  const digest = createHash("sha256").update(readFileSync(join(STANDARD, "LICENSE"))).digest("hex");
  if (digest !== EXPECTED_LICENCE_SHA256) {
    fail(`LICENSE is not the recorded text: sha256 ${digest} != ${EXPECTED_LICENCE_SHA256}`);
  } else {
    notes.push(`LICENSE sha256 ${digest.slice(0, 16)}... matches the recorded text`);
  }
}
if (!has("NOTICE.md")) fail("missing NOTICE.md at the folder root");

const walk = (rel, out = []) => {
  for (const entry of readdirSync(join(STANDARD, rel), { withFileTypes: true })) {
    const child = rel ? join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) walk(child, out);
    else out.push(child);
  }
  return out;
};
const allFiles = walk("");

const ROOT_ALLOWED = new Set(["LICENSE", "NOTICE.md"]);
for (const stray of allFiles.filter((f) => !ROOT_ALLOWED.has(f) && /(^|\/)(LICENSE|NOTICE\.md|NOTICE)$/.test(f))) {
  fail(`${stray}: one LICENSE and one NOTICE.md live at the folder root; per-skill copies are not allowed`);
}

// ---------------------------------------------------------------- members
if (!has("bundle.json")) fail("missing bundle.json");
if (!has("persona/persona.json")) fail("missing persona/persona.json");

let members = [];
let copied = [];
if (has("bundle.json") && has("persona/persona.json")) {
  const bundle = JSON.parse(read("bundle.json"));
  const persona = JSON.parse(read("persona/persona.json"));

  if (bundle.status !== "draft") fail(`bundle.json status is "${bundle.status}", expected "draft"`);
  if (bundle.persona !== "oss-contributor") fail(`bundle.json persona is "${bundle.persona}"`);
  if (!Array.isArray(bundle.members) || bundle.members.length === 0) fail("bundle.json has no members");

  members = bundle.members ?? [];
  copied = bundle.copied_members ?? [];
  for (const member of copied) {
    if (!members.includes(member)) fail(`bundle.json lists "${member}" as copied but it is not a member`);
  }
  if (members.length > 13) fail(`bundle.json lists ${members.length} members; the cap is 13`);
  if (new Set(members).size !== members.length) fail("bundle.json lists a member twice");
  if (JSON.stringify(persona.members) !== JSON.stringify(members)) {
    fail(
      `persona.json members disagree with bundle.json:\n    bundle:  ${JSON.stringify(members)}\n    persona: ${JSON.stringify(persona.members)}`,
    );
  }
  if (persona.status !== "draft") fail(`persona.json status is "${persona.status}", expected "draft"`);

  for (const member of members) {
    const skillPath = `skills/${member}/SKILL.md`;
    if (!has(skillPath)) {
      fail(`${member}: listed in bundle.json but ${skillPath} does not exist`);
      continue;
    }
    const text = read(skillPath);
    if (!text.startsWith("---\n")) {
      fail(`${skillPath}: no frontmatter`);
      continue;
    }
    const end = text.indexOf("\n---\n", 4);
    if (end === -1) {
      fail(`${skillPath}: unterminated frontmatter`);
      continue;
    }
    const header = text.slice(4, end);
    const nameLine = header.split("\n").find((line) => line.startsWith("name:"));
    const declared = (nameLine ?? "").replace(/^name:\s*/, "").replace(/^"|"$/g, "").trim();
    if (declared !== member) fail(`${skillPath}: frontmatter name is "${declared}", directory is "${member}"`);
    if (!/^description:/m.test(header)) fail(`${skillPath}: no description in the frontmatter`);
    // The five-section shape is required of members written for this Standard. Skills copied unchanged
    // from a public collection keep their original method and headings; only their provenance is new.
    if (!copied.includes(member)) {
      for (const section of REQUIRED_SECTIONS) {
        if (!new RegExp(`^## ${section}`, "m").test(text)) fail(`${skillPath}: no "## ${section}" section`);
      }
    } else if (!/^#{1,2} .*(prov|attribut|origin)/im.test(read("NOTICE.md"))) {
      fail(`NOTICE.md does not record the origin of the copied member ${member}`);
    }
  }

  if (existsSync(join(STANDARD, "skills"))) {
    for (const dir of readdirSync(join(STANDARD, "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)) {
      if (!members.includes(dir)) fail(`skills/${dir}: directory exists but is not a member in bundle.json`);
    }
  }
}

// ---------------------------------------------------------------- precedence document
const ruleHeading = /^#### ([A-Z]\d+) — (.+)$/;
const yieldsMarker = /^yields-to:\s*target-repo\s*$/;
if (!has(CONTRIBUTOR)) {
  fail(`missing ${CONTRIBUTOR} (the precedence document)`);
} else {
  const rules = new Map();
  let current = null;
  read(CONTRIBUTOR)
    .split("\n")
    .forEach((line, index) => {
      const heading = ruleHeading.exec(line);
      if (heading) {
        const [, id] = heading;
        if (rules.has(id)) fail(`${CONTRIBUTOR}:${index + 1} duplicate rule id ${id}`);
        current = { id, start: index, body: [], markerAt: null };
        rules.set(id, current);
        return;
      }
      if (current === null) return;
      if (line.startsWith("## ") || line.startsWith("#### ")) {
        current = null;
        return;
      }
      if (yieldsMarker.test(line.trim())) {
        if (current.markerAt !== null) {
          fail(`${CONTRIBUTOR}:${index + 1} rule ${current.id} carries the marker twice`);
        }
        current.markerAt = index + 1;
        return;
      }
      current.body.push(line);
    });

  for (const rule of rules.values()) {
    if (rule.markerAt === null) fail(`${CONTRIBUTOR}:${rule.start + 1} rule ${rule.id} has no yields-to marker`);
    if (rule.body.join("\n").trim().length < 60) fail(`${CONTRIBUTOR}:${rule.start + 1} rule ${rule.id} has no body`);
  }
  for (const gate of PUBLIC_GATES) {
    if (!rules.has(gate)) fail(`${CONTRIBUTOR} is missing public gate ${gate}`);
  }
  if (rules.size > PUBLIC_GATES.length) {
    notes.push(`${rules.size} rule ids: the nine public gates plus ${rules.size - PUBLIC_GATES.length} bundle-specific`);
  }
}

// ---------------------------------------------------------------- links + self-containment
const linkRe = /\[[^\]]*\]\(([^)\s]+)\)/g;
let linksChecked = 0;
for (const rel of allFiles.filter((file) => file.endsWith(".md"))) {
  const text = read(rel);
  for (const match of text.matchAll(linkRe)) {
    const target = match[1].replace(/^<|>$/g, "").split("#")[0];
    if (!target || /^(https?:|mailto:)/i.test(target)) continue;
    linksChecked += 1;
    const resolved = resolve(STANDARD, rel, "..", decodeURIComponent(target));
    if (!resolved.startsWith(STANDARD + sep) && resolved !== STANDARD) {
      fail(`${rel}: link escapes the folder: ${match[1]}`);
      continue;
    }
    if (!existsSync(resolved)) fail(`${rel}: link does not resolve: ${match[1]}`);
  }
}
notes.push(`${linksChecked} relative link(s) all resolve inside the folder`);

// ---------------------------------------------------------------- route table
const workflowSkill = `${WORKFLOW}/SKILL.md`;
if (!has(workflowSkill)) {
  fail(`missing ${workflowSkill}`);
} else {
  const text = read(workflowSkill);
  const start = text.indexOf("## Route table");
  if (start === -1) {
    fail(`${workflowSkill}: no route table (the persona relies on it to choose a member)`);
  } else {
    const next = text.indexOf("\n## ", start + 3);
    const table = text.slice(start, next === -1 ? text.length : next);
    const named = new Set([...table.matchAll(/\]\(\.\.\/([a-z0-9-]+)\/SKILL\.md\)/g)].map((match) => match[1]));
    for (const member of named) {
      if (!members.includes(member)) fail(`${workflowSkill}: route table names "${member}", not a member`);
    }
    for (const member of members) {
      if (member !== "oss-contribution-workflow" && !named.has(member)) {
        fail(`${workflowSkill}: member "${member}" is not reachable from the route table`);
      }
    }
    notes.push(`route table reaches ${named.size} member(s)`);
  }
}

// ---------------------------------------------------------------- report
console.log(`structural lint: ${relative(process.cwd(), STANDARD) || STANDARD}`);
if (members.length) console.log(`  members: ${members.length} -> ${members.join(", ")}`);
for (const note of notes) console.log(`  note: ${note}`);
if (problems.length === 0) {
  console.log("structural lint: clean - 0 findings");
  process.exit(0);
}
console.error(`structural lint: FAIL - ${problems.length} finding(s)`);
for (const problem of problems) console.error(`  ${problem}`);
process.exit(1);
