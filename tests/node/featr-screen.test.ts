import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { REVIEW_POINTS } from "../../src/credits.ts";
import { REQUEST_LAPSE_DAYS } from "../../src/reviews-lifecycle.ts";

/*
 * FEAT-R, rows FR-R1, FR-R4, FR-R5, FR-R6, FR-R9, FR-R14 and FR-R15: the peer-review screen.
 *
 * The browser run proves the screen behaves; this file pins the rules a refactor could quietly
 * break without any page looking wrong for a day - the tab's two surfaces, the four dropdowns and
 * the search, the sections and the row's own parts, one remembered view under one key, and the
 * copy: every figure read from a constant the server also uses, and no internal name anywhere.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const PAGE = readFileSync(join(ROOT, "public", "app", "pages", "pods.js"), "utf8");

/** Everything from the Reviews tab's own section to the end of the file. */
const TAB = PAGE.slice(PAGE.indexOf("FEAT-R: the peer-review screen"));

test("FR-R1: the tab is one card and one list, and the card has the four parts", () => {
  // The two surfaces are the only two `card`s the tab draws.
  assert.match(TAB, /const card = el\("section", "card rev-glance"\)/, "At a glance is not drawn as a card");
  assert.match(TAB, /const card = el\("section", "card rev-list"\)/, "the list is not drawn as a card");
  assert.equal((TAB.match(/el\("section", "card /g) ?? []).length, 2, "the tab draws a third card");
  for (const part of ["Right now", "Reviews finished per week", "Open requests by project", "You"]) {
    assert.ok(TAB.includes(`"${part}"`), `At a glance has no "${part}" part`);
  }
  // And the four are side by side, two by two, then one: the grid is in the stylesheet.
  const css = readFileSync(join(ROOT, "public", "app.css"), "utf8");
  assert.match(css, /\.rev-glance-grid \{ display: grid; grid-template-columns: [^}]*\}/, "the four parts are not a grid");
  assert.match(css, /@media \(max-width: 1180px\) \{\s*\.rev-glance-grid \{ grid-template-columns: 1fr 1fr;/, "the parts do not go two by two under 1180px");
  assert.match(css, /@media \(max-width: 600px\) \{\s*\.rev-glance-grid \{ grid-template-columns: 1fr;/, "the parts do not go to one column under 600px");
});

test("FR-R2: the card is built once and updated in place", () => {
  assert.match(TAB, /if \(glance === null\) \{[\s\S]{0,400}?glance = buildGlance\(\);/, "the card is not built once");
  assert.match(TAB, /const redraw = \(\) => \{[\s\S]*?updateGlance\(\);/, "a redraw does not update the card where it is");
  // The chart's own fill observer runs once: `afterRender` had already run before the tab had a
  // chart, so the tab watches its own - once.
  assert.match(TAB, /let chartsWatched = false;/, "nothing keeps the chart observer from running twice");
  assert.match(TAB, /if \(!chartsWatched\) \{/, "the chart observer is not guarded");
});

test("FR-R3: the toolbar's four dropdowns, the search box and the Ask button", () => {
  for (const label of ["Project", "Show", "Group by", "Sort"]) {
    assert.ok(TAB.includes(`reviewDropdown("${label}"`), `the toolbar has no ${label} dropdown`);
  }
  assert.ok(TAB.includes('"Pull request, title or person"'), "the search box does not say what it searches");
  assert.ok(TAB.includes('buttonOf("Ask for a review"'), "the toolbar has no Ask for a review button");
  // Keyboard: ArrowDown opens, the arrows move, Enter picks, Escape closes and gives the focus back.
  assert.match(TAB, /event\.key === "ArrowDown"[\s\S]{0,200}open\(\)/, "ArrowDown does not open a dropdown");
  assert.match(TAB, /event\.key === "Escape"[\s\S]{0,120}button\.focus\(\)/, "Escape does not close the dropdown and give the focus back");
  assert.match(TAB, /event\.key === "Enter" \|\| event\.key === " "/, "Enter does not pick an option");
});

test("FR-R4: the sections, and what a row shows", () => {
  for (const title of ["Needs you", "Your requests", "Elsewhere in the pod", "Finished and closed", "Other repositories"]) {
    assert.ok(TAB.includes(`"${title}"`), `the list has no "${title}" section`);
  }
  // Folded by default: the only section the tab starts folded is the finished one.
  assert.match(TAB, /new Set\(saved\?\.folded \?\? \["past"\]\)/, "Finished and closed is not folded when the tab opens");
  for (const part of ["rev-proj", "rev-num", "rev-title", "rev-who", "rev-badge", "rev-time", "rev-quick"]) {
    assert.ok(TAB.includes(part), `a row has no ${part}`);
  }
  // The time left is drawn for a review in progress as well, because the seven days run from the ask.
  assert.match(TAB, /row\.state === "open" \|\| row\.state === "taken"/, "the time left is drawn for untaken requests only");
  // The opened row: the story, the note, the outcome and the remaining actions.
  for (const part of ["rev-steps", "rev-bubble", "rev-outcome", "Take it back", "Ask again", "Let go"]) {
    assert.ok(TAB.includes(part), `an opened row has no ${part}`);
  }
});

test("FR-R5: the project colours are theme tokens, in all six looks", () => {
  const css = readFileSync(join(ROOT, "public", "app.css"), "utf8");
  for (const slot of [1, 2, 3, 4, 5]) {
    assert.match(css, new RegExp(`\\.p${slot} \\{ --pc: var\\(--project-${slot}\\); \\}`), `the stylesheet has no colour slot ${slot}`);
  }
  for (const variant of ["riso", "ember", "tide"]) {
    const theme = readFileSync(join(ROOT, "public", "themes", `${variant}.css`), "utf8");
    for (const mode of ["dark", "light"]) {
      // A theme file may state a selector more than once (its own tokens, then this tab's palette);
      // what matters is that one of them carries the palette.
      const blocks = [
        ...theme.matchAll(new RegExp(`html\\[data-variant=${variant}\\]\\[data-theme=${mode}\\] \\{([^}]*)\\}`, "g")),
      ].map((match) => match[1] ?? "");
      assert.ok(blocks.length > 0, `${variant}/${mode} has no rule of its own`);
      const palette = blocks.find((block) => block.includes("--project-1:"));
      assert.ok(palette !== undefined, `${variant}/${mode} has no project palette`);
      assert.match(String(palette), /--project-5:/, `${variant}/${mode}'s project palette is short`);
    }
  }
  // One project, one colour, everywhere: the row takes the same token the chart's row does.
  assert.match(TAB, /item\.style\.setProperty\("--pc", `var\(--project-/, "a row does not take its project's colour");
  assert.match(TAB, /const project = projectEntry\(data, row\.pr\.repo\);/, "a row does not look its project up");
});

test("FR-R6: the tab says which pod it is showing, and offers the switcher", () => {
  assert.match(TAB, /const pods = payload\?\.pods\?\.spaces \?\? \[\];/, "the tab never reads the member's pods");
  assert.match(TAB, /if \(pods\.length > 1\) \{/, "the switcher is not conditioned on being in more than one pod");
  assert.match(TAB, /el\("span", "hint", pod\.name\)/, "the tab does not say which pod it is showing");
});

test("FR-R7: the not-sharing banner, and nothing else offered until it is on", () => {
  assert.match(TAB, /if \(data\.sharing !== true\) \{\s*renderSharesOff\(\);\s*return;/, "the tab does not stop at the sharing banner");
  assert.match(TAB, /"Reviews need sharing\."/, "the banner does not say reviews need sharing");
  assert.match(TAB, /api\.setPodSharing\(pod\.id, true\)/, "the banner's switch is not the existing sharing route");
  assert.match(TAB, /el\("div", "confirm"\)/, "the switch asks nothing to confirm it");
});

test("FR-R9: one key, per pod, and the search box is not in it", () => {
  assert.equal(
    (TAB.match(/const REVIEW_VIEW_KEY = "[^"]+";/g) ?? []).length,
    1,
    "the tab's remembered view is not under one key",
  );
  assert.match(TAB, /localStorage\.setItem\(REVIEW_VIEW_KEY/, "nothing is written to the remembered view");
  assert.match(TAB, /localStorage\.getItem\(REVIEW_VIEW_KEY\)/, "nothing is read back from the remembered view");
  // The saved record holds the four dropdowns and the folds, and not the search.
  const saved = /all\[podId\] = \{([\s\S]*?)\};/.exec(TAB)?.[1] ?? "";
  for (const field of ["project", "show", "group", "sort", "folded"]) {
    assert.ok(saved.includes(field), `the remembered view does not keep ${field}`);
  }
  assert.equal(saved.includes("q:"), false, "the remembered view keeps the search box");
});

test("FR-R10: loading and failure, never a silent empty list", () => {
  assert.match(TAB, /"Reading this pod's reviews…"/, "the tab has no loading state");
  assert.match(TAB, /"The pod's reviews could not be read\."/, "a failed read does not say so");
  assert.match(TAB, /buttonOf\("Try again"/, "a failed read offers no retry");
  assert.match(TAB, /Nothing has been lost/, "a failed read does not say nothing was lost");
});

test("FR-R14: motion is per theme and off under reduced motion", () => {
  assert.match(TAB, /matchMedia\("\(prefers-reduced-motion: reduce\)"\)/, "the tab never asks about reduced motion");
  assert.match(TAB, /function motionOff\(\)/, "the tab has no reduced-motion guard");
  assert.match(TAB, /if \(motionOff\(\)\) return;/, "a moving piece ignores reduced motion");
  assert.match(TAB, /node\.animate\(\[\{ transform: `translate\(\$\{dx\}px, \$\{dy\}px\)` \}/, "rows do not move to their new place");
  const css = readFileSync(join(ROOT, "public", "app.css"), "utf8");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{ animation: none !important; transition: none !important; \}/, "the reduced-motion rule no longer switches everything off");
});

test("FR-R15: every figure in the copy is the server's own, and no internal name is shown", () => {
  // The two numbers the tab's copy states: the lapse days and the review credits.
  assert.ok(TAB.includes("${data.lapse_days} days"), "the copy does not read the lapse days from the server");
  assert.ok(TAB.includes("${data.review_points} credits"), "the copy does not read the review credits from the server");
  assert.equal(
    /\b\d+ (?:review )?credits\b/.test(TAB),
    false,
    "the copy types a credit figure in instead of reading it",
  );
  assert.equal(/\bwaits \d+ days\b/.test(TAB), false, "the copy types the waiting days in instead of reading them");

  // The finish form says the three things item R1 asks for.
  const finish = /const finishForm = \(row\) => \{([\s\S]*?)\n  \};/.exec(TAB)?.[1] ?? "";
  assert.ok(finish.includes("Finishing earns you ${points} review credits"), "the finish form does not name the credits it earns");
  assert.ok(finish.includes("counts as your rotation turn for this repository"), "the finish form does not say it is the rotation turn");
  assert.ok(finish.includes("and tells ${row.mine ? \"you\" : row.requester} straight away"), "the finish form does not say the requester is told");

  // No internal name reaches the screen. The check is on the strings the tab draws, not on its
  // comments: a comment may say which decision a rule comes from, and a member never sees it.
  const drawn = [...TAB.matchAll(/"([^"\\\n]*)"|`([^`]*)`/g)].map((match) => match[1] ?? match[2] ?? "");
  for (const internal of ["oss-evidence-review", "pod_review_requests", "credit_entries", "D21", "D22", "D23", "D24"]) {
    assert.equal(
      drawn.some((line) => line.includes(internal)),
      false,
      `the tab draws the internal name "${internal}"`,
    );
  }
});

test("FR-R12: the screen asks the server for the constants it states", () => {
  // The two figures the copy quotes are the Worker's own, and the route hands them over.
  const route = readFileSync(join(ROOT, "src", "reviews.ts"), "utf8");
  assert.ok(route.includes("lapse_days: REQUEST_LAPSE_DAYS"), "the route does not send the lapse days");
  assert.ok(route.includes("review_points: REVIEW_POINTS"), "the route does not send the review credits");
  // ...and this file's own copies of those numbers are the Worker's, so a change moves both.
  assert.equal(REQUEST_LAPSE_DAYS, 7, "the lapse is not the seven days the copy speaks of");
  assert.equal(REVIEW_POINTS, 3, "the review credit is not the three the copy speaks of");
});
