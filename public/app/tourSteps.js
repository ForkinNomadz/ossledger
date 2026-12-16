// @ts-check
// Four themed tours (D27): every step names a real element on its real page; fallback wording /
// fallbackSelector cover pages that need a pod; firstUnexplainedWord checks word order per tour.

/**
 * @typedef {object} TourStep
 * @property {string} id
 * @property {string} page
 * @property {string} [tab]
 * @property {string} selector
 * @property {string} text        at most two short sentences: what this is, and what you do
 * @property {string} [fallback]  said instead when `selector` is not on the page
 * @property {string} [fallbackSelector]
 * @property {{ text: string, control: string }} [tryIt]
 * @property {{ label: string, href: string }} [link]
 */

/** @typedef {object} Tour
 * @property {string} id
 * @property {string} title
 * @property {string} blurb
 * @property {TourStep[]} steps
 */

/** The element every step can fall back to: the page's own header, which every page draws. */
export const FALLBACK_TARGET = "#main .ph";

/**
 * The app's own words, and the plain-English phrase that explains each one. A tour may use a
 * word freely from the step that carries its explanation onwards.
 * @type {{ word: string, plain: string }[]}
 */
export const APP_WORDS = [
  { word: "pull request", plain: "a change you have asked a project to accept" },
  { word: "pod", plain: "a small group you share progress with" },
  { word: "claim", plain: "marks it as yours" },
  { word: "leaderboard", plain: "ranks the members who share by what they got merged" },
  { word: "rotation", plain: "takes turns" },
  { word: "review", plain: "a second pair of eyes on your pull request" },
  { word: "credits", plain: "points for work you did for other people" },
  { word: "lesson", plain: "a note you save about your own work" },
  { word: "alerts", plain: "messages about what changed" },
  { word: "token", plain: "a password for a tool" },
];

/** Words this interface never shows, so the tours never say them. */
export const BANNED_TERMS = [
  "standard", "space", "spaces", "webhook", "endpoint", "mcp", "claim_terms", "move_state",
  "rotation_turn", "sync chunk", "ledger", "tick", "plant", "d21", "d22", "d23", "d24",
  "credit_entries", "pod_review_requests", "open_issues", "space_members", "sharing_prefs",
];

/**
 * Where each target lives: one place that ties a selector to its page, so a step pointing at
 * another page's element is a test failure. It holds every step's own selector, every fallback
 * selector and every control a try-it names.
 * @type {Record<string, string>}
 */
export const PAGE_OF_TARGET = {
  "#main .ph": "overview",
  '[data-tour="overview-needs"]': "overview",
  "#main tbody button.pr": "overview",
  '[data-tour="stats-charts"]': "stats",
  '[data-card="issues"]': "work",
  '[data-card="issues"] tbody button': "work",
  '[data-card="followed-repos"]': "work",
  '[data-tour="pod-explainer"]': "pods",
  '[data-tour="pod-explainer-leaderboard"]': "pods",
  '[data-tour="pod-explainer-rotation"]': "pods",
  '[data-tour="pod-explainer-reviews"]': "pods",
  '[data-tour="pod-explainer-credits"]': "pods",
  '[data-tour="pod-members"]': "pods",
  '[data-card="pod-channel"]': "pods",
  '[data-tour="pod-activity"] .aml-now': "pods",
  '[data-tour="pod-activity"] .aml-board': "pods",
  '[data-tour="pod-activity"] .aml-feed': "pods",
  '[data-card="metrics"] .aml-podline': "pods",
  '[data-card="leaderboard"] .aml-live': "pods",
  '[data-card="rotation"] .rt-next': "pods",
  '[data-card="rotation"] .rt-myturn': "pods",
  '[data-card="rotation"] .rt-prog': "pods",
  '[data-card="reviews"] .rev-tools': "pods",
  '[data-card="credits"] .cr-bal': "pods",
  '[data-card="credits"] .cr-weeks': "pods",
  '[data-card="lessons"]': "lessons",
  '[data-tour="alerts-list"]': "alerts",
  "[data-readall]:not([disabled])": "alerts",
  '[data-card="tokens"]': "settings",
  '[data-card="tokens"] button': "settings",
  "[data-call-log]": "settings",
  '[data-card="account"]': "settings",
};

const HOW = { label: "Read how it works", href: "#/how" };
/** @type {Tour[]} */
export const TOURS = [
  {
    id: "start",
    title: "Getting started",
    blurb: "Overview, your pull requests, Stats, finding and claiming work.",
    steps: [
      {
        id: "overview",
        page: "overview",
        selector: "#main .ph",
        text:
          "This is Overview, where every visit starts: the pull requests that need you come first. A pull request is a change you have asked a project to accept.",
        fallback:
          "This is Overview, where every visit starts: the pull requests that need you come first. A pull request is a change you have asked a project to accept, and yours appear after the first sync.",
      },
      {
        id: "needs",
        page: "overview",
        selector: '[data-tour="overview-needs"]',
        text:
          "This card is your to-do list: a pull request in it is waiting on you, for a conflict, a comment to answer or a failed check.",
        fallback:
          "Nothing needs you yet. When a pull request is waiting on you, it appears in this card first.",
      },
      {
        id: "row",
        page: "overview",
        selector: "#main tbody button.pr",
        text:
          "Each row is one pull request. Open it to see what is waiting and to draft a follow-up message to copy.",
        fallback:
          "Each row here is one pull request. You have none yet: they appear after your first sync, which the button at the top of this page starts.",
        tryIt: { text: "Click a row to open it.", control: "#main tbody button.pr" },
      },
      {
        id: "stats",
        page: "stats",
        selector: '[data-tour="stats-charts"]',
        text:
          "Stats counts what happened to your pull requests: how they ended, how long merging took and when you were most active.",
        fallback:
          "Stats counts what happened to your pull requests, and how long merging took. It fills in as your first sync brings them over.",
      },
      {
        id: "work",
        page: "work",
        selector: '[data-card="issues"]',
        text:
          "Find work lists open issues from your pod, a small group you share progress with. Claiming one marks it as yours, so nobody else starts the same job.",
        fallback:
          "Find work lists open issues you can pick up. A pod is a small group you share progress with; create or join one and its projects appear here, and you can mark an issue as yours.",
        tryIt: { text: "Click Claim on an issue to take it.", control: '[data-card="issues"] tbody button' },
      },
      {
        id: "followed",
        page: "work",
        selector: '[data-card="followed-repos"]',
        text:
          "Repos you follow are yours, not the pod's. Add a public repository in Settings and its open issues appear here.",
        fallback:
          "Repos you follow are yours, not the pod's. Add a public repository in Settings and its open issues are listed here.",
        link: HOW,
      },
    ],
  },
  {
    id: "pod",
    title: "Your pod",
    blurb: "Joining, sharing, the board and timeline, figures and the weekly score.",
    steps: [
      {
        id: "pod-members",
        page: "pods",
        tab: "members",
        selector: '[data-tour="pod-members"]',
        fallbackSelector: '[data-tour="pod-explainer"]',
        text:
          "A pod is a small group you share progress with: start one, or join with an invite code. Sharing starts off, and each member chooses per pod.",
        fallback:
          "A pod is a small group you share progress with. Create one, or join one with an invite code, and this page lists who is in it and who shares.",
      },
      {
        id: "pod-activity",
        page: "pods",
        tab: "activity",
        selector: '[data-tour="pod-activity"] .aml-now',
        fallbackSelector: '[data-tour="pod-explainer"]',
        text:
          "Activity opens with counts, then a board of each sharing member's open pull requests: a pull request is a change you have asked a project to accept.",
        fallback:
          "Activity shows a pod's counts, the board of open pull requests (a change you have asked a project to accept) and a timeline. Join a pod and share with it to see it.",
      },
      {
        id: "pod-board",
        page: "pods",
        tab: "activity",
        selector: '[data-tour="pod-activity"] .aml-board',
        fallbackSelector: '[data-tour="pod-explainer"]',
        text:
          "The board gives each sharing member a lane of their open pull requests. Filter it by project, to work stuck for a while, or to the author's move.",
        fallback:
          "The board would show each member's open pull requests, with filters for stuck work and the author's move. It fills in once you share with a pod.",
      },
      {
        id: "pod-timeline",
        page: "pods",
        tab: "activity",
        selector: '[data-tour="pod-activity"] .aml-feed',
        fallbackSelector: '[data-tour="pod-explainer"]',
        text:
          "The timeline lists what happened, newest first, one page at a time. It covers recent history; older work is on each member's Stats page.",
        fallback:
          "The timeline lists what happened in the pod, newest first, one page at a time. It appears once you join a pod and share with it.",
      },
      {
        id: "pod-metrics",
        page: "pods",
        tab: "metrics",
        selector: '[data-card="metrics"] .aml-podline',
        fallbackSelector: '[data-tour="pod-explainer"]',
        text:
          "Metrics puts the pod's figures in one line, a compare chart beside them and a card for each member who shares.",
        fallback:
          "Metrics shows a pod's figures, a compare chart and a card for each member who shares. Join a pod and share with it to see your own card.",
      },
      {
        id: "pod-leaderboard",
        page: "pods",
        tab: "leaderboard",
        selector: '[data-card="leaderboard"] .aml-live',
        fallbackSelector: '[data-tour="pod-explainer-leaderboard"]',
        text:
          "The leaderboard ranks the members who share by what they got merged this week. Weeks freeze when they end, and the season adds the recent ones up.",
        fallback:
          "A leaderboard ranks the members who share by what they got merged, week by week. Join a pod and share with it and this one fills in.",
      },
      {
        id: "pod-channel",
        page: "pods",
        tab: "members",
        selector: '[data-card="pod-channel"]',
        fallbackSelector: '[data-tour="pod-explainer"]',
        text:
          "The pod's owner can add a Discord channel here for night offers, second looks and the weekly result. Members see whether it is on.",
        fallback:
          "The pod's owner can add a Discord channel for night offers, second looks and the weekly result. It appears here once you are in a pod.",
        link: HOW,
      },
    ],
  },
  {
    id: "turns",
    title: "Turns and points",
    blurb: "Who's next, taking and extending a turn, reviews, your statement.",
    steps: [
      {
        id: "turns-next",
        page: "pods",
        tab: "rotation",
        selector: '[data-card="rotation"] .rt-next',
        fallbackSelector: '[data-tour="pod-explainer-rotation"]',
        text:
          "Rotation takes turns across the repositories of your pod, a small group you share progress with. Who's next runs the same rule forward, so you can see your coming turn.",
        fallback:
          "A rotation takes turns across a pod's repositories, so none is left out; a pod is a small group you share progress with. Join a pod and its repositories start taking turns among you.",
      },
      {
        id: "turns-myturn",
        page: "pods",
        tab: "rotation",
        selector: '[data-card="rotation"] .rt-myturn',
        fallbackSelector: '[data-tour="pod-explainer-rotation"]',
        text:
          "When a turn is offered to you, take it, choose Not now, or skip this repository. Not now keeps your place; skipping leaves that repository's rotation until you rejoin.",
        fallback:
          "When a turn is offered, you can take it, choose Not now, or skip that repository. Skipping leaves its rotation until you rejoin.",
      },
      {
        id: "turns-length",
        page: "pods",
        tab: "rotation",
        selector: '[data-card="rotation"] .rt-prog',
        fallbackSelector: '[data-tour="pod-explainer-rotation"]',
        text:
          "A turn lasts as long as the repository's owner set. With an open pull request - a change you have asked a project to accept - you can extend it, and a turn nobody touches returns to the queue.",
        fallback:
          "A turn lasts as long as the repository's owner set. With an open pull request - a change you have asked a project to accept - you can extend it.",
      },
      {
        id: "turns-reviews",
        page: "pods",
        tab: "reviews",
        selector: '[data-card="reviews"] .rev-tools',
        fallbackSelector: '[data-tour="pod-explainer-reviews"]',
        text:
          "Ask for a review when you want a second pair of eyes on your pull request before it goes upstream. Someone takes it, then marks it done with one line about what they said.",
        fallback:
          "A review is a second pair of eyes on your pull request before it goes upstream. Peer reviews appear here once you are in a pod together.",
      },
      {
        id: "turns-credits",
        page: "pods",
        tab: "credits",
        selector: '[data-card="credits"] .cr-bal',
        fallbackSelector: '[data-tour="pod-explainer-credits"]',
        text:
          "Credits are points for work you did for other people, kept per pod. The tab opens with your balance and how it is worked out.",
        fallback:
          "Credits are points for work you did for other people, kept per pod. Balances appear here once you share with a pod.",
      },
      {
        id: "turns-weeks",
        page: "pods",
        tab: "credits",
        selector: '[data-card="credits"] .cr-weeks',
        fallbackSelector: '[data-tour="pod-explainer-credits"]',
        text:
          "Week by week shows recent history as bars. Pick a week to see what came in.",
        fallback:
          "Week by week shows the recent history of your credits as bars. Pick a week to see what came in.",
        link: HOW,
      },
    ],
  },
  {
    id: "tools",
    title: "Alerts and agents",
    blurb: "Alerts and Discord, the pod channel, connecting your agent, your data.",
    steps: [
      {
        id: "alerts",
        page: "alerts",
        selector: '[data-tour="alerts-list"]',
        text:
          "Alerts are messages about what changed on your work, newest first. Turn on Discord messages in Settings if you want them as chat pings too.",
        fallback:
          "Alerts are messages about what changed on your work. You have none yet; they appear as your pull requests, each a change you have asked a project to accept, move.",
        tryIt: { text: "Click Mark all as read to clear the list.", control: "[data-readall]:not([disabled])" },
      },
      {
        id: "lessons",
        page: "lessons",
        selector: '[data-card="lessons"]',
        text:
          "A lesson is a note you save about your own work: what you would do differently next time. Lessons stay private until you offer one, without your name, to the group's guide.",
        fallback:
          "A lesson is a note you save about your own work. Save one from a pull request and it appears on this page.",
      },
      {
        id: "agent-token",
        page: "settings",
        selector: '[data-card="tokens"]',
        text:
          "Make a token here for a tool you run yourself, such as your agent. A token is a password for a tool; pick read-only unless it needs to change things.",
        fallback:
          "Make a token here for a tool you run yourself. A token is a password for a tool, and a read token only sees what you see.",
        tryIt: { text: "Click Create a read-only token to make one.", control: '[data-card="tokens"] button' },
      },
      {
        id: "agent-log",
        page: "settings",
        selector: "[data-call-log]",
        text:
          "Every change an agent makes with your token is listed here: what it did, where and whether it worked. Revoking the token stops it at once.",
        fallback:
          "Every change an agent makes with your token is listed here. Make a token first and its calls show up on its card.",
      },
      {
        id: "privacy",
        page: "settings",
        selector: '[data-card="account"]',
        text:
          "This site asks GitHub for no permissions and reads public data only. You see only your own data unless you share it with a pod, a small group you share progress with, and you can delete your account here.",
        fallback:
          "This site asks GitHub for no permissions and reads public data only. You can turn sharing off for a pod, a small group you share progress with, or delete your account here.",
        link: HOW,
      },
    ],
  },
];

/**
 * @param {string} id
 * @returns {Tour | undefined}
 */
export function tourById(id) {
  return TOURS.find((entry) => entry.id === id);
}

/** Every step of every tour, in picker order. */
export function allTourSteps() {
  return TOURS.flatMap((entry) => entry.steps);
}

/**
 * How many sentences a piece of text is, counted the plain way (a full stop, question mark or
 * exclamation mark, followed by a space or the end).
 * @param {string} text
 * @returns {number}
 */
export function sentenceCount(text) {
  return text
    .split(/[.!?]+(?:\s|$)/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0).length;
}

/**
 * The first app word (in the order the words are listed) that a step uses without the phrase
 * that explains it, walking the steps in order. `null` means every word is introduced properly.
 * @param {TourStep[]} [steps]
 * @returns {{ step: number, word: string } | null}
 */
export function firstUnexplainedWord(steps = allTourSteps()) {
  /** @type {Record<string, boolean>} */
  const explained = {};
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) continue;
    const text = step.text.toLowerCase();
    for (const entry of APP_WORDS) {
      const word = entry.word.toLowerCase();
      if (!new RegExp(`\\b${word}[a-z]*\\b`).test(text)) continue;
      const plain = entry.plain.toLowerCase();
      if (text.includes(plain)) explained[word] = true;
      if (explained[word] !== true) return { step: index, word };
    }
  }
  return null;
}

/**
 * Every banned term a step's text contains, with the step's index. Empty is clean.
 * @param {TourStep[]} [steps]
 * @returns {{ step: number, term: string }[]}
 */
export function bannedTermUses(steps = allTourSteps()) {
  const found = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) continue;
    const text = step.text.toLowerCase();
    for (const term of BANNED_TERMS) {
      if (new RegExp(`\\b${term}\\b`).test(text)) found.push({ step: index, term });
    }
  }
  return found;
}
