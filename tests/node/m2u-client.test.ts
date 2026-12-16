import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The interface's own acceptance, checked against the sources rather than a browser.
 *
 * Four rules from the brief can only be broken by writing the wrong code, so they are
 * checked here, on every run:
 *
 *   - pull-request titles, repository names and logins are rendered as text everywhere.
 *     The client has no markup-building call at all, so "as text" is not a habit, it is
 *     the only thing the code can do.
 *   - nothing is loaded from another origin.
 *   - a page is in the menu only if this phase builds it: there is no link to Find work,
 *     Pods, Lessons or Alerts anywhere.
 *   - the icons are the Keyline set, only the ones in use, with the MIT notice present.
 *
 * The markup scanner is proved by a planted failure below, and by
 * scripts/m2u_planted_failures.mjs against the real files.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const APP = join(ROOT, "public", "app");

/** Every family the three themes use, each with its own folder and its licence text. */
const FONT_FAMILIES = [
  "array",
  "supreme",
  "azeret-mono",
  "clash-display",
  "satoshi",
  "cabinet-grotesk",
  "general-sans",
  "jetbrains-mono",
];

function clientFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".js")) out.push(path);
    }
  };
  walk(APP);
  return out.sort();
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

/**
 * The markup scanner: the calls that would let a string become markup, plus the ways a
 * URL can leave the origin. Exported through the test file's own use so a planted defect
 * in any client module is caught by the same code path the real check uses.
 * @param {string} source
 * @param {string} name
 * @returns {string[]} the findings, empty when clean
 */
function scanMarkup(source: string, name: string): string[] {
  const findings: string[] = [];
  const forbidden = [
    /\.innerHTML\s*=/,
    /\.outerHTML\s*=/,
    /insertAdjacentHTML\s*\(/,
    /document\.write\s*\(/,
    /\beval\s*\(/,
    /new\s+Function\s*\(/,
    /setAttribute\s*\(\s*["']on/i,
    /javascript:/i,
  ];
  for (const pattern of forbidden) {
    const match = pattern.exec(source);
    if (match !== null) findings.push(`${name}: ${match[0]}`);
  }
  // A URL that would leave the origin. The SVG namespace is an identifier, not a
  // request, so it is the one absolute URL allowed.
  for (const match of source.matchAll(/https?:\/\/[^\s'"`)]+/g)) {
    if (match[0] === "http://www.w3.org/2000/svg") continue;
    findings.push(`${name}: ${match[0]}`);
  }
  return findings;
}

test("no client module can turn a string into markup", () => {
  const findings = clientFiles().flatMap((path) => scanMarkup(read(path), path.replace(ROOT, "")));
  assert.deepEqual(findings, [], `markup or an off-origin URL in the interface:\n${findings.join("\n")}`);
});

test("the markup scanner catches the defects it exists for", () => {
  // Each of these is one line a careless change could introduce; the scanner has to see
  // all of them, or the clean result above means nothing.
  const plants = [
    'node.innerHTML = "<b>" + pr.title + "</b>";',
    "node.outerHTML = markup;",
    'cell.insertAdjacentHTML("beforeend", html);',
    'document.write("<p>hi</p>");',
    'eval("1 + 1");',
    "const f = new Function(code);",
    'link.setAttribute("onclick", run);',
    'link.setAttribute("href", "javascript:void(0)");',
    'fetch("https://api.example.invalid/data");',
    "const ns = 'http://www.w3.org/1999/xhtml';",
  ];
  for (const plant of plants) {
    assert.ok(scanMarkup(plant, "planted").length > 0, `the scanner missed: ${plant}`);
  }
  // And it does not fire on the one absolute URL that is an identifier.
  assert.deepEqual(scanMarkup('const NS = "http://www.w3.org/2000/svg";', "icons").length, 0);
});

test("no link points at a page that does not exist", () => {
  // Each phase removes its own entry as its page lands: `#/pods` in M4, `#/alerts` and
  // `#/lessons` with lane B (M5, M6), and `#/work` in M4b. Search is the only one left - nothing
  // routes to it and nothing builds it, so a link to it would still be a dead button.
  const unbuilt = ["#/search"];
  const found = [];
  for (const path of clientFiles()) {
    const source = read(path);
    for (const href of unbuilt) {
      if (source.includes(`"${href}`) || source.includes(`'${href}`)) found.push(`${path.replace(ROOT, "")}: ${href}`);
    }
  }
  assert.deepEqual(found, [], `a link to a page that does not exist:\n${found.join("\n")}`);
});

test("the menu has every page the build has, in the design's order, and Pods for every member", () => {
  const router = read(join(APP, "router.js"));
  const navBlock = /export const NAV = \[([\s\S]*?)\n\];/.exec(router)?.[1] ?? "";
  const labels = [...navBlock.matchAll(/label:\s*"([^"]+)"/g)].map((match) => match[1]);
  // D21's order: Overview, Pull requests, Find work, Pods, Stats, then Lessons, Alerts, Settings,
  // and round T2's How it works beside Settings (the owner's dated line in D21).
  assert.deepEqual(labels, [
    "Overview",
    "Pull requests",
    "Find work",
    "Pods",
    "Stats",
    "Lessons",
    "Alerts",
    "Settings",
    "How it works",
  ]);
  assert.equal(labels.length, 9, "a page was added to the menu without a page module and a phase");

  for (const module of ["overview", "prs", "work", "pods", "stats", "lessons", "alerts", "how", "settings"]) {
    assert.ok(existsSync(join(APP, "pages", `${module}.js`)), `pages/${module}.js is missing`);
  }

  // T2-2: Pods is drawn for every member. The M4 rule (only in a pod) was overruled by the owner,
  // because the pod features live as tabs and a member without a pod could not learn they exist.
  const chrome = read(join(APP, "chrome.js"));
  assert.doesNotMatch(chrome, /hasPod/, "the menu still asks whether the member has a pod");
  assert.match(chrome, /for \(const entry of NAV\)/, "the menu is not built from the one list");
});

test("the icons are the ones in use, from the set named in the notice", () => {
  const icons = read(join(APP, "icons.js"));
  const used = [...icons.matchAll(/^  (?:["']?)([a-z-]+)(?:["']?): \{/gm)].map((match) => match[1]);
  // "users" arrived with the Pods page in M4, "compass" with Find work in M4b, "bell" with
  // Alerts in M5 and "open-book" with Lessons in M6 (both lane B). "help" arrived with the
  // How it works page in round T2.
  assert.deepEqual(used.sort(), [
    "bell",
    "chart-column",
    "check",
    "compass",
    "git-pull-request",
    "help",
    "layout-dashboard",
    "moon",
    "open-book",
    "settings",
    "sun",
    "users",
  ]);

  // Icons for pages that do not exist must not be sitting in the file.
  for (const unused of ["lightbulb"]) {
    assert.equal(used.includes(unused), false, `${unused} is not used by any page in this phase`);
  }

  const notice = read(join(ROOT, "THIRD-PARTY-NOTICES.md"));
  assert.match(notice, /Keyline Icons/);
  assert.match(notice, /MIT/);
  assert.match(notice, /layout-dashboard, git-pull-request, chart-column, settings, sun, moon, check/);
});

/**
 * The files under a folder as git sees them. A planted-failure run tests a plain copy of
 * the repository with no `.git` in it, so there the same question is answered from the
 * filesystem; in a checkout (the gate) it is answered by git, which is what "committed"
 * actually means.
 * @param {string} relative
 * @returns {string[]}
 */
function trackedUnder(relative: string): string[] {
  try {
    // The work tree must BE this directory, not one of its ancestors: a copy dropped inside
    // another repository would otherwise answer with that repository's files.
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (top !== "" && top === ROOT.replace(/\/+$/, "")) {
      return execFileSync("git", ["ls-files", relative], { cwd: ROOT, encoding: "utf8" })
        .split("\n")
        .filter((line) => line.trim() !== "");
    }
  } catch {
    // not a git work tree: fall through to the filesystem
  }

  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      // ROOT carries a trailing slash from the URL, so strip by length, not by pattern.
      else out.push(path.slice(ROOT.length).replace(/^\/+/, ""));
    }
  };
  walk(join(ROOT, relative));
  return out;
}

test("every font file is committed with its licence beside it, and nothing is fetched", () => {
  const tracked = trackedUnder("public/app/fonts");
  const faces = tracked.filter((path) => /\.(woff2?|ttf|otf|eot)$/i.test(path));
  assert.equal(faces.length, countFaces(), "the committed faces do not match the stylesheets");

  for (const family of FONT_FAMILIES) {
    const familyFaces = faces.filter((path) => path.startsWith(`public/app/fonts/${family}/`));
    assert.ok(familyFaces.length > 0, `no face committed for ${family}`);
    const licence = tracked.find(
      (path) => path.startsWith(`public/app/fonts/${family}/`) && /LICEN[CS]E/i.test(path),
    );
    assert.ok(licence !== undefined, `no licence text beside the ${family} faces`);
    assert.ok(read(join(ROOT, licence)).length > 500, `${licence} is too short to be a licence`);
  }

  // Nothing fetches fonts at build time any more, and nothing hides them from git.
  assert.equal(existsSync(join(ROOT, "scripts", "fetch_fonts.mjs")), false, "the fetch script is still here");
  const manifest = JSON.parse(read(join(ROOT, "package.json")));
  assert.equal(manifest.scripts.fonts, undefined, "package.json still has a fonts script");
  assert.doesNotMatch(read(join(ROOT, ".gitignore")), /public\/app\/fonts/, "the fonts are still git-ignored");
});

/** The faces a stylesheet asks for, by family and weight. */
function countFaces(): number {
  let total = 0;
  for (const theme of ["riso", "ember", "tide"]) {
    const css = read(join(ROOT, "public", "app", "fonts", `${theme}.css`));
    total += [...css.matchAll(/@font-face/g)].length;
  }
  return total;
}

test("each theme's font stylesheet declares that theme's families and no others", () => {
  const fontsDir = join(APP, "fonts");

  const expected: Record<string, string[]> = {
    riso: ["Array", "Supreme", "Azeret Mono"],
    ember: ["Clash Display", "Satoshi", "JetBrains Mono"],
    tide: ["Cabinet Grotesk", "General Sans"],
  };

  for (const [theme, families] of Object.entries(expected)) {
    const path = join(fontsDir, `${theme}.css`);
    assert.ok(existsSync(path), `${theme}.css is missing`);
    const css = read(path);
    const declared = [...new Set([...css.matchAll(/font-family:\s*'([^']+)'/g)].map((match) => match[1]))];
    assert.deepEqual(declared.sort(), [...families].sort(), `${theme}.css declares the wrong families`);

    for (const other of Object.keys(expected).filter((name) => name !== theme)) {
      for (const family of expected[other] ?? []) {
        if (families.includes(family)) continue;
        assert.equal(declared.includes(family), false, `${theme}.css loads ${family}, which belongs to ${other}`);
      }
    }
  }
});

test("the stylesheet keeps every font stack on a system fallback", () => {
  for (const theme of ["riso", "ember", "tide"]) {
    const css = read(join(ROOT, "public", "themes", `${theme}.css`));
    const stacks = [...css.matchAll(/--font-(?:display|body|num):\s*([^;]+);/g)].map((match) => (match[1] ?? "").trim());
    assert.ok(stacks.length >= 3, `${theme}.css is missing a font token`);
    for (const stack of stacks) {
      const faces = stack.split(",").map((part) => part.trim());
      assert.ok(faces.length >= 2, `${theme}.css has a stack with no fallback: ${stack}`);
      const last = faces[faces.length - 1] ?? "";
      assert.match(
        last,
        /^(sans-serif|serif|monospace|system-ui|ui-monospace)$/,
        `${theme}.css stack does not end on a generic family: ${stack}`,
      );
    }
  }
});

test("the asset budget holds: no file over 128 KiB, nothing over 512 KiB in total", () => {
  const output = execFileSync(process.execPath, [join(ROOT, "scripts", "asset_budget.mjs"), "--json"], {
    encoding: "utf8",
  });
  const report = JSON.parse(output);
  assert.equal(report.over, false, "the interface is over its asset budget");
  assert.ok(report.files.length > 0);
  for (const file of report.files) {
    assert.ok(statSync(join(ROOT, file.path)).size === file.bytes);
  }
});
