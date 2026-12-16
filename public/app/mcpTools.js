// @ts-check
/**
 * GENERATED FILE - do not edit by hand.
 * Source: src/mcp.ts MCP_TOOLS. Regenerate with: npm run gen:mcp-tools
 *
 * One line per agent tool: its name, whether it needs a read or read-write token, and the
 * one-sentence description MCP_TOOLS gives it. How it works and the Settings token card read
 * this list, so the member docs cannot name a tool the endpoint does not have.
 */
/** @type {{ name: string, permission: "read" | "write", description: string }[]} */
export const MCP_TOOL_LINES = [
  { name: "list_open_tasks", permission: "read", description: "The open issues across a pod's repositories, with who has claimed each one; reads the platform's own data and acts as the token's owner." },
  { name: "list_claims", permission: "read", description: "Only the open issues of a pod that somebody has already claimed, and by whom; acts as the token's owner." },
  { name: "my_prs", permission: "read", description: "The caller's own pull requests, optionally filtered by state (open, closed, merged); acts as the token's owner." },
  { name: "my_alerts", permission: "read", description: "The caller's own alerts, newest first, and never another member's; acts as the token's owner." },
  { name: "claim_task", permission: "write", description: "Claim one open issue for the caller, one live claim per issue; acts as the token's owner." },
  { name: "rotation_next", permission: "write", description: "Offer the next turn in a pod's repo rotation and name the repo and member the rules choose; acts as the token's owner." },
  { name: "rotation_accept", permission: "write", description: "Take the turn the caller is holding, which becomes a claim on the repo's oldest open issue; acts as the token's owner." },
  { name: "rotation_skip", permission: "write", description: "Skip the caller's turn, leaving that repository's rotation until they opt back in; acts as the token's owner." },
  { name: "rotation_not_now", permission: "write", description: "Pass the caller's turn without leaving the rotation, capped per window; acts as the token's owner." },
  { name: "release_task", permission: "write", description: "Release one of the caller's own claims, or any claim in a pod they own; acts as the token's owner." },
  { name: "my_pods", permission: "read", description: "The pods the caller belongs to, with the id, name, role and sharing choice each other tool needs; acts as the token's owner." },
  { name: "pod_activity", permission: "read", description: "The pod's timeline, newest first, 25 events a page over the last 90 days (pass next_before to get the next page), optionally filtered by kind group (work, pod, claims, turns), member login or repository; acts as the token's owner." },
  { name: "pod_metrics", permission: "read", description: "The pod's combined and per-member figures, optionally over a period, as the Metrics route answers them; acts as the token's owner." },
  { name: "pod_leaderboard", permission: "read", description: "A pod's leaderboard for this week (and the season), optionally for a past week key; acts as the token's owner." },
  { name: "my_credits", permission: "read", description: "The caller's credit balance, where it came from, the last eight weeks, the pod's standings and the rules; acts as the token's owner." },
  { name: "my_credit_statement", permission: "read", description: "The caller's own credit statement, filtered by whether an entry counted and its source, one page at a time; acts as the token's owner." },
  { name: "rotation_status", permission: "read", description: "A pod's rotation board: the caller's standing, their turn, turns in progress and the six-offer forecast; acts as the token's owner." },
  { name: "pod_reviews", permission: "read", description: "The pod's review requests: those asked of the caller, the caller's own, the rest of the pod's and the finished ones; acts as the token's owner." },
  { name: "rotation_extend", permission: "write", description: "Extend the accepted turn the caller holds by seven days, at most twice and only with a linked pull request; acts as the token's owner." },
  { name: "rotation_set_turn_length", permission: "write", description: "Set how long turns on one repository last (1, 2 or 4 weeks) under the route's own who-may rule; acts as the token's owner." },
  { name: "pod_review_ask", permission: "write", description: "Ask the caller's pod to review one of the caller's own open pull requests, with an optional note; acts as the token's owner." },
  { name: "pod_review_take", permission: "write", description: "Take an open pod review request that somebody else asked for; acts as the token's owner." },
  { name: "pod_review_finish", permission: "write", description: "Finish a review request the caller holds, with a short outcome and an optional link; acts as the token's owner." },
  { name: "pod_review_release", permission: "write", description: "Let go of a review request the caller holds, returning it to the pool inside its seven days; acts as the token's owner." },
  { name: "pod_review_withdraw", permission: "write", description: "Withdraw one of the caller's own review requests while it is untaken and inside its seven days; acts as the token's owner." },
];
