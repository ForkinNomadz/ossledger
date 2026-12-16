// @ts-check
// "How it works": every rule number read from HOW_FACTS, which mirrors the Worker's constants;
// a test compares them. Content is the approved A1 mock (how-data.js + how-rich.js): fifteen
// topics in four groups with lead, key numbers, steps, a worked example, know and questions.
// Example lines carry sample quantities; rules they state still come from HOW_FACTS.

import { MCP_TOOL_LINES } from "./mcpTools.js";
import { MCP_EXAMPLE_ORIGIN, claudeCodeSnippet, connectGuide, hermesSnippet, mcpEndpoint, toolListLines } from "./mcpGuide.js";

/** @typedef {typeof HOW_FACTS} HowFacts */
/** @typedef {[string | number, string, string]} HowFactChip */

export const HOW_FACTS = {
  claimDays: 14, // tasks.ts CLAIM_DAYS
  snoozeDays: 3, // hide.ts SNOOZE_DAYS
  followUpDays: 14, // alerts.ts DEFAULT_FOLLOWUP_DAYS
  turnDays: 7, // rotation.ts TURN_DAYS
  windowDays: 28, // rotation.ts WINDOW_DAYS
  notNowCap: 2, // rotation.ts NOT_NOW_CAP
  starveThreshold: 2, // rotation.ts STARVATION_THRESHOLD
  reviewLapseDays: 7, // reviews-lifecycle.ts REQUEST_LAPSE_DAYS
  reviewPoints: 3, // credits.ts REVIEW_POINTS
  pointsMin: 1, // credits.ts POINTS_MIN
  pointsMax: 10, // credits.ts POINTS_MAX
  searchCap: 1000, // sync.ts SEARCH_RESULT_CAP
  weightMerged: 3, // spaces.ts WEIGHT_MERGED
  weightFirstTime: 2, // spaces.ts WEIGHT_FIRST_TIME
  weightLesson: 1, // spaces.ts WEIGHT_LESSON
  stuckOpenDays: 14, // spaces.ts STUCK_OPEN_DAYS
  leaderboardFrozenWeeks: 8, // spaces.ts LEADERBOARD_FROZEN_WEEKS
  activityWindowDays: 90, // pod-activity.ts ACTIVITY_WINDOW_DAYS
  activityPageSize: 25, // pod-activity.ts ACTIVITY_PAGE_SIZE
  turnLengthWeeks: [1, 2, 4], // rotation.ts TURN_LENGTHS (days / 7)
  extensionDays: 7, // rotation.ts EXTENSION_DAYS
  extendLimit: 2, // rotation.ts MAX_EXTENSIONS
  quietDays: 7, // rotation.ts QUIET_DAYS
  quietReturnDays: 14, // rotation.ts QUIET_RETURN_DAYS
  creditWeeks: 8, // credits.ts CREDIT_WEEKS
  roundPenalty: 1, // credits.ts ROUND_PENALTY
  metricsSparkWeeks: 12, // spaces.ts METRICS_SPARK_WEEKS
  metricsWindowDays: [30, 90], // spaces.ts METRICS_WINDOW_DAYS
  mcpTools: 25, // MCP_TOOL_LINES.length
  permissionsAsked: 0, // oauth.ts REQUESTED_SCOPES (empty)
};

/**
 * The agent topic's connection guide: the endpoint, both snippets with a placeholder token, and
 * every tool one line each. The tool lines come from the generated module, so the page cannot
 * name a tool the endpoint does not have.
 * @param {string} endpoint
 * @returns {string[]}
 */
export function agentGuideLines(endpoint = mcpEndpoint(MCP_EXAMPLE_ORIGIN)) {
  const guide = connectGuide(endpoint);
  return [
    `Endpoint: ${guide.endpoint}`,
    guide.tokenNote,
    "Hermes Agent (config.yaml):",
    hermesSnippet(endpoint),
    "Claude Code:",
    claudeCodeSnippet(endpoint),
    `The ${MCP_TOOL_LINES.length} tools, one line each (read needs a read token; read and write needs a read-write token):`,
    ...toolListLines(),
  ];
}

/** The four groups, in the mock's order and titles (H4). */
export const HOW_GROUPS = [
  { id: "you", title: "Your work", blurb: "Your pull requests, your figures, finding something to do.", sections: ["prs", "sync", "work", "followed"] },
  { id: "pod", title: "Your pod", blurb: "The group you share with and what it can see.", sections: ["pods", "activity", "metrics", "leaderboard"] },
  { id: "turns", title: "Turns and points", blurb: "Who helps which repository, and what it earns.", sections: ["rotation", "reviews", "credits"] },
  { id: "tools", title: "Notes, alerts, agents, privacy", blurb: "Lessons, being told, connecting your own tools, your data.", sections: ["alerts", "lessons", "agent", "privacy"] },
];

/**
 * @typedef {object} HowTopic
 * @property {string} id
 * @property {string} title
 * @property {string} icon
 * @property {string} page        the page it is about, as shown ("Pods · Credits")
 * @property {string} href        that page inside this app
 * @property {(f: HowFacts) => string} lead
 * @property {(f: HowFacts) => HowFactChip[]} facts
 * @property {(f: HowFacts) => [string, string][]} steps
 * @property {(f: HowFacts) => { title: string, lines: string[] }} example
 * @property {(f: HowFacts) => string[]} know
 * @property {(f: HowFacts) => [string, string][]} faq
 */

/** @type {HowTopic[]} */
export const HOW_TOPICS = [
  {
    id: "prs",
    title: "Pull requests that need you",
    icon: "PR",
    page: "Overview",
    href: "#/overview",
    lead: (f) =>
      "Overview lists every open pull request you have, sorted by one question: whose move is it? The ones waiting on you come first, so the top of the list is your to-do list.",
    facts: (f) => [
      [f.followUpDays, "days", "before a follow-up is offered"],
      [f.snoozeDays, "days", "a snooze lasts"],
    ],
    steps: (f) => [
      ["You open a pull request on GitHub", "The next sync imports it. Only public repositories are read."],
      ["It is sorted by whose move it is", "Needs you: a conflict with the base branch, a reviewer's comment to answer, or a failed check. Waiting on maintainers: nothing for you to do."],
      ["It waits", `After ${f.followUpDays} days waiting on maintainers (you can change the number), the row offers a polite follow-up message to copy and post yourself.`],
      ["You tidy the list", `Snooze hides a row for ${f.snoozeDays} days. Mark as handled hides it until something new happens on it.`],
    ],
    example: () => ({
      title: "A review comes in",
      lines: [
        "Monday: you open #212 on acme/rocket. It shows under Waiting on maintainers.",
        "Wednesday: a maintainer asks for a change. The next sync moves #212 to Needs you, at the top.",
        "You push the fix. It drops back to Waiting on maintainers.",
      ],
    }),
    know: () => [
      "The site never posts on GitHub for you; the follow-up message is only ever copied by you.",
      "Snoozed and handled rows sit under Hidden and come back with one click.",
    ],
    faq: () => [["Why is a pull request I just opened missing?", "It appears after the next sync; Sync now fetches it straight away."]],
  },
  {
    id: "sync",
    title: "Sync and stats",
    icon: "Sy",
    page: "Stats",
    href: "#/stats",
    lead: () =>
      "Every number in OSSLedger comes from public GitHub activity: the pull requests and issues you wrote, and what happened to them. The site reads them a little at a time through the day.",
    facts: (f) => [
      [f.searchCap.toLocaleString("en-GB"), "", "results GitHub search returns at most"],
      ["none", "", "private repositories read"],
    ],
    steps: () => [
      ["You sign in", "GitHub is asked for no permissions, so the site can only see what anyone could see."],
      ["Your history is imported in the background", "A long history takes a few hours. Until it finishes, figures say \"so far\"."],
      ["Syncs keep it fresh", "They run through the day; Sync now runs one when you want figures straight away."],
      ["Stats shows the results", "How your pull requests ended, how long merging took, and the year's activity."],
    ],
    example: (f) => ({
      title: "A very long history",
      lines: [
        "You have 2,400 pull requests on GitHub.",
        `GitHub's search returns at most ${f.searchCap.toLocaleString("en-GB")} results, so the oldest are not imported.`,
        "Stats says so on the page instead of looking complete.",
      ],
    }),
    know: () => ["Private repositories are never read, counted or shown.", "Every page says when it last synced."],
    faq: () => [["Why does my merge rate differ from GitHub's?", "It counts only finished pull requests (merged or closed) that the sync has imported so far."]],
  },
  {
    id: "work",
    title: "Find work and claims",
    icon: "FW",
    page: "Find work",
    href: "#/work",
    lead: () =>
      "Find work lists open issues nobody is assigned to, in your pod's repositories and the ones you follow. Claiming one tells everyone you are on it, so two people never do the same job.",
    facts: (f) => [[f.claimDays, "days", "a claim lasts"]],
    steps: (f) => [
      ["Browse the list", "Open, unassigned issues, with labels, from your pod's repositories and the ones you follow."],
      ["Claim one", `It is yours for ${f.claimDays} days, and everyone in the pod can see who holds it and for how long.`],
      ["Link a pull request", "Opening a pull request for it keeps the claim alive."],
      ["Or let it go", `Release it yourself at any time. A claim with no linked pull request after ${f.claimDays} days is released by itself.`],
    ],
    example: (f) => ({
      title: "A claim that runs out",
      lines: [
        "Jonas claims \"Document the --profile flag\" on 1 December.",
        `No pull request is linked by 15 December (${f.claimDays} days later).`,
        "The claim is released automatically and the issue is open for anyone again.",
      ],
    }),
    know: () => ["A claim is public inside the pod, never a private note.", "Each row says who holds the claim and how long they have left."],
    faq: () => [["Does claiming assign the issue on GitHub?", "No. The site asks GitHub for no permissions, so a claim lives only in OSSLedger."]],
  },
  {
    id: "followed",
    title: "Repos you follow",
    icon: "RF",
    page: "Find work",
    href: "#/work",
    lead: () =>
      "You can follow any public repository, whether or not your pod tracks it. Its open, unassigned issues then appear in Find work alongside the pod's.",
    facts: () => [["any", "", "public repository, pod or not"]],
    steps: () => [
      ["Follow a repository", "Any public one, by its owner/name."],
      ["Its issues join Find work", "Open and unassigned only, marked as from a repository you follow."],
      ["Narrow it if it is busy", "An optional label filter, off by default, keeps issues that carry any of the labels you pick."],
    ],
    example: () => ({
      title: "Filtering a busy repository",
      lines: [
        "You follow nimbus/cli, which has 340 open issues.",
        "You filter by \"good first issue\" and \"docs\".",
        "Find work shows 18 of 340 open issues match.",
      ],
    }),
    know: () => [
      "The filter always says how many match out of how many are open.",
      "If a label disappears from the repository, the filter names it instead of quietly matching nothing.",
    ],
    faq: () => [["Is following a repository the same as adding it to a pod?", "No. Following is just for you; the pod's repositories are shared and take turns in the rotation."]],
  },
  {
    id: "pods",
    title: "Pods",
    icon: "Po",
    page: "Pods",
    href: "#/pods",
    lead: () =>
      "A pod is a small group you share progress with. You start one, or join one with an invite code from its owner. What anyone else sees of you is your choice, per pod.",
    facts: () => [
      ["off", "", "sharing starts off, per pod"],
      ["one", "", "Discord channel per pod"],
    ],
    steps: () => [
      ["Start or join a pod", "Start one, or join with an invite code from its owner."],
      ["Choose whether to share", "Sharing starts off. Turn it on for each pod you want to share with."],
      ["The pod tracks repositories", "Its repositories feed Find work and take turns in the rotation."],
      ["The owner can add a Discord channel", "Night offers, review requests, finished reviews and the weekly result are posted there."],
    ],
    example: () => ({
      title: "Sharing in one pod, not another",
      lines: [
        "You are in Rocket Pod and Quiet Pod.",
        "You share with Rocket Pod only.",
        "Rocket Pod sees your work on its board, metrics and leaderboard; Quiet Pod lists you under Members and nowhere else.",
      ],
    }),
    know: () => [
      "A member who does not share is listed in Members and never named or counted anywhere else.",
      "A new invite code switches the old one off at once.",
      "Only the owner sees the Discord channel's address; members see whether it is on.",
    ],
    faq: () => [["What does a member who does not share see?", "Everything the pod shares; they are simply not shown or counted themselves."]],
  },
  {
    id: "activity",
    title: "Activity",
    icon: "Ac",
    page: "Pods · Activity",
    href: "#/pods/activity",
    lead: () =>
      "Activity shows what the pod is working on right now and everything it has done lately: four counts, a fortnight of merges, a board with each member's open work, and a timeline.",
    facts: (f) => [
      [f.stuckOpenDays, "days", "before work is flagged stuck"],
      [f.activityPageSize, "", "events a page"],
      [f.activityWindowDays, "days", "of timeline"],
    ],
    steps: (f) => [
      ["Read the counts", "Open now, waiting on maintainers, the author's move, and merged in the last week."],
      ["Scan the board", `One lane per sharing member, with their open pull requests. Work open ${f.stuckOpenDays} days or more is flagged stuck.`],
      ["Filter it", "By project, or to stuck work, or to the author's move."],
      ["Go back in time", `The timeline lists what happened, newest first, ${f.activityPageSize} events a page, back ${f.activityWindowDays} days.`],
    ],
    example: () => ({
      title: "Spotting stuck work",
      lines: [
        "You pick Stuck 14+ days.",
        "The board shows two cards: Alex's #118 (19 days) and Sam's #96 (15 days).",
        "Both are waiting on maintainers, so a polite follow-up is the next step.",
      ],
    }),
    know: (f) => [
      "Similar events by one person on one day fold into one line that opens.",
      `Older work than ${f.activityWindowDays} days is on each member's Stats page.`,
    ],
    faq: () => [["Why is someone missing from the board?", "They do not share with this pod."]],
  },
  {
    id: "metrics",
    title: "Metrics",
    icon: "Me",
    page: "Pods · Metrics",
    href: "#/pods/metrics",
    lead: () =>
      "Metrics shows the pod's figures for a period you choose, a chart that compares members on one measure, and a card per sharing member with the same figures in the same places.",
    facts: (f) => [
      [`${f.metricsWindowDays.join(" · ")} · all`, "", "periods to choose"],
      [f.metricsSparkWeeks, "weeks", "of history per member"],
    ],
    steps: () => [
      ["Pick a period", "The last thirty days, the last ninety days, or all time."],
      ["Compare", "Choose merged, opened, merge rate or time to merge; every member is one ranked bar."],
      ["Read the member cards", "Merges with a sparkline of recent weeks, merge rate, median time to merge, first-try merges, and what is open."],
    ],
    example: () => ({
      title: "Reading a merge rate",
      lines: [
        "Priya merged 9 and had 3 closed without merging in the last 30 days.",
        "Her merge rate is 9 out of 12 finished: 75%.",
        "Her 2 still-open pull requests are not counted until they finish.",
      ],
    }),
    know: () => ["Median time to merge means half of the merges landed faster than this.", "Only members who share appear."],
    faq: () => [["What is a first-try merge?", "A pull request that merged without a reviewer asking for changes first."]],
  },
  {
    id: "leaderboard",
    title: "Leaderboard",
    icon: "LB",
    page: "Pods · Leaderboard",
    href: "#/pods/leaderboard",
    lead: (f) =>
      `A weekly score for the members who share, for help given to other people. Weeks run Monday to Sunday and freeze when they end; the season adds the last ${f.leaderboardFrozenWeeks} frozen weeks plus this one.`,
    facts: (f) => [
      [`+${f.weightMerged}`, "", "merged in someone else's repo"],
      [`+${f.weightFirstTime}`, "", "first-time pass"],
      [`+${f.weightLesson}`, "", "approved lesson"],
    ],
    steps: (f) => [
      ["Earn points in a week", `+${f.weightMerged} for a pull request merged into someone else's repository, +${f.weightFirstTime} more if it passed first time, +${f.weightLesson} for an approved lesson.`],
      ["Watch this week live", "The strip shows each member's score so far."],
      ["The week freezes", "On Sunday night it is kept exactly as it stood."],
      ["The season", `The last ${f.leaderboardFrozenWeeks} frozen weeks plus this week: totals, weeks won, best week and streaks.`],
    ],
    example: (f) => ({
      title: "One week's score",
      lines: [
        `Mei merges two pull requests into other people's repositories, one of them first time: ${f.weightMerged} + ${f.weightMerged} + ${f.weightFirstTime} = ${f.weightMerged * 2 + f.weightFirstTime}.`,
        `One lesson of hers is approved: +${f.weightLesson}.`,
        `She also merges into her own repository: shown on her row, not counted. Total ${f.weightMerged * 2 + f.weightFirstTime + f.weightLesson}.`,
      ],
    }),
    know: () => ["A run of near-identical pull requests counts once.", "Members on the same score share a place.", "Weeks won and streaks use frozen weeks only."],
    faq: () => [["Why does my own repository not count?", "The score rewards help given to other people."]],
  },
  {
    id: "rotation",
    title: "Rotation",
    icon: "Ro",
    page: "Pods · Rotation",
    href: "#/pods/rotation",
    lead: () =>
      "The pod's repositories take turns at getting help, so none is left out and nobody jumps the queue. Every night, each free repository is offered to the next member in line.",
    facts: (f) => [
      [f.turnLengthWeeks.join(" · "), "weeks", "turn length, set by the repo's owner"],
      [f.notNowCap, "passes", `with Not now, per ${f.windowDays} days`],
      [`+${f.extensionDays / f.turnDays} wk ×${f.extendLimit}`, "", "extensions with an open PR"],
    ],
    steps: (f) => [
      ["An offer arrives overnight", "\"Who's next\" uses the same rule, so you can see your turn coming."],
      ["You decide", `Take it, choose Not now (${f.notNowCap} passes in ${f.windowDays} days), or skip that repository until you opt back in.`],
      ["You work on it", `A turn lasts what the repository's owner set: ${f.turnLengthWeeks.join(", ")} weeks.`],
      ["Need longer?", `With an open pull request you can extend by ${f.extensionDays / f.turnDays} week, ${f.extendLimit} times.`],
    ],
    example: (f) => ({
      title: "A long project",
      lines: [
        `lumen/docs has ${f.turnLengthWeeks[f.turnLengthWeeks.length - 1]}-week turns. Priya takes hers on 1 December.`,
        "On 29 December her pull request is still open, so she extends: 5 January.",
        `If nobody touches a turn for ${f.quietReturnDays} days, it goes back to the queue.`,
      ],
    }),
    know: (f) => [
      "The repository owner sees how often it is skipped, never by whom.",
      `The owner is told if fewer than ${f.starveThreshold} members can take a repository's turn.`,
      "Finishing a pod review counts as your turn.",
    ],
    faq: (f) => [["What is the difference between Not now and Skip?", `Not now passes this one offer (${f.notNowCap} in ${f.windowDays} days). Skip takes you out of that repository's rotation until you opt back in.`]],
  },
  {
    id: "reviews",
    title: "Peer reviews",
    icon: "Rv",
    page: "Pods · Reviews",
    href: "#/pods/reviews",
    lead: () =>
      "Before a pull request goes upstream, you can ask your pod for a second pair of eyes. Someone takes the request, looks it over and marks it done with what they found.",
    facts: (f) => [
      [f.reviewLapseDays, "days", "a request waits"],
      [`+${f.reviewPoints}`, "credits", "for finishing one"],
    ],
    steps: (f) => [
      ["Ask", `From one of your own pull requests, with an optional note. The request waits ${f.reviewLapseDays} days.`],
      ["Someone takes it", "Nobody is obliged to. You can withdraw it while nobody has."],
      ["They finish it", "With one line about what they said and an optional link."],
      ["They earn credit", `${f.reviewPoints} credits, and it counts as their turn in the rotation.`],
    ],
    example: (f) => ({
      title: "A review that lapses",
      lines: [
        "You ask on 2 December. Nobody takes it by 9 December.",
        `The request lapses; asking again starts a new ${f.reviewLapseDays} days.`,
        "Had Sam taken it on day 5, he would still see 2 days left.",
      ],
    }),
    know: (f) => [
      `The ${f.reviewLapseDays} days run from the ask, not from when someone takes it.`,
      "A reviewer can let a request go back to the pool.",
      "Nothing from here is ever posted to GitHub.",
    ],
    faq: () => [["Can I review my own pull request?", "No; someone else in the pod takes it."]],
  },
  {
    id: "credits",
    title: "Credits",
    icon: "Cr",
    page: "Pods · Credits",
    href: "#/pods/credits",
    lead: (f) =>
      `Credits are points you earn for work in someone else's repository. Each pod keeps its own totals. They show who has been helping whom; you cannot spend, trade or transfer them.`,
    facts: (f) => [
      [`${f.pointsMin}–${f.pointsMax}`, "", "points a task is worth"],
      [`−${f.roundPenalty}`, "", "per round of changes asked"],
      [`+${f.reviewPoints}`, "", "per pod review you finish"],
    ],
    steps: (f) => [
      ["Every task has a price", `${f.pointsMin} to ${f.pointsMax} points. The repository's owner sets it, or the pod can map labels to points (say, "small" is ${f.pointsMin + f.roundPenalty}).`],
      ["Your pull request merges", "Into someone else's repository (your own never counts). The task's points are credited to you."],
      ["Rounds of changes take points off the task", `A round is one time a reviewer asked for changes before the merge. Each round takes ${f.roundPenalty} point off that task's points before they are credited, and a task never earns less than zero.`],
      ["Reviewing for others adds points", `Each pod review you finish for someone else adds ${f.reviewPoints} points.`],
    ],
    example: () => ({
      title: "How a week's credits are worked out",
      lines: [
        "The task \"Retry uploads on 429\" on nimbus/cli is priced at 5.",
        "Your pull request needed 2 rounds of changes before it merged: 5 − 2 = 3.",
        "This week you also finished one pod review for Priya: + 3.",
        "Your balance rises by 6.",
      ],
    }),
    know: (f) => [
      "Your statement lists every entry with its working, and says why a pull request earned nothing.",
      "Only members who share with the pod see balances; the pod owner can check every entry line by line.",
      `The weekly history reaches back ${f.creditWeeks} weeks.`,
    ],
    faq: (f) => [
      ["Why did a merged pull request earn nothing?", "It was in your own repository, the task had no price, or rounds of changes used up its points. The statement says which."],
      ["Can my balance go down?", "No. Points only come off a task before it pays you, never off your balance."],
    ],
  },
  {
    id: "alerts",
    title: "Alerts and Discord",
    icon: "Al",
    page: "Alerts",
    href: "#/alerts",
    lead: () =>
      "Alerts tell you when something changes on your pull requests: a review, a merge, a failed check. They always appear on the Alerts page; Discord messages are optional.",
    facts: () => [["off", "", "Discord, until you switch it on"]],
    steps: () => [
      ["Something changes", "The next sync notices and writes an alert."],
      ["Read it on Alerts", "Newest first, filtered by kind, and mark as read."],
      ["Or get a Discord message", "Off by default. Switch it on in Settings and paste your channel's address."],
    ],
    example: () => ({
      title: "A failed check",
      lines: [
        "A check fails on #212.",
        "Alerts shows \"Check failed on acme/rocket #212\".",
        "With Discord on, the same message arrives in your channel, and the row says it was delivered.",
      ],
    }),
    know: () => [
      "Each row says what happened to its Discord message, so silence is never mistaken for nothing happening.",
      "A message names the repository and pull request, so pick the channel with that in mind.",
    ],
    faq: () => [["Is this the same as the pod's Discord channel?", "No; these are your own alerts. The pod channel is set by the pod's owner."]],
  },
  {
    id: "lessons",
    title: "Lessons",
    icon: "Le",
    page: "Lessons",
    href: "#/lessons",
    lead: () =>
      "A lesson is a short private note you save from one of your own pull requests: what you would do differently, or what a review taught you.",
    facts: (f) => [[`+${f.weightLesson}`, "", "on the leaderboard when approved"]],
    steps: () => [
      ["Save a lesson", "From the pull request, in a sentence or two."],
      ["It stays private", "Nobody sees it unless you choose to offer it."],
      ["Offer it (optional)", "A draft without your name goes to the Contributor Standard, the group's shared guide to contributing."],
      ["It is approved", "The owner approves the method, never the person. An approved lesson adds to your weekly score."],
    ],
    example: () => ({
      title: "From a review to the guide",
      lines: [
        "A reviewer tells you to split a big pull request in two.",
        "You save: \"Split refactors from fixes so each review is small.\"",
        "You offer it; once approved it reaches the Standard and adds to that week's leaderboard.",
      ],
    }),
    know: () => ["An approved lesson never changes your credits.", "Your name is never attached to an offered lesson."],
    faq: () => [["Who can read my lessons?", "Only you, until you offer one; offered drafts carry no name."]],
  },
  {
    id: "agent",
    title: "Your agent",
    icon: "Ag",
    page: "Settings",
    href: "#/settings",
    lead: () =>
      "You can connect your own AI tools to OSSLedger over MCP. A token you make in Settings lets a tool act as you, with exactly your permissions and nothing more. The guide below shows the /mcp address, a snippet for Hermes Agent, a command for Claude Code and every tool one line each.",
    facts: (f) => [
      [f.mcpTools, "", "tools"],
      ["once", "", "a token is shown"],
    ],
    steps: () => [
      ["Make a token", "In Settings: read-only, or read-write if the tool needs to act."],
      ["Connect your tool", "Point Hermes or Claude Code at this site's /mcp address with the token; the guide below shows the snippet."],
      ["It works as you", "Read tools see what you can see; read-write can also claim, extend a turn and handle pod reviews."],
      ["Check what it did", "Every write it makes is listed on the token's card."],
    ],
    example: () => ({
      title: "An agent takes your turn",
      lines: [
        "Your agent asks my_pods, then rotation_status, and sees an offer for acme/rocket.",
        "It accepts the turn; your token's card shows \"rotation_accept in Rocket Pod, ok\".",
        "You answer for the result, as if you had clicked it.",
      ],
    }),
    know: () => ["A token is shown once, when you make it.", "Revoking a token stops it at once."],
    faq: () => [["Can an agent see another member's private data?", "No; it sees only what you could see in the browser."]],
  },
  {
    id: "privacy",
    title: "Privacy and your data",
    icon: "Pv",
    page: "Settings",
    href: "#/settings",
    lead: () =>
      "OSSLedger asks GitHub for no permissions and reads public data only. You see your own data unless you choose to share it with a pod, and you can delete everything.",
    facts: (f) => [[f.permissionsAsked, "", "permissions asked of GitHub"]],
    steps: () => [
      ["Sign in with no permissions", "The site cannot change anything on your GitHub account."],
      ["Share only if you choose", "Per pod, off to begin with, and you can turn it off any time."],
      ["Stop or delete", "Settings can pause the sync, or delete your account and everything with it."],
    ],
    example: () => ({
      title: "Deleting your account",
      lines: [
        "You choose Delete in Settings and confirm.",
        "Your pull requests, alerts, lessons and tokens are removed.",
        "It cannot be undone, which is why it asks first.",
      ],
    }),
    know: () => ["Private repositories are never included anywhere.", "Turning sharing off removes you from that pod's figures."],
    faq: () => [["Does the site keep my GitHub password?", "No; sign-in goes through GitHub and asks for no permissions."]],
  },
];

/** The topic order: the groups in order, each group's topics in the order shown. */
export const HOW_ORDER = HOW_GROUPS.flatMap((group) => group.sections);

/**
 * One topic by id.
 * @param {string} id
 * @returns {HowTopic | undefined}
 */
export function howTopic(id) {
  return HOW_TOPICS.find((topic) => topic.id === id);
}

/**
 * Every string a topic shows, for tests (wording, links, leak checks).
 * @param {HowTopic} topic
 * @param {HowFacts} [facts]
 * @returns {string[]}
 */
export function topicStrings(topic, facts = HOW_FACTS) {
  const out = [topic.title, topic.id, topic.page, topic.lead(facts)];
  for (const [value, unit, label] of topic.facts(facts)) {
    out.push(`${String(value)} ${unit}`.trim(), label);
  }
  for (const [title, body] of topic.steps(facts)) out.push(title, body);
  const example = topic.example(facts);
  out.push(example.title, ...example.lines);
  out.push(...topic.know(facts));
  for (const [q, a] of topic.faq(facts)) out.push(q, a);
  return out;
}

/**
 * Every string on the page (all topics), for the tests.
 * @param {HowFacts} [facts]
 * @returns {string[]}
 */
export function howStrings(facts = HOW_FACTS) {
  const out = [];
  for (const group of HOW_GROUPS) out.push(group.title, group.blurb);
  for (const topic of HOW_TOPICS) out.push(...topicStrings(topic, facts));
  return out;
}

/**
 * Compatibility view for the tests that read topics as { id, title, links, body(f) }. New code
 * reads HOW_TOPICS; the body is everything the topic says.
 * @type {{ id: string, title: string, body: (facts: HowFacts) => string[], links: { label: string, href: string }[] }[]}
 */
export const HOW_SECTIONS = HOW_TOPICS.map((topic) => ({
  id: topic.id,
  title: topic.title,
  body: (facts) => topicStrings(topic, { ...HOW_FACTS, ...facts }).slice(1),
  links: [{ label: `Go to ${topic.page.split(" · ").pop()}`, href: topic.href }],
}));
