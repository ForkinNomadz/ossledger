/**
 * Writes the M0 timeline fixtures.
 *
 *   fixtures/github-timeline-page-50.json              50 events, realistic shapes and sizes
 *   fixtures/github-timeline-page-50-long-bodies.json  the same page with long review/comment bodies
 *
 * Why realism matters: the first version of this fixture averaged 234 bytes per event, so the CPU
 * figure it produced was about 20x too good. A real public timeline page
 * (`repos/NousResearch/hermes-agent/issues/167203/timeline?per_page=50`, public read, measured
 * 2026-12-10) averages about 5 KB per event, because GitHub inlines a full user object (~700 B) on
 * every actor, a signature and payload on every `committed` event (~2.4 KB), and a whole embedded
 * issue on every `cross-referenced` event.
 *
 * So: invented logins, invented prose, invented shas and URLs - no real user data - but the real
 * key structure per event type, copied from that page, and sizes in the same range.
 *
 * Run: node fixtures/build_fixture.mjs
 */
import { writeFileSync } from "node:fs";

const SEED = 20261210;
const ORG = "example-org";
const REPO = "example-repo";

/** Deterministic PRNG (mulberry32) so the fixtures are reproducible byte for byte. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = rng(SEED);
const pick = (items) => items[Math.floor(rand() * items.length) % items.length];
const intBetween = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

const HUMANS = ["member-alpha", "member-bravo", "maint-charlie", "reviewer-delta", "reviewer-echo"];
const BOTS = ["dependabot[bot]", "github-actions[bot]"];

const HEX = "0123456789abcdef";
function sha() {
  let out = "";
  for (let i = 0; i < 40; i += 1) out += HEX[Math.floor(rand() * 16)];
  return out;
}

function base64ish(length) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < length; i += 1) out += chars[Math.floor(rand() * chars.length)];
  return out;
}

/** A full GitHub user object: 19 keys, ~700 bytes, exactly what the API inlines. */
function user(login) {
  const type = login.endsWith("[bot]") ? "Bot" : "User";
  return {
    login,
    id: intBetween(100000, 99999999),
    node_id: `MDQ6VXNlcj${base64ish(9)}`,
    avatar_url: `https://avatars.githubusercontent.com/u/${intBetween(1000, 99999999)}?v=4`,
    gravatar_id: "",
    url: `https://api.github.com/users/${login}`,
    html_url: `https://github.com/${login}`,
    followers_url: `https://api.github.com/users/${login}/followers`,
    following_url: `https://api.github.com/users/${login}/following{/other_user}`,
    gists_url: `https://api.github.com/users/${login}/gists{/gist_id}`,
    starred_url: `https://api.github.com/users/${login}/starred{/owner}{/repo}`,
    subscriptions_url: `https://api.github.com/users/${login}/subscriptions`,
    organizations_url: `https://api.github.com/users/${login}/orgs`,
    repos_url: `https://api.github.com/users/${login}/repos`,
    events_url: `https://api.github.com/users/${login}/events{/privacy}`,
    received_events_url: `https://api.github.com/users/${login}/received_events`,
    type,
    user_view_type: "public",
    site_admin: false,
  };
}

const SENTENCES = [
  "This changes the retry path so a failed chunk keeps its cursor instead of restarting.",
  "Please add a test that fails before the fix; the current coverage would not catch a regression here.",
  "I think the guard belongs in the handler rather than the route table, so every caller gets it.",
  "Two nits, both style: the helper name and the unused import on line 12.",
  "Left a question about the edge case where the timeline page is empty.",
  "Confirmed locally that the migration applies twice without error.",
  "The docstring still describes the old behaviour and should be updated with the code.",
  "Nice cleanup. The only thing I would change is the error shape so clients can branch on it.",
];

const REVIEW_BODIES = ["", "", ...SENTENCES];

const COMMIT_MESSAGES = [
  "Fix cursor loss on a partial chunk\n\nWhen the chunk budget ran out mid-page the cursor was dropped, so the next tick\nre-read the same page. Keep the cursor and resume.",
  "Add guard for an empty timeline page\n\nAn empty page means the PR has no events yet; return zero rows rather than\nthrowing.",
  "Correct the event key for commit events\n\nCommitted events carry no id. Use the commit sha as the event key so review\nrounds can still line up with author commits.",
  "Tidy the mapper and add a fixture for each event type",
  "Resume the chunk from the saved cursor\n\nThe previous tick stopped at the call budget with three pages left. The cursor\nis written before the budget check returns, so the next tick picks up exactly\nwhere this one stopped instead of re-reading the first page. This is the whole\nreason the sync is chunked: a run never holds a long connection, and a failed\nrun never loses work.\n\nAlso adds a test that runs the same chunk twice and asserts zero duplicate rows,\nwhich is the property the resume depends on.",
  "Match the target repo's error shape\n\nClients branch on the error code, not the prose, so return the code only.",
];

/** An invented prose body of roughly `target` characters. */
function body(target, longBodies) {
  if (target === 0) return "";
  let text = "";
  while (text.length < target) {
    text += `${pick(SENTENCES)}${longBodies || rand() > 0.5 ? `\n\n${pick(SENTENCES)}` : ""} `;
  }
  return text.trim().slice(0, target);
}

const commentUrl = (id) => `https://api.github.com/repos/${ORG}/${REPO}/issues/comments/${id}`;
const prHtmlUrl = () => `https://github.com/${ORG}/${REPO}/pull/167203`;
const prApiUrl = () => `https://api.github.com/repos/${ORG}/${REPO}/pulls/167203`;
const issueApiUrl = () => `https://api.github.com/repos/${ORG}/${REPO}/issues/167203`;

function commentEvent(login, longBodies) {
  const id = intBetween(1000000000, 2999999999);
  const who = user(login);
  const created = new Date(Date.UTC(2026, 10, 1, 9, 0, 0) + intBetween(0, 500) * 60000).toISOString();
  return {
    url: commentUrl(id),
    html_url: `${prHtmlUrl()}#issuecomment-${id}`,
    issue_url: issueApiUrl(),
    id,
    node_id: `IC_kwDO${base64ish(14)}`,
    user: who,
    created_at: created,
    updated_at: created,
    body: body(longBodies ? intBetween(1200, 3500) : intBetween(180, 700), longBodies),
    author_association: pick(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", "NONE"]),
    reactions: {
      url: `https://api.github.com/repos/${ORG}/${REPO}/issues/comments/${id}/reactions`,
      total_count: intBetween(0, 6),
      "+1": intBetween(0, 3),
      "-1": 0,
      laugh: 0,
      hooray: intBetween(0, 1),
      confused: 0,
      heart: 0,
      rocket: 0,
      eyes: 0,
    },
    performed_via_github_app: null,
    minimized: null,
    event: "commented",
    actor: who,
  };
}

function reviewedEvent(login, longBodies) {
  const id = intBetween(1000000000, 2999999999);
  const submitted = new Date(Date.UTC(2026, 10, 2, 9, 0, 0) + intBetween(0, 500) * 60000).toISOString();
  const hasBody = pick(REVIEW_BODIES) !== "";
  return {
    id,
    node_id: `PRR_kwDO${base64ish(14)}`,
    user: user(login),
    body: hasBody ? body(longBodies ? intBetween(900, 2600) : intBetween(120, 480), longBodies) : "",
    commit_id: sha(),
    state: pick(["approved", "changes_requested", "commented"]),
    html_url: `${prHtmlUrl()}#pullrequestreview-${id}`,
    pull_request_url: prApiUrl(),
    _links: {
      html: { href: `${prHtmlUrl()}#pullrequestreview-${id}` },
      pull_request: { href: prApiUrl() },
    },
    submitted_at: submitted,
    updated_at: submitted,
    author_association: pick(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"]),
    event: "reviewed",
  };
}

/** No `id`, no `actor`: the author/committer objects and a signed payload carry the size. */
function committedEvent() {
  const commitSha = sha();
  const date = new Date(Date.UTC(2026, 10, 3, 9, 0, 0) + intBetween(0, 500) * 60000).toISOString();
  const person = {
    name: pick(["Member Alpha", "Member Bravo", "Charlie Maintainer"]),
    email: `${intBetween(100000, 99999999)}+member@users.noreply.github.com`,
    date,
  };
  const parentSha = sha();
  return {
    sha: commitSha,
    node_id: `C_kwDO${base64ish(18)}`,
    url: `https://api.github.com/repos/${ORG}/${REPO}/git/commits/${commitSha}`,
    html_url: `https://github.com/${ORG}/${REPO}/commit/${commitSha}`,
    author: { ...person },
    committer: { ...person },
    tree: {
      sha: sha(),
      url: `https://api.github.com/repos/${ORG}/${REPO}/git/trees/${sha()}`,
    },
    message: `${pick(COMMIT_MESSAGES)}\n\n${body(intBetween(400, 1200), false)}`,
    parents: [
      {
        sha: parentSha,
        url: `https://api.github.com/repos/${ORG}/${REPO}/git/commits/${parentSha}`,
        html_url: `https://github.com/${ORG}/${REPO}/commit/${parentSha}`,
      },
    ],
    verification: {
      verified: false,
      reason: "unsigned",
      signature: base64ish(658),
      payload: `{"tree": "${sha()}", "parents": ["${parentSha}"], "author": {"name": "Member Alpha", "email": "member@users.noreply.github.com", "date": "2026-11-03T09:00:00Z"}, "committer": {"name": "GitHub", "email": "noreply@github.com", "date": "2026-11-03T09:00:00Z"}, "message": "${base64ish(1726)}"}`,
      verified_at: null,
    },
    event: "committed",
  };
}

/** closed / merged / reopened / head_ref_force_pushed / ready_for_review share this shape. */
function actorEvent(event, login) {
  const id = intBetween(1000000000, 2999999999);
  return {
    id,
    node_id: `${event.slice(0, 2).toUpperCase()}_kwDO${base64ish(12)}`,
    actor: user(login),
    commit_id: sha(),
    commit_url: `https://api.github.com/repos/${ORG}/${REPO}/commits/${sha()}`,
    created_at: new Date(Date.UTC(2026, 10, 4, 9, 0, 0) + intBetween(0, 500) * 60000).toISOString(),
    event,
    ...(event === "closed" ? { state_reason: "completed", intent: null } : {}),
    performed_via_github_app: null,
    url: `https://api.github.com/repos/${ORG}/${REPO}/issues/events/${id}`,
  };
}

function labeledEvent() {
  const id = intBetween(1000000000, 2999999999);
  return {
    id,
    node_id: `LE_l${base64ish(12)}`,
    url: `https://api.github.com/repos/${ORG}/${REPO}/issues/events/${id}`,
    actor: user(pick(HUMANS)),
    created_at: new Date(Date.UTC(2026, 10, 5, 9, 0, 0) + intBetween(0, 400) * 60000).toISOString(),
    event: "labeled",
    commit_id: null,
    commit_url: null,
    label: {
      name: pick(["bug", "enhancement", "good first issue", "needs-repro"]),
      color: base64ish(6),
      description: "Invented label for the fixture",
    },
    performed_via_github_app: null,
  };
}

function crossReferencedEvent(longBodies) {
  const number = intBetween(100, 900);
  return {
    actor: user(pick(HUMANS)),
    created_at: new Date(Date.UTC(2026, 10, 6, 9, 0, 0) + intBetween(0, 400) * 60000).toISOString(),
    updated_at: new Date(Date.UTC(2026, 10, 6, 12, 0, 0)).toISOString(),
    source: {
      type: "issue",
      repository: {
        id: intBetween(1000000, 9999999),
        node_id: `R_kgDO${base64ish(12)}`,
        name: REPO,
        full_name: `${ORG}/${REPO}`,
        private: false,
        owner: user("maint-charlie"),
        html_url: `https://github.com/${ORG}/${REPO}`,
        description: "Invented repository description for the fixture",
        fork: false,
        url: `https://api.github.com/repos/${ORG}/${REPO}`,
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z",
        pushed_at: "2026-11-01T00:00:00Z",
        clone_url: `https://github.com/${ORG}/${REPO}.git`,
        ssh_url: `git@github.com:${ORG}/${REPO}.git`,
        default_branch: "main",
        open_issues_count: intBetween(1, 300),
        language: "TypeScript",
        license: { key: "agpl-3.0", name: "GNU Affero General Public License v3.0", spdx_id: "AGPL-3.0" },
      },
      issue: {
        url: `https://api.github.com/repos/${ORG}/${REPO}/issues/${number}`,
        repository_url: `https://api.github.com/repos/${ORG}/${REPO}`,
        labels_url: `https://api.github.com/repos/${ORG}/${REPO}/issues/${number}/labels{/name}`,
        html_url: `${prHtmlUrl()}`,
        id: intBetween(1000000000, 2999999999),
        node_id: `I_kwDO${base64ish(14)}`,
        number,
        title: "Invented issue title that is long enough to look like a real one",
        user: user(pick(HUMANS)),
        labels: [],
        state: "open",
        locked: false,
        assignee: null,
        assignees: [],
        milestone: null,
        comments: intBetween(0, 20),
        created_at: "2026-10-01T09:00:00Z",
        updated_at: "2026-11-01T09:00:00Z",
        closed_at: null,
        author_association: "MEMBER",
        body: body(longBodies ? intBetween(24000, 32000) : intBetween(16000, 22000), longBodies),
        labels: [
          { id: intBetween(1000000, 9999999), node_id: `LA_kwDO${base64ish(12)}`, url: `https://api.github.com/repos/${ORG}/${REPO}/labels/bug`, name: "bug", color: "d73a4a", default: true, description: "Something is not working" },
          { id: intBetween(1000000, 9999999), node_id: `LA_kwDO${base64ish(12)}`, url: `https://api.github.com/repos/${ORG}/${REPO}/labels/needs-repro`, name: "needs-repro", color: "fbca04", default: false, description: "Cannot be reproduced yet" },
          { id: intBetween(1000000, 9999999), node_id: `LA_kwDO${base64ish(12)}`, url: `https://api.github.com/repos/${ORG}/${REPO}/labels/sync`, name: "sync", color: "0e8a16", default: false, description: null },
        ],
        reactions: {
          url: `https://api.github.com/repos/${ORG}/${REPO}/issues/${number}/reactions`,
          total_count: intBetween(0, 9), "+1": intBetween(0, 4), "-1": 0, laugh: 0, hooray: 0,
          confused: 0, heart: 0, rocket: 0, eyes: 0,
        },
        timeline_url: `https://api.github.com/repos/${ORG}/${REPO}/issues/${number}/timeline`,
        repository_url_v2: `https://api.github.com/repos/${ORG}/${REPO}`,
        comments_url: `https://api.github.com/repos/${ORG}/${REPO}/issues/${number}/comments`,
        events_url: `https://api.github.com/repos/${ORG}/${REPO}/issues/${number}/events`,
        active_lock_reason: null,
        state_reason: null,
        closed_by: null,
        draft: false,
        pull_request: {
          url: `https://api.github.com/repos/${ORG}/${REPO}/pulls/${number}`,
          html_url: `https://github.com/${ORG}/${REPO}/pull/${number}`,
          diff_url: `https://github.com/${ORG}/${REPO}/pull/${number}.diff`,
          patch_url: `https://github.com/${ORG}/${REPO}/pull/${number}.patch`,
          merged_at: null,
        },
      },
    },
    event: "cross-referenced",
  };
}

function reviewRequestedEvent() {
  return {
    id: intBetween(1000000000, 2999999999),
    node_id: `RR_kwDO${base64ish(14)}`,
    actor: user(pick(HUMANS)),
    created_at: new Date(Date.UTC(2026, 10, 7, 9, 0, 0) + intBetween(0, 300) * 60000).toISOString(),
    event: "review_requested",
    commit_id: null,
    commit_url: null,
    requested_reviewer: user(pick(HUMANS)),
    review_requester: user(pick(HUMANS)),
    performed_via_github_app: null,
  };
}

function mentionedEvent() {
  return {
    id: intBetween(1000000000, 2999999999),
    node_id: `MN_kwDO${base64ish(14)}`,
    actor: user(pick(HUMANS)),
    created_at: new Date(Date.UTC(2026, 10, 8, 9, 0, 0) + intBetween(0, 300) * 60000).toISOString(),
    event: "mentioned",
    commit_id: null,
    commit_url: null,
    performed_via_github_app: null,
    url: `https://api.github.com/repos/${ORG}/${REPO}/issues/events/${intBetween(1000, 2000)}`,
  };
}

function simpleDroppedEvent(event) {
  const id = intBetween(1000000000, 2999999999);
  return {
    id,
    node_id: `${event.slice(0, 2).toUpperCase()}_kwDO${base64ish(12)}`,
    actor: user(pick(HUMANS)),
    created_at: new Date(Date.UTC(2026, 10, 9, 9, 0, 0) + intBetween(0, 200) * 60000).toISOString(),
    event,
    commit_id: null,
    commit_url: null,
    performed_via_github_app: null,
    url: `https://api.github.com/repos/${ORG}/${REPO}/issues/events/${id}`,
    ...(event === "renamed" ? { rename: { from: "old-title", to: "new-title" } } : {}),
  };
}

/**
 * 50 events: the 28 the ledger keeps (reviewed, committed, commented, closed, merged, reopened,
 * head_ref_force_pushed, ready_for_review) and 22 it drops but must count.
 */
const PLAN = [
  // kept by the ledger: 28
  ...Array.from({ length: 8 }, () => "reviewed"),
  ...Array.from({ length: 8 }, () => "committed"),
  ...Array.from({ length: 6 }, () => "commented"),
  "closed",
  "merged",
  "reopened",
  ...Array.from({ length: 2 }, () => "head_ref_force_pushed"),
  "ready_for_review",
  // dropped but counted: 22
  ...Array.from({ length: 6 }, () => "labeled"),
  ...Array.from({ length: 5 }, () => "cross-referenced"),
  ...Array.from({ length: 4 }, () => "review_requested"),
  ...Array.from({ length: 3 }, () => "mentioned"),
  ...Array.from({ length: 2 }, () => "subscribed"),
  "head_ref_deleted",
  "renamed",
];

function buildPage(longBodies) {
  let botIndex = 0;
  return PLAN.map((event) => {
    const isBot = rand() < 0.12;
    const login = isBot ? BOTS[botIndex++ % BOTS.length] : pick(HUMANS);

    switch (event) {
      case "commented":
        return commentEvent(login, longBodies);
      case "reviewed":
        return reviewedEvent(login, longBodies);
      case "committed":
        return committedEvent();
      case "labeled":
        return labeledEvent();
      case "cross-referenced":
        return crossReferencedEvent(longBodies);
      case "review_requested":
        return reviewRequestedEvent();
      case "mentioned":
        return mentionedEvent();
      case "subscribed":
      case "head_ref_deleted":
      case "renamed":
        return simpleDroppedEvent(event);
      default:
        return actorEvent(event, login);
    }
  });
}

function writeFixture(name, page) {
  const text = `${JSON.stringify(page, null, 2)}\n`;
  writeFileSync(new URL(`./${name}`, import.meta.url), text, "utf8");

  const sizes = page.map((event) => JSON.stringify(event).length);
  const mean = Math.round(sizes.reduce((a, b) => a + b, 0) / page.length);
  console.log(
    `${name}: ${page.length} events, ${(text.length / 1024).toFixed(1)} KB, mean ${mean} bytes/event`,
  );
}

writeFixture("github-timeline-page-50.json", buildPage(false));
writeFixture("github-timeline-page-50-long-bodies.json", buildPage(true));
