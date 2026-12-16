import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { HOW_GROUPS, HOW_TOPICS, howStrings } from "../../public/app/howFacts.js";
import { NAV, parse } from "../../public/app/router.js";
import { TOURS } from "../../public/app/tourSteps.js";

/*
 * T2-R4's How it works rules, kept after FEAT-HOW replaced the page with the A1 reader (D27):
 * the page says nothing the code does not have, every link is a real page, the agent guide is
 * kept, and Settings, the picker and each tour connect to How it works. The content's structure
 * and its mirrored numbers are proved in tests/node/feathow-content.test.ts.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

test("How it works is a page in the router and its fifteen topics link to real pages", () => {
  const keys = NAV.map((entry) => String(entry.key));
  assert.ok(keys.includes("how"), "How it works is not a page");
  assert.equal(HOW_TOPICS.length, 15);
  for (const group of HOW_GROUPS) {
    for (const id of group.sections) {
      assert.ok(HOW_TOPICS.some((topic) => topic.id === id), `${group.id} names a missing topic ${id}`);
    }
  }
  for (const topic of HOW_TOPICS) {
    const route = parse(topic.href);
    assert.ok(keys.includes(route.page), `${topic.id} links to ${topic.href}, which is not a page`);
    assert.match(topic.href, /^#\//, `${topic.id} link is not inside this app`);
  }
});

test("the page describes nothing the code does not have", () => {
  const copy = howStrings().join(" ");
  for (const internal of [
    "credit_entries",
    "pod_review_requests",
    "open_issues",
    "space_members",
    "sharing_prefs",
    "claim_terms",
    "D21",
    "D22",
    "D23",
    "D24",
    "tick",
    "plant",
  ]) {
    assert.equal(copy.includes(internal), false, `the page mentions "${internal}"`);
  }
});

test("the sidebar footer, the Settings way in and the picker all reach How it works", () => {
  const chrome = readFileSync(join(ROOT, "public", "app", "chrome.js"), "utf8");
  assert.match(chrome, /side-foot/, "the side panel has no footer");
  assert.match(chrome, /side-how/, "the footer has no How it works link");
  const settings = readFileSync(join(ROOT, "public", "app", "pages", "settings.js"), "utf8");
  assert.match(settings, /data-open-tour-picker/, "Settings lost its way to the tour picker");
  assert.match(settings, /href", "#\/how"/, "Settings has no link to How it works");
  const how = readFileSync(join(ROOT, "public", "app", "pages", "how.js"), "utf8");
  assert.match(how, /data-tour-picker/, "How it works has no tour picker");
  assert.match(how, /startTour\(tour\.id\)/, "the picker does not start the chosen tour");
  for (const tour of TOURS) {
    const last = tour.steps[tour.steps.length - 1];
    assert.equal(last?.link?.href, "#/how", `${tour.id}'s last step does not link to How it works`);
  }
});

test("the How it works page keeps the agent connection guide inside the agent card", () => {
  const how = readFileSync(join(ROOT, "public", "app", "pages", "how.js"), "utf8");
  assert.ok(how.includes("agentGuideLines"), "how.js no longer draws the agent connection guide");
  assert.ok(how.includes("data-agent-guide"), "how.js no longer marks the connection guide");
  assert.match(how, /topic\.id === "agent"/, "the guide is not inside the agent topic's card");
});
