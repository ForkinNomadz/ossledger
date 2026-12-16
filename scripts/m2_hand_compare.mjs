#!/usr/bin/env node
/**
 * Hand comparison: what the ledger stored versus what GitHub shows, for three PRs.
 *
 * Reads the local D1 a live sync left behind (`--keep-db`), then for each named PR asks
 * GitHub once (GraphQL, paginated) and recomputes the figures independently from the raw
 * timeline: state, merged, review rounds (changes-requested passes with a commit between
 * them), reached review, first-time pass. Every field is reported agree or disagree.
 *
 * PRs are named by repository and number on the command line and reported as #1..#N, so
 * no title, body or third-party login reaches the evidence.
 *
 *   OSSLEDGER_TEST_GITHUB_TOKEN=... node scripts/m2_hand_compare.mjs \
 *     --db /tmp/ossledger-live --login Sahil-SS9 --pr owner/repo#123 [--pr ...]
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url).toString());
const TOKEN = (process.env.OSSLEDGER_TEST_GITHUB_TOKEN ?? "").trim();
const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
};
const all = (name) => {
  const out = [];
  process.argv.forEach((value, index) => {
    if (value === name && process.argv[index + 1] !== undefined) out.push(process.argv[index + 1]);
  });
  return out;
};

const DB = arg("--db", "");
const LOGIN = arg("--login", "Sahil-SS9");
const PRS = all("--pr");

if (TOKEN === "" || DB === "" || PRS.length === 0) {
  console.error("usage: --db <persist-dir> --login <login> --pr owner/repo#number [--pr ...]");
  process.exit(2);
}

let calls = 0;

function d1(sql) {
  const result = spawnSync(
    "npx",
    ["wrangler", "d1", "execute", "ossledger", "--local", "--persist-to", DB, "--json", "--command", sql],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (result.status !== 0) throw new Error(`d1 query failed: ${result.stderr || result.stdout}`);
  const text = result.stdout.trim();
  return JSON.parse(text.slice(text.indexOf("[")))[0]?.results ?? [];
}

const QUERY = `query HandCheck($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      merged
      mergeable
      reviewDecision
      timelineItems(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on PullRequestReview { id submittedAt state author { login __typename } }
          ... on PullRequestCommit { commit { oid committedDate } }
          ... on MergedEvent { id createdAt actor { login __typename } }
        }
      }
    }
  }
}`;

async function fetchPr(owner, name, number) {
  const nodes = [];
  let cursor = null;
  let facts = null;
  for (let page = 0; page < 10; page += 1) {
    calls += 1;
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        "user-agent": "ossledger-hand-check",
      },
      body: JSON.stringify({ query: QUERY, variables: { owner, name, number, cursor } }),
    });
    const body = await response.json();
    if (body.errors !== undefined) throw new Error(`graphql: ${JSON.stringify(body.errors).slice(0, 200)}`);
    const pr = body.data?.repository?.pullRequest;
    if (pr === null || pr === undefined) return null;
    facts = pr;
    nodes.push(...(pr.timelineItems.nodes ?? []));
    if (pr.timelineItems.pageInfo.hasNextPage !== true) break;
    cursor = pr.timelineItems.pageInfo.endCursor;
  }
  return { facts, nodes };
}

/** The rules restated from the spec, applied to raw GraphQL nodes. */
function recompute(nodes, login, facts) {
  const isAuthor = (loginOf) => loginOf !== "" && loginOf.toLowerCase() === login.toLowerCase();
  let reached = 0;
  let rounds = 0;
  let openRound = false;

  for (const node of nodes) {
    if (node.__typename === "PullRequestReview") {
      const author = node.author?.login ?? "";
      const bot = node.author?.__typename === "Bot" || author.endsWith("[bot]");
      if (!bot && !isAuthor(author)) reached = 1;
      if (node.state === "CHANGES_REQUESTED" && !bot && !isAuthor(author) && !openRound) {
        rounds += 1;
        openRound = true;
      }
    }
    if (node.__typename === "PullRequestCommit") openRound = false;
    if (node.__typename === "MergedEvent" && !isAuthor(node.actor?.login ?? "")) reached = 1;
  }

  const merged = facts?.merged === true;
  return {
    state: String(facts?.state ?? "").toLowerCase() === "merged" ? "merged" : String(facts?.state ?? "").toLowerCase(),
    merged,
    rounds,
    reached_review: reached,
    first_time_pass: merged && reached === 1 && rounds === 0 ? 1 : 0,
  };
}

async function main() {
  const report = [];
  for (const [index, ref] of PRS.entries()) {
    const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(ref);
    if (match === null) throw new Error(`bad --pr ${ref}`);
    const [, owner, name, numberText] = match;
    const number = Number(numberText);

    const rows = d1(
      "SELECT p.state AS state, p.merged_at AS merged_at, p.reached_review AS reached_review, " +
        "p.self_merged_own_repo AS self_merged, p.move_state AS move_state, p.move_reason AS move_reason, " +
        "(SELECT COUNT(*) FROM review_rounds rr WHERE rr.pr_id = p.id) AS rounds " +
        `FROM pull_requests p JOIN repos r ON r.id = p.repo_id WHERE r.owner = '${owner}' AND r.name = '${name}' AND p.number = ${number}`,
    );
    const ledger = rows[0];
    if (ledger === undefined) {
      report.push({ index: index + 1, ref, error: "not in the ledger" });
      continue;
    }

    const fetched = await fetchPr(owner, name, number);
    if (fetched === null) {
      report.push({ index: index + 1, ref, error: "github returned no PR" });
      continue;
    }
    const truth = recompute(fetched.nodes, LOGIN, fetched.facts);
    const ledgerMerged = ledger.merged_at !== null ? 1 : 0;

    const fields = {
      state: [String(ledger.state), truth.state],
      merged: [ledgerMerged, truth.merged ? 1 : 0],
      review_rounds: [Number(ledger.rounds), truth.rounds],
      reached_review: [Number(ledger.reached_review), truth.reached_review],
      first_time_pass: [Number(ledger.reached_review) === 1 && ledgerMerged === 1 && Number(ledger.rounds) === 0 ? 1 : 0, truth.first_time_pass],
    };

    report.push({
      index: index + 1,
      ledger,
      truth,
      github_facts: { state: fetched.facts.state, merged: fetched.facts.merged, mergeable: fetched.facts.mergeable, reviewDecision: fetched.facts.reviewDecision },
      fields,
      agree: Object.entries(fields).every(([, [a, b]]) => String(a) === String(b)),
      disagreeing: Object.entries(fields).filter(([, [a, b]]) => String(a) !== String(b)).map(([field]) => field),
    });
  }

  console.log(JSON.stringify({ calls, report }, null, 2));
}

main().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
