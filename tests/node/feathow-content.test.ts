import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HOW_FACTS,
  HOW_GROUPS,
  HOW_ORDER,
  HOW_TOPICS,
  agentGuideLines,
  howStrings,
  howTopic,
  topicStrings,
} from "../../public/app/howFacts.js";
import { MCP_TOOL_LINES } from "../../public/app/mcpTools.js";
import { NAV, parse } from "../../public/app/router.js";

import { DEFAULT_FOLLOWUP_DAYS } from "../../src/alerts.ts";
import { CREDIT_WEEKS, POINTS_MAX, POINTS_MIN, REVIEW_POINTS, ROUND_PENALTY } from "../../src/credits.ts";
import { SNOOZE_DAYS } from "../../src/hide.ts";
import { REQUESTED_SCOPES } from "../../src/oauth.ts";
import { ACTIVITY_PAGE_SIZE, ACTIVITY_WINDOW_DAYS } from "../../src/pod-activity.ts";
import { EXTENSION_DAYS, MAX_EXTENSIONS, NOT_NOW_CAP, QUIET_DAYS, QUIET_RETURN_DAYS, STARVATION_THRESHOLD, TURN_LENGTHS, TURN_DAYS, WINDOW_DAYS } from "../../src/rotation.ts";
import { REQUEST_LAPSE_DAYS } from "../../src/reviews-lifecycle.ts";
import { LEADERBOARD_FROZEN_WEEKS, METRICS_SPARK_WEEKS, METRICS_WINDOW_DAYS, STUCK_OPEN_DAYS, WEIGHT_FIRST_TIME, WEIGHT_LESSON, WEIGHT_MERGED } from "../../src/spaces.ts";
import { SEARCH_RESULT_CAP } from "../../src/sync.ts";
import { CLAIM_DAYS } from "../../src/tasks.ts";
import { TERM_POINTS_MAX, TERM_POINTS_MIN } from "../../src/task-terms.ts";

/* FEAT-HOW (HOW-10 to HOW-13): the A1 content. The browser run proves the reader renders every
 * part; this file proves the content itself - fifteen topics in four groups, every part there,
 * every rule number mirrored from the Worker's constants, no typed rule numbers, real pages. */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

const NO_DIGIT = /\d/;

test("fifteen topics in the four groups the owner's mock names", () => {
  assert.deepEqual(
    HOW_GROUPS.map((group) => [group.title, group.sections.length]),
    [
      ["Your work", 4],
      ["Your pod", 4],
      ["Turns and points", 3],
      ["Notes, alerts, agents, privacy", 4],
    ],
  );
  assert.equal(HOW_TOPICS.length, 15);
  assert.equal(HOW_ORDER.length, 15);
  assert.deepEqual(HOW_ORDER, HOW_GROUPS.flatMap((group) => group.sections));
  assert.deepEqual(HOW_TOPICS.map((topic) => topic.id), HOW_ORDER);
  assert.equal(new Set(HOW_ORDER).size, 15, "a topic id repeats");
  for (const group of HOW_GROUPS) assert.ok(group.blurb.length > 20, `${group.id} has no blurb`);
});

test("every topic has a lead, 3-4 steps, a worked example, know and questions", () => {
  for (const topic of HOW_TOPICS) {
    const f = HOW_FACTS;
    assert.ok(topic.title.length > 2, `${topic.id} has no title`);
    assert.match(topic.icon, /^[A-Z][A-Za-z]$/, `${topic.id} icon is not a letter mark: ${topic.icon}`);
    const lead = topic.lead(f);
    assert.ok(lead.length > 60, `${topic.id} has no plain lead`);
    const steps = topic.steps(f);
    assert.ok(steps.length >= 3 && steps.length <= 4, `${topic.id} has ${steps.length} steps (3-4 expected)`);
    for (const [title, body] of steps) {
      assert.ok(title.length > 2, `${topic.id} has an empty step title`);
      assert.ok(body.length > 20, `${topic.id} step "${title}" has no explanation`);
    }
    const example = topic.example(f);
    assert.ok(example.title.length > 4, `${topic.id} has no worked example title`);
    assert.ok(example.lines.length >= 2, `${topic.id} has no worked example lines`);
    assert.ok(example.lines[example.lines.length - 1]!.length > 10, `${topic.id}'s example has no result line`);
    assert.ok(topic.know(f).length >= 1, `${topic.id} has no Good to know`);
    assert.ok(topic.faq(f).length >= 1, `${topic.id} has no questions`);
    for (const [q, a] of topic.faq(f)) {
      assert.ok(q.trim().length > 4 && a.trim().length > 10, `${topic.id} has an empty question or answer`);
    }
    assert.ok(topic.facts(f).length >= 1, `${topic.id} has no key numbers`);
  }
});

test("no rule number is typed into a sentence: lead, steps, know, facts and questions read HOW_FACTS", () => {
  // The worked example's lines are sample quantities (dates, a pull request's number); every
  // rule a sentence states (lead, steps, know, questions, chips) carries no digit of its own.
  for (const topic of HOW_TOPICS) {
    for (const [name, fn] of [
      ["lead", topic.lead],
      ["steps", topic.steps],
      ["facts", topic.facts],
      ["know", topic.know],
      ["faq", topic.faq],
    ] as [string, (...args: never[]) => unknown][]) {
      const source = fn.toString();
      assert.doesNotMatch(source, NO_DIGIT, `${topic.id}.${name} types a number into its own words instead of reading HOW_FACTS`);
    }
  }
  // And every fact is actually said, so the mirror is real and not decorative.
  const copy = howStrings().join(" ");
  for (const [name, value] of Object.entries(HOW_FACTS)) {
    const shown = Array.isArray(value) ? value.join(" · ") : String(value);
    const formatted = typeof value === "number" ? value.toLocaleString("en-GB") : shown;
    assert.ok(copy.includes(shown) || copy.includes(formatted), `HOW_FACTS.${name} is ${String(value)}, and the page never says it`);
  }
});

test("every number on the page is the server's own constant", () => {
  const comparisons: [string, unknown, unknown][] = [
    ["claimDays", HOW_FACTS.claimDays, CLAIM_DAYS],
    ["snoozeDays", HOW_FACTS.snoozeDays, SNOOZE_DAYS],
    ["followUpDays", HOW_FACTS.followUpDays, DEFAULT_FOLLOWUP_DAYS],
    ["turnDays", HOW_FACTS.turnDays, TURN_DAYS],
    ["windowDays", HOW_FACTS.windowDays, WINDOW_DAYS],
    ["notNowCap", HOW_FACTS.notNowCap, NOT_NOW_CAP],
    ["starveThreshold", HOW_FACTS.starveThreshold, STARVATION_THRESHOLD],
    ["reviewLapseDays", HOW_FACTS.reviewLapseDays, REQUEST_LAPSE_DAYS],
    ["reviewPoints", HOW_FACTS.reviewPoints, REVIEW_POINTS],
    ["pointsMin", HOW_FACTS.pointsMin, POINTS_MIN],
    ["pointsMax", HOW_FACTS.pointsMax, POINTS_MAX],
    ["task-terms min", HOW_FACTS.pointsMin, TERM_POINTS_MIN],
    ["task-terms max", HOW_FACTS.pointsMax, TERM_POINTS_MAX],
    ["searchCap", HOW_FACTS.searchCap, SEARCH_RESULT_CAP],
    ["weightMerged", HOW_FACTS.weightMerged, WEIGHT_MERGED],
    ["weightFirstTime", HOW_FACTS.weightFirstTime, WEIGHT_FIRST_TIME],
    ["weightLesson", HOW_FACTS.weightLesson, WEIGHT_LESSON],
    ["stuckOpenDays", HOW_FACTS.stuckOpenDays, STUCK_OPEN_DAYS],
    ["leaderboardFrozenWeeks", HOW_FACTS.leaderboardFrozenWeeks, LEADERBOARD_FROZEN_WEEKS],
    ["activityWindowDays", HOW_FACTS.activityWindowDays, ACTIVITY_WINDOW_DAYS],
    ["activityPageSize", HOW_FACTS.activityPageSize, ACTIVITY_PAGE_SIZE],
    ["turnLengthWeeks", HOW_FACTS.turnLengthWeeks.join(","), TURN_LENGTHS.map((days) => days / 7).join(",")],
    ["extensionDays", HOW_FACTS.extensionDays, EXTENSION_DAYS],
    ["extendLimit", HOW_FACTS.extendLimit, MAX_EXTENSIONS],
    ["quietDays", HOW_FACTS.quietDays, QUIET_DAYS],
    ["quietReturnDays", HOW_FACTS.quietReturnDays, QUIET_RETURN_DAYS],
    ["creditWeeks", HOW_FACTS.creditWeeks, CREDIT_WEEKS],
    ["roundPenalty", HOW_FACTS.roundPenalty, ROUND_PENALTY],
    ["metricsSparkWeeks", HOW_FACTS.metricsSparkWeeks, METRICS_SPARK_WEEKS],
    ["metricsWindowDays", HOW_FACTS.metricsWindowDays.join(","), METRICS_WINDOW_DAYS.join(",")],
    ["mcpTools", HOW_FACTS.mcpTools, MCP_TOOL_LINES.length],
    ["permissionsAsked", HOW_FACTS.permissionsAsked, REQUESTED_SCOPES.split(/\s+/).filter(Boolean).length],
  ];
  for (const [name, page, code] of comparisons) {
    assert.equal(page, code, `the page says ${name} is ${String(page)}; the code uses ${String(code)}`);
  }
});

test("every Go to link names a real page", () => {
  const keys = NAV.map((entry) => String(entry.key));
  for (const topic of HOW_TOPICS) {
    const page = parse(topic.href).page;
    assert.ok(keys.includes(page), `${topic.id} links to ${topic.href}, which is not a page`);
    assert.equal(topic.href, `#/${page}${topic.page.includes(" · ") ? `/${topic.id}` : ""}`, `${topic.id} link does not match its page`);
    assert.ok(topic.page.length > 2, `${topic.id} has no page label`);
  }
  for (const href of ["#/pods/credits", "#/pods/rotation", "#/pods/reviews", "#/lessons", "#/alerts"]) {
    assert.ok(HOW_TOPICS.some((topic) => topic.href === href), `no topic links to ${href}`);
  }
  assert.equal(howTopic("credits")?.title, "Credits");
  assert.equal(howTopic("nope"), undefined);
});

test("the Activity, Metrics and Leaderboard topics describe the new screens", () => {
  const activity = topicStrings(howTopic("activity")!).join(" ");
  assert.match(activity, /board/i);
  assert.match(activity, /timeline/i);
  assert.match(activity, /Stats page/);
  const metrics = topicStrings(howTopic("metrics")!).join(" ");
  assert.match(metrics, /compare/i);
  assert.match(metrics, /median/i);
  const board = topicStrings(howTopic("leaderboard")!).join(" ");
  assert.match(board, /season/i);
  assert.match(board, /weeks won/i);
  assert.match(board, /streak/i);
});

test("the agent topic keeps its connection guide, and the page draws it inside the card", () => {
  const guide = agentGuideLines().join("\n");
  assert.ok(guide.includes("/mcp"), "the guide has no endpoint");
  assert.ok(guide.includes("mcp_servers:"), "the guide has no Hermes snippet");
  assert.ok(guide.includes("claude mcp add --transport http ossledger"), "the guide has no Claude Code snippet");
  for (const tool of MCP_TOOL_LINES) assert.ok(guide.includes(tool.name), `the guide omits ${tool.name}`);
  const how = readFileSync(join(ROOT, "public", "app", "pages", "how.js"), "utf8");
  assert.ok(how.includes("agentGuideLines"), "how.js no longer draws the agent connection guide");
  assert.ok(how.includes("data-agent-guide"), "how.js no longer marks the connection guide");
  assert.match(how, /topic\.id === "agent"/, "the guide is not kept inside the agent topic's card");
  const agent = howTopic("agent");
  assert.ok(agent !== undefined);
  assert.ok(topicStrings(agent).join(" ").includes("/mcp"), "the agent topic does not mention the endpoint");
});

test("the page describes nothing the code does not have, and shows no credential", () => {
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
  for (const line of howStrings()) {
    assert.ok(!/ol_[A-Za-z0-9]{20,}/.test(line), `a real-looking token appears in the member docs: ${line.slice(0, 80)}`);
  }
});

test("the How it works page is the reader: picker, index and one topic card", () => {
  const how = readFileSync(join(ROOT, "public", "app", "pages", "how.js"), "utf8");
  for (const needle of [
    "hw-tours",
    "tour-picker",
    "hw-index-b",
    "aria-current",
    "Topic ${index + 1} of ${HOW_ORDER.length}",
    "hw-read-foot",
    "hw-example",
    "hw-steps",
    "hw-faq",
    "hw-lead",
    "hw-go",
    "history.replaceState",
    "ArrowDown",
    "ArrowUp",
    "matchMedia(\"(prefers-reduced-motion: reduce)\")",
    "startTour(tour.id)",
    "data-tour-start",
  ]) {
    assert.ok(how.includes(needle), `how.js no longer carries ${needle}`);
  }
});
