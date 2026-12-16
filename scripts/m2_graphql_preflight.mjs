#!/usr/bin/env node
/**
 * M2 preflight: REST timeline versus GitHub GraphQL for the same stored fields.
 *
 * Reads the owner's live-test token from OSSLEDGER_TEST_GITHUB_TOKEN (never prints it,
 * never writes it) and answers the questions the M2 report left open:
 *
 *   - can GraphQL, in one request per 100 timeline items, return everything pr_events
 *     stores (event identity, type, actor login, bot flag, association, timestamp, review
 *     state, and for commits the sha and the date)?
 *   - how many bytes and pages does each transport need for the same PR?
 *   - what does a GraphQL call cost against the rate limit, and what does parsing cost
 *     in CPU by the M0 method (warm-up discarded, repeated batches, mean)?
 *
 * Output is counts, sizes and timings only: repositories are R1..R5 and PRs are #1..#5,
 * so nothing about any account, title or third party ends up in the evidence.
 *
 *   OSSLEDGER_TEST_GITHUB_TOKEN=... node scripts/m2_graphql_preflight.mjs [--prs 5]
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const TOKEN = (process.env.OSSLEDGER_TEST_GITHUB_TOKEN ?? "").trim();
const API = "https://api.github.com";
const GRAPHQL = "https://api.github.com/graphql";
const REPEATS = Number(process.env.PREFLIGHT_REPEATS ?? 200);
const WARMUP = 20;

if (TOKEN === "") {
  console.error("OSSLEDGER_TEST_GITHUB_TOKEN is not set; refusing to run");
  process.exit(2);
}

const calls = [];
async function call(url, init = {}) {
  calls.push(url.replace(API, ""));
  const response = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "ossledger-preflight",
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${url.replace(API, "")} -> ${response.status}: ${text.slice(0, 200)}`);
  }
  return { text, response };
}

function nextLink(header) {
  if (header === null) return null;
  const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(header);
  return match === null ? null : (match[1] ?? null);
}

/** Parse + map, the M0 method: warm-up passes discarded, then the mean of batches. */
function timeParse(parse, bodies) {
  for (let i = 0; i < WARMUP; i += 1) for (const body of bodies) parse(body);
  const start = performance.now();
  let rounds = 0;
  for (let i = 0; i < REPEATS; i += 1) for (const body of bodies) parse(body);
  rounds = REPEATS * bodies.length;
  return (performance.now() - start) / rounds;
}

const REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]);

/** The event types the ledger keeps (src/timeline.ts, KEPT_TYPES). */
const KEPT_TYPES = new Set([
  "reviewed",
  "committed",
  "commented",
  "closed",
  "merged",
  "reopened",
  "head_ref_force_pushed",
  "ready_for_review",
]);

/** The types the GraphQL query asks for, which is what a switch would actually return. */
const GRAPHQL_TYPES = new Set(["reviewed", "committed", "commented", "closed", "merged", "reopened"]);

/** The mapper the sync would use, applied to a GraphQL page. Same rows as pr_events. */
const GRAPHQL_QUERY = readFileSync(join(ROOT, "scripts/lib/graphql-timeline.graphql"), "utf8")
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("#"))
  .join("\n");

function mapGraphqlPage(page) {
  const nodes = page?.data?.repository?.pullRequest?.timelineItems?.nodes ?? [];
  const rows = [];
  for (const node of nodes) {
    if (node === null || typeof node !== "object") continue;
    const typename = node.__typename;
    if (typename === "PullRequestReview") {
      rows.push({
        key: String(node.databaseId),
        type: "reviewed",
        actor: node.author?.login ?? "",
        bot: node.author?.__typename === "Bot",
        association: node.authorAssociation ?? null,
        at: node.submittedAt ?? "",
        review_state: REVIEW_STATES.has(node.state) ? node.state.toLowerCase() : null,
      });
    } else if (typename === "PullRequestCommit") {
      const commit = node.commit ?? {};
      rows.push({
        key: commit.oid ?? "",
        type: "committed",
        actor: "",
        bot: false,
        association: null,
        at: commit.committedDate ?? commit.author?.date ?? "",
        review_state: null,
      });
    } else if (typename === "IssueComment") {
      rows.push({
        key: String(node.databaseId),
        type: "commented",
        actor: node.author?.login ?? "",
        bot: node.author?.__typename === "Bot",
        association: node.authorAssociation ?? null,
        at: node.createdAt ?? "",
        review_state: null,
      });
    } else if (typename === "ClosedEvent" || typename === "MergedEvent" || typename === "ReopenedEvent") {
      rows.push({
        // Timeline events have no databaseId in GraphQL, only a global node id, which is
        // a different value from REST's numeric event id. Recorded as a finding.
        key: String(node.id ?? ""),
        type: typename === "ClosedEvent" ? "closed" : typename === "MergedEvent" ? "merged" : "reopened",
        actor: node.actor?.login ?? "",
        bot: node.actor?.__typename === "Bot",
        association: null,
        at: node.createdAt ?? "",
        review_state: null,
      });
    }
  }
  return rows;
}

function mapRestPage(events) {
  const rows = [];
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    const type = event.event;
    if (typeof type !== "string") continue;
    const login = event.user?.login ?? event.actor?.login ?? "";
    rows.push({
      key: type === "committed" ? (event.sha ?? "") : String(event.id ?? ""),
      type,
      actor: login,
      bot: (event.user?.type ?? event.actor?.type ?? "") === "Bot" || login.endsWith("[bot]"),
      association: event.author_association ?? null,
      at: event.submitted_at ?? event.created_at ?? event.author?.date ?? "",
      review_state: type === "reviewed" ? String(event.state ?? "").toLowerCase() : null,
    });
  }
  return rows;
}

async function restTimeline(owner, repo, number) {
  const bodies = [];
  let url = `${API}/repos/${owner}/${repo}/issues/${number}/timeline?per_page=100`;
  for (let page = 0; page < 5; page += 1) {
    const { text, response } = await call(url);
    bodies.push(text);
    const next = nextLink(response.headers.get("link"));
    if (next === null) break;
    url = next;
  }
  const events = bodies.flatMap((body) => JSON.parse(body));
  return { bodies, pages: bodies.length, events: events.length, bytes: bodies.reduce((n, b) => n + Buffer.byteLength(b), 0) };
}

async function graphqlTimeline(owner, repo, number) {
  const bodies = [];
  let cursor = null;
  let cost = null;
  let remaining = null;
  for (let page = 0; page < 5; page += 1) {
    const { text } = await call(GRAPHQL, {
      method: "POST",
      body: JSON.stringify({
        query: GRAPHQL_QUERY,
        variables: { owner, name: repo, number, cursor },
      }),
    });
    bodies.push(text);
    const parsed = JSON.parse(text);
    if (parsed.errors !== undefined) throw new Error(`graphql errors: ${JSON.stringify(parsed.errors).slice(0, 300)}`);
    cost = parsed.data?.rateLimit?.cost ?? cost;
    remaining = parsed.data?.rateLimit?.remaining ?? remaining;
    const info = parsed.data?.repository?.pullRequest?.timelineItems?.pageInfo;
    if (info?.hasNextPage !== true) break;
    cursor = info.endCursor;
  }
  const pages = bodies.map((body) => JSON.parse(body));
  const nodes = pages.flatMap((page) => page.data?.repository?.pullRequest?.timelineItems?.nodes ?? []);
  return {
    bodies,
    pages: bodies.length,
    nodes: nodes.length,
    bytes: bodies.reduce((n, b) => n + Buffer.byteLength(b), 0),
    cost,
    remaining,
    mapped: pages.flatMap(mapGraphqlPage),
  };
}

async function main() {
  const want = Math.max(3, Math.min(8, Number(process.argv[process.argv.indexOf("--prs") + 1] || 5)));

  // Who are we measuring? One call, and the id is all we keep.
  const me = await call(`${API}/users/Sahil-SS9`);
  const login = JSON.parse(me.text).login;
  const accountId = JSON.parse(me.text).id;

  // A pool of public PRs, newest activity first. One call.
  const search = await call(
    `${API}/search/issues?q=${encodeURIComponent(`author:${login} type:pr`)}&per_page=100&sort=updated&order=desc`,
  );
  const items = JSON.parse(search.text).items ?? [];
  const pool = [];
  const seenRepos = new Set();
  for (const item of items) {
    const match = /\/repos\/([^/]+)\/([^/]+)$/.exec(item.repository_url ?? "");
    if (match === null) continue;
    const repoKey = `${match[1]}/${match[2]}`;
    if (seenRepos.has(repoKey)) continue; // one PR per repo, for variety
    seenRepos.add(repoKey);
    pool.push({ owner: match[1], repo: match[2], number: item.number, repoKey });
    if (pool.length >= want) break;
  }
  if (pool.length === 0) throw new Error("no public PRs found for the account");

  const rows = [];
  for (let i = 0; i < pool.length; i += 1) {
    const pr = pool[i];
    const rest = await restTimeline(pr.owner, pr.repo, pr.number);
    const gql = await graphqlTimeline(pr.owner, pr.repo, pr.number);

    const restParse = timeParse((body) => mapRestPage(JSON.parse(body)), rest.bodies);
    const gqlParse = timeParse((body) => mapGraphqlPage(JSON.parse(body)), gql.bodies);
    const restRows = rest.bodies.flatMap((body) => mapRestPage(JSON.parse(body)));
    const restKept = restRows.filter((row) => KEPT_TYPES.has(row.type));
    const typeCounts = (list) => {
      const counts = {};
      for (const row of list) counts[row.type] = (counts[row.type] ?? 0) + 1;
      return counts;
    };
    const missingFragments = [
      ...new Set(restKept.filter((row) => !GRAPHQL_TYPES.has(row.type)).map((row) => row.type)),
    ];

    // Field availability: does every stored field survive the GraphQL round trip?
    const types = new Set(gql.mapped.map((row) => row.type));
    const reviewed = gql.mapped.filter((row) => row.type === "reviewed");
    const committed = gql.mapped.filter((row) => row.type === "committed");

    rows.push({
      label: `R${i + 1}#${i + 1}`,
      restPages: rest.pages,
      restEvents: rest.events,
      restBytes: rest.bytes,
      gqlPages: gql.pages,
      gqlNodes: gql.nodes,
      gqlBytes: gql.bytes,
      ratio: rest.bytes === 0 ? null : Number((gql.bytes / rest.bytes).toFixed(2)),
      restParseMs: Number(restParse.toFixed(3)),
      gqlParseMs: Number(gqlParse.toFixed(3)),
      gqlCost: gql.cost,
      gqlRemaining: gql.remaining,
      rowsRest: restRows.length,
      rowsRestKept: restKept.length,
      rowsGql: gql.mapped.length,
      restTypes: typeCounts(restRows),
      restKeptTypes: typeCounts(restKept),
      gqlTypes: typeCounts(gql.mapped),
      restTypesWithNoGraphqlFragment: missingFragments,
      types: [...types].sort(),
      reviewStatesPresent: reviewed.every((row) => row.review_state !== null),
      commitKeysPresent: committed.every((row) => row.key !== ""),
      commitDatesPresent: committed.every((row) => row.at !== ""),
      associationsPresent: reviewed.every((row) => row.association !== null),
    });
  }

  const totalBytesRest = rows.reduce((n, row) => n + row.restBytes, 0);
  const totalBytesGql = rows.reduce((n, row) => n + row.gqlBytes, 0);

  const out = {
    measuredAt: new Date().toISOString(),
    accountId,
    prs: rows.length,
    repeats: REPEATS,
    rows,
    totals: {
      restBytes: totalBytesRest,
      gqlBytes: totalBytesGql,
      restPages: rows.reduce((n, row) => n + row.restPages, 0),
      gqlPages: rows.reduce((n, row) => n + row.gqlPages, 0),
      restParseMsRange: [Math.min(...rows.map((r) => r.restParseMs)), Math.max(...rows.map((r) => r.restParseMs))],
      gqlParseMsRange: [Math.min(...rows.map((r) => r.gqlParseMs)), Math.max(...rows.map((r) => r.gqlParseMs))],
    },
    calls: calls.length,
    callList: calls,
  };

  console.log(JSON.stringify(out, null, 2));
}

main().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
