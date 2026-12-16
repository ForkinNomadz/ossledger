import { json } from "./http.ts";
import type { RouteContext } from "./routes.ts";
import { tasksClaim, tasksGet, tasksRelease } from "./tasks.ts";
import { rotationAccept, rotationExtend, rotationGet, rotationNext, rotationNotNow, rotationSkip, rotationTurnLength } from "./rotation.ts";
import { spacesGet, spacesLeaderboard, spacesMetrics } from "./spaces.ts";
import { spacesActivityEvents } from "./pod-activity.ts";
import { CREDIT_FROMS, CREDIT_SHOWS, CREDIT_STATEMENT_MAX, CREDIT_STATEMENT_PAGE, creditsGet } from "./credits.ts";
import { NOTE_MAX, OUTCOME_MAX, reviewsAsk, reviewsDone, reviewsGet, reviewsRelease, reviewsTake, reviewsWithdraw } from "./reviews.ts";

/**
 * /mcp - the member's whole account for their agent (D18, D18a, tech-spec "MCP endpoint").
 *
 * **Transport: stateless JSON-RPC 2.0 over a single HTTP POST.** One request carries one message
 * and gets one answer, which is the shape that fits the free plan exactly (see
 * docs/evidence/M4b/preflight.txt): nothing stays open between calls, so there is no session to
 * keep alive, no Durable Object and no server-sent events. A notification (no id, or a
 * `notifications/...` method) is answered with HTTP 202 and no body; `initialize` negotiates the
 * protocol version and answers 2025-06-18 (or 2025-03-26 / 2024-11-05 when that is what the
 * client asked for); `ping` answers `{}`.
 *
 * **Authority: the same personal API token as the REST routes**, with the same two permissions.
 * That is the whole point of "each tool calls the same handlers as REST": a tool cannot be more
 * permissive than the route behind it, because it *is* the route behind it. A `read` token gets
 * the tools marked `read` and is refused those marked `write` (A20, -32003); a session cookie is
 * not accepted here at all, so no browser can drive the endpoint by accident.
 *
 * **The call log (D18a, D23):** every write tool call writes one `mcp_calls` row with its outcome
 * (`ok`, `refused` or `error`); read calls are not logged (budget). The member answers for the
 * result, so the member can see what their agent did in Settings.
 *
 * `MCP_TOOLS` below is the source of truth for each tool's permission, schema and route.
 */

/** A tool's answer after its route's handler ran: the HTTP status and the route's own JSON. */
interface ToolCallOutcome {
  status: number;
  body: unknown;
}

/** The largest request body the endpoint accepts. A tool call is a few hundred bytes at most. */
export const MCP_MAX_BODY_BYTES = 64 * 1024;

/** The protocol versions this server answers. The newest is the default. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const MCP_LATEST_VERSION = "2025-06-18";

type Json = Record<string, unknown>;

/** A JSON Schema object, kept as data so tools/list returns it exactly as written. */
type Schema = Json;

/** The REST call one tool makes, described by its route's own handler. */
interface ToolDef {
  name: string;
  description: string;
  permission: "read" | "write";
  inputSchema: Schema;
  outputSchema: Schema;
  invoke: (ctx: RouteContext, args: Record<string, unknown>) => Promise<ToolCallOutcome>;
}

/**
 * Call one of the REST handlers with a synthesized context, and hand back its own JSON.
 * @param {RouteContext} ctx
 * @param {(context: RouteContext) => Promise<Response>} handler
 * @param {{ method?: string, params?: Record<string, string>, query?: Record<string, string>, body?: unknown }} input
 * @returns {Promise<ToolCallOutcome>}
 */
async function callHandler(
  ctx: RouteContext,
  handler: (context: RouteContext) => Promise<Response>,
  input: { method?: string; params?: Record<string, string>; query?: Record<string, string>; body?: unknown },
): Promise<ToolCallOutcome> {
  const url = new URL(ctx.url.toString());
  for (const [key, value] of Object.entries(input.query ?? {})) url.searchParams.set(key, value);
  for (const key of [...url.searchParams.keys()]) {
    if (!(key in (input.query ?? {}))) url.searchParams.delete(key);
  }

  const method = input.method ?? (input.body === undefined ? "GET" : "POST");
  const request = new Request(url.toString(), {
    method,
    headers: ctx.request.headers,
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });

  const response = await handler({
    ...ctx,
    request,
    url,
    params: { ...ctx.params, ...(input.params ?? {}) },
  });
  const text = await response.text();
  /** @type {unknown} */
  let body = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}

/**
 * Scrub anything that looks like a credential from a message before it leaves the endpoint: a
 * protocol error must never echo the bearer token a caller sent (the planted defect checks it).
 */
function safeMessage(message: string): string {
  return message
    .replace(/ol_[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b(?:gh[pousr]_|sk-)[A-Za-z0-9]{16,}\b/g, "[redacted]");
}

/** A JSON-RPC error object. A protocol problem, never a member refusal (those are `isError`). */
function rpcError(code: number, message: string, id: unknown, status = 200): Response {
  return json(status, { jsonrpc: "2.0", id: id ?? null, error: { code, message: safeMessage(message) } }, { "cache-control": "no-store" });
}

/* --------------------------------------------------------------------------- */
/* JSON Schema helpers                                                           */
/* --------------------------------------------------------------------------- */

const S = (extra: Json = {}): Schema => ({ type: "string", ...extra });
const I = (extra: Json = {}): Schema => ({ type: "integer", ...extra });
const N = (extra: Json = {}): Schema => ({ type: "number", ...extra });
const B = (): Schema => ({ type: "boolean" });
const A = (items: Schema): Schema => ({ type: "array", items });
const O = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: "object",
  properties,
  ...(required.length === 0 ? {} : { required }),
});

const SPACE = S({ minLength: 1, description: "The pod's id." });
const REQUEST_ID = S({ minLength: 1, description: "The review request's id." });

/** A small JSON Schema validator for the subset the input schemas use. */
export function validateSchema(schema: Schema, value: unknown, path = ""): string[] {
  const where = path === "" ? "arguments" : path;
  const errors: string[] = [];
  const type = schema["type"];

  if (Object.prototype.hasOwnProperty.call(schema, "enum")) {
    const allowed = schema["enum"] as unknown[];
    if (!allowed.includes(value)) errors.push(`${where} must be one of ${allowed.map((entry) => JSON.stringify(entry)).join(", ")}`);
  }

  if (type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return [...errors, `${where} must be an object`];
    const record = value as Record<string, unknown>;
    const properties = (schema["properties"] ?? {}) as Record<string, Schema>;
    const required = (schema["required"] ?? []) as string[];
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) errors.push(`${where}.${key} is required`);
    }
    for (const [key, entry] of Object.entries(record)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        if (schema["additionalProperties"] === false) errors.push(`${where}.${key} is not allowed`);
        continue;
      }
      if (entry !== undefined) errors.push(...validateSchema(properties[key] as Schema, entry, path === "" ? key : `${path}.${key}`));
    }
    return errors;
  }

  if (value === undefined) return errors;
  if (type === "string") {
    if (typeof value !== "string") return [...errors, `${where} must be a string`];
    const min = schema["minLength"];
    if (typeof min === "number" && value.length < min) errors.push(`${where} must be at least ${min} character${min === 1 ? "" : "s"}`);
    const max = schema["maxLength"];
    if (typeof max === "number" && value.length > max) errors.push(`${where} must be at most ${max} characters`);
    const pattern = schema["pattern"];
    if (typeof pattern === "string" && !new RegExp(pattern).test(value)) errors.push(`${where} has the wrong shape`);
  } else if (type === "integer" || type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return [...errors, `${where} must be a number`];
    if (type === "integer" && !Number.isInteger(value)) errors.push(`${where} must be a whole number`);
    const minimum = schema["minimum"];
    if (typeof minimum === "number" && value < minimum) errors.push(`${where} must be at least ${minimum}`);
    const maximum = schema["maximum"];
    if (typeof maximum === "number" && value > maximum) errors.push(`${where} must be at most ${maximum}`);
  } else if (type === "boolean") {
    if (typeof value !== "boolean") errors.push(`${where} must be true or false`);
  }
  return errors;
}

/* --------------------------------------------------------------------------- */
/* Output schemas: what each route answers on success                            */
/* --------------------------------------------------------------------------- */

const OUT_TASKS = O(
  {
    id: S(),
    name: S(),
    tasks: A(O({ issue_number: I(), repo: S(), title: S(), url: S(), claim_id: { type: ["string", "null"] } }, ["issue_number", "repo", "title"])),
    tasks_display: S(),
    free_display: S(),
    claimed_display: S(),
  },
  ["id", "name", "tasks"],
);
const OUT_MY_PRS = O(
  {
    state: S({ enum: ["open", "closed", "merged"] }),
    prs: A(
      O(
        { number: I(), title: S(), state: S(), url: S(), repo: S(), opened_at: S(), merged_at: { type: ["string", "null"] } },
        ["number", "title", "state", "url", "repo"],
      ),
    ),
    count: I(),
  },
  ["state", "prs", "count"],
);
const OUT_MY_ALERTS = O(
  { alerts: A(O({ id: S(), type: S(), message: S(), created_at: S(), seen_at: { type: ["string", "null"] } }, ["id", "type", "message", "created_at"])) },
  ["alerts"],
);
const OUT_SPACES = O(
  {
    spaces: A(
      O(
        { id: S(), name: S(), role: S({ enum: ["owner", "member"] }), member_count: I(), sharing: B() },
        ["id", "name", "role", "sharing"],
      ),
    ),
  },
  ["spaces"],
);
const OUT_CLAIM = O({ claim_id: S(), repo: S(), issue: I(), state: S(), days: I() }, ["claim_id", "repo", "issue", "state", "days"]);
const OUT_RELEASE = O({ claim_id: S(), state: S() }, ["claim_id", "state"]);
const OUT_TURN_OFFER = O({ id: S(), repoId: S(), repo: S(), userId: S(), login: S(), deadline: S() }, ["id", "repoId", "repo", "userId", "login", "deadline"]);
const OUT_TURN_ACCEPT = O({ turn_id: S(), claim_id: S(), state: S(), issue: I() }, ["turn_id", "claim_id", "state"]);
const OUT_TURN_SKIP = O({ turn_id: S(), skipped: B(), opted_in: B() }, ["turn_id", "skipped", "opted_in"]);
const OUT_TURN_NOT_NOW = O({ turn_id: S(), not_now: B(), remaining: I() }, ["turn_id", "not_now", "remaining"]);
const OUT_EXTEND = O({ deadline: S(), extensions_used: I(), extension_days: I() }, ["deadline", "extensions_used", "extension_days"]);
const OUT_TURN_LENGTH = O({ repo_id: S(), turn_days: I({ enum: [7, 14, 28] }) }, ["repo_id", "turn_days"]);
const OUT_REVIEW_ONE = O({ request: O({ id: S(), state: S() }, ["id", "state"]) }, ["request"]);
const OUT_CREDITS = O(
  {
    id: S(),
    name: S(),
    you: S(),
    balance: N(),
    balance_display: S(),
    entries: A(O({ id: S(), kind: S(), earned: N() }, ["id", "earned"])),
    entries_display: S(),
    sources: O({ tasks: N(), reviews: N(), turns: N() }, ["tasks", "reviews", "turns"]),
    weekly: A(O({ key: S(), earned: N() }, ["key", "earned"])),
    pod: O({}),
    rules: O({}),
    rank: { type: ["object", "null"] },
    totals: A(O({ login: S(), balance: N() }, ["login", "balance"])),
    statement: O(
      { show: S(), from: S(), page: I(), per_page: I(), total: I(), pages: I(), has_more: B(), has_previous: B() },
      ["show", "from", "page", "per_page", "total", "pages", "has_more", "has_previous"],
    ),
  },
  ["id", "name", "you", "balance", "balance_display", "entries"],
);
const OUT_CREDIT_STATEMENT = O(
  { ...(OUT_CREDITS["properties"] as Record<string, Schema>) },
  ["id", "name", "you", "balance", "entries", "statement"],
);
// The Metrics and Leaderboard routes are rebuilt by FEAT-AML in parallel; the tool passes the
// route's JSON through unchanged, so its schema names only the fields both rounds keep.
const OUT_METRICS = O({ id: S(), name: S() }, ["id", "name"]);
const OUT_ACTIVITY = O({ events: A(O({ kind: S() }, ["kind"])), total: I(), page_size: I() }, ["events", "total", "page_size"]);
const OUT_LEADERBOARD = O({ id: S(), name: S() }, ["id", "name"]);
const OUT_ROTATION = O(
  {
    id: S(),
    name: S(),
    you: S(),
    role: S({ enum: ["owner", "member"] }),
    opted_in: B(),
    paused: B(),
    members: A(O({ login: S(), opted_in: B() }, ["login", "opted_in"])),
    repos: A(O({ id: S(), full_name: S() }, ["id", "full_name"])),
    turns: A(O({ id: S(), state: S() }, ["id", "state"])),
    forecast: O({ offers: A(O({})) }, ["offers"]),
    recent: A(O({})),
  },
  ["id", "name", "you", "role", "opted_in", "paused", "members", "repos", "turns", "forecast"],
);
const OUT_REVIEWS = O(
  {
    id: S(),
    name: S(),
    you: S(),
    sharing: B(),
    asked_of_you: O({ total: I(), rows: A(O({ id: S() }, ["id"])) }, ["total", "rows"]),
    you_asked: O({ rows: A(O({ id: S() }, ["id"])) }, ["rows"]),
  },
  ["id", "name", "you", "sharing", "asked_of_you", "you_asked"],
);

/* --------------------------------------------------------------------------- */
/* The tool table: name, permission, schema and the one route it calls           */
/* --------------------------------------------------------------------------- */

/** Tool schemas for discovery and permissions for dispatch. */
export const MCP_TOOLS: readonly ToolDef[] = [
  {
    name: "list_open_tasks",
    description:
      "The open issues across a pod's repositories, with who has claimed each one; reads the platform's own data and acts as the token's owner.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: { space: SPACE },
      required: ["space"],
      additionalProperties: false,
    },
    outputSchema: OUT_TASKS,
    invoke: (ctx, args) => callHandler(ctx, tasksGet, { params: { id: String(args.space) } }),
  },
  {
    name: "list_claims",
    description: "Only the open issues of a pod that somebody has already claimed, and by whom; acts as the token's owner.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: { space: SPACE },
      required: ["space"],
      additionalProperties: false,
    },
    outputSchema: OUT_TASKS,
    invoke: async (ctx, args) => {
      const outcome = await callHandler(ctx, tasksGet, { params: { id: String(args.space) } });
      if (outcome.status === 200) {
        const body = outcome.body as { tasks?: { claim_id: string | null }[] };
        return { status: 200, body: { ...body, tasks: (body.tasks ?? []).filter((task) => task.claim_id !== null) } };
      }
      return outcome;
    },
  },
  {
    name: "my_prs",
    description: "The caller's own pull requests, optionally filtered by state (open, closed, merged); acts as the token's owner.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: { state: S({ enum: ["open", "closed", "merged"], description: "Which state to list; defaults to open." }) },
      additionalProperties: false,
    },
    outputSchema: OUT_MY_PRS,
    // Kept as a direct read on purpose: its JSON ({ state, prs, count }) is the existing tool's
    // contract, and GET /prlist answers a different shape. tests/node/featmcp2-parity.test.ts holds
    // its rows equal to /prlist and its own scope to the caller.
    invoke: async (ctx, args) => {
      const wanted = typeof args["state"] === "string" ? args["state"] : "open";
      const rows = (
        await ctx.env.DB.prepare(
          "SELECT p.number AS number, p.title AS title, p.state AS state, p.pr_url AS url, " +
            "(r.owner || '/' || r.name) AS repo, p.opened_at AS opened_at, p.merged_at AS merged_at " +
            "FROM pull_requests p JOIN repos r ON r.id = p.repo_id " +
            "WHERE p.user_id = ? AND p.state = ? ORDER BY p.opened_at DESC LIMIT 100",
        )
          .bind(ctx.member.id, ["open", "closed", "merged"].includes(wanted) ? wanted : "open")
          .all<{ number: number; title: string; state: string; url: string; repo: string; opened_at: string; merged_at: string | null }>()
      ).results;
      return { status: 200, body: { state: wanted, prs: rows, count: rows.length } };
    },
  },
  {
    name: "my_alerts",
    description: "The caller's own alerts, newest first, and never another member's; acts as the token's owner.",
    permission: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: OUT_MY_ALERTS,
    // Kept as a direct read on purpose: its JSON ({ alerts }) is the existing tool's contract, and
    // /alerts/history answers a paged shape. tests/node/featmcp2-parity.test.ts holds its rows
    // equal to /alerts/history and its scope to the caller.
    invoke: async (ctx) => {
      const alerts = (
        await ctx.env.DB.prepare(
          "SELECT id, type, message, created_at, seen_at FROM alerts WHERE user_id = ? ORDER BY created_at DESC LIMIT 50",
        )
          .bind(ctx.member.id)
          .all<{ id: string; type: string; message: string; created_at: string; seen_at: string | null }>()
      ).results;
      return { status: 200, body: { alerts } };
    },
  },
  {
    name: "claim_task",
    description: "Claim one open issue for the caller, one live claim per issue; acts as the token's owner.",
    permission: "write",
    inputSchema: {
      type: "object",
      properties: {
        space: SPACE,
        repo: S({ minLength: 1, description: "owner/name (or the pod's repo id)." }),
        issue: I({ minimum: 1, description: "The issue number." }),
      },
      required: ["space", "repo", "issue"],
      additionalProperties: false,
    },
    outputSchema: OUT_CLAIM,
    invoke: (ctx, args) =>
      callHandler(ctx, tasksClaim, { params: { id: String(args.space) }, body: { repo: args.repo, issue: args.issue } }),
  },
  {
    name: "rotation_next",
    description: "Offer the next turn in a pod's repo rotation and name the repo and member the rules choose; acts as the token's owner.",
    permission: "write",
    inputSchema: { type: "object", properties: { space: SPACE }, required: ["space"], additionalProperties: false },
    outputSchema: OUT_TURN_OFFER,
    invoke: (ctx, args) => callHandler(ctx, rotationNext, { params: { id: String(args.space) }, method: "POST" }),
  },
  {
    name: "rotation_accept",
    description: "Take the turn the caller is holding, which becomes a claim on the repo's oldest open issue; acts as the token's owner.",
    permission: "write",
    inputSchema: { type: "object", properties: { space: SPACE }, required: ["space"], additionalProperties: false },
    outputSchema: OUT_TURN_ACCEPT,
    invoke: (ctx, args) => callHandler(ctx, rotationAccept, { params: { id: String(args.space) }, method: "POST" }),
  },
  {
    name: "rotation_skip",
    description: "Skip the caller's turn, leaving that repository's rotation until they opt back in; acts as the token's owner.",
    permission: "write",
    inputSchema: { type: "object", properties: { space: SPACE }, required: ["space"], additionalProperties: false },
    outputSchema: OUT_TURN_SKIP,
    invoke: (ctx, args) => callHandler(ctx, rotationSkip, { params: { id: String(args.space) }, method: "POST" }),
  },
  {
    name: "rotation_not_now",
    description: "Pass the caller's turn without leaving the rotation, capped per window; acts as the token's owner.",
    permission: "write",
    inputSchema: { type: "object", properties: { space: SPACE }, required: ["space"], additionalProperties: false },
    outputSchema: OUT_TURN_NOT_NOW,
    invoke: (ctx, args) => callHandler(ctx, rotationNotNow, { params: { id: String(args.space) }, method: "POST" }),
  },
  {
    name: "release_task",
    description: "Release one of the caller's own claims, or any claim in a pod they own; acts as the token's owner.",
    permission: "write",
    inputSchema: {
      type: "object",
      properties: { space: SPACE, claim: S({ minLength: 1, description: "The claim's id." }) },
      required: ["space", "claim"],
      additionalProperties: false,
    },
    outputSchema: OUT_RELEASE,
    invoke: (ctx, args) => callHandler(ctx, tasksRelease, { params: { id: String(args.space) }, body: { claim: args.claim } }),
  },

  /* ---- FEAT-MCP2 (D18a): the rest of what a member can do ------------------ */
  {
    name: "my_pods",
    description: "The pods the caller belongs to, with the id, name, role and sharing choice each other tool needs; acts as the token's owner.",
    permission: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: OUT_SPACES,
    invoke: (ctx) => callHandler(ctx, spacesGet, {}),
  },
  {
    name: "pod_activity",
    description:
      "The pod's timeline, newest first, 25 events a page over the last 90 days (pass next_before to get the next page), optionally filtered by kind group (work, pod, claims, turns), member login or repository; acts as the token's owner.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: {
        space: SPACE,
        before: S({ minLength: 1, maxLength: 200, description: "The cursor from the previous page's next_before." }),
        kinds: S({ maxLength: 120, pattern: "^[a-z,]*$", description: "Comma-separated kind groups or kinds, e.g. \"work,claims\"." }),
        member: S({ minLength: 1, maxLength: 64, description: "A member's GitHub login." }),
        project: S({ minLength: 1, maxLength: 200, description: "A repository as owner/name." }),
      },
      required: ["space"],
      additionalProperties: false,
    },
    outputSchema: OUT_ACTIVITY,
    invoke: (ctx, args) => {
      const query: Record<string, string> = {};
      for (const key of ["before", "kinds", "member", "project"]) {
        if (typeof args[key] === "string") query[key] = String(args[key]);
      }
      return callHandler(ctx, spacesActivityEvents, { params: { id: String(args.space) }, query });
    },
  },
  {
    name: "pod_metrics",
    description: "The pod's combined and per-member figures, optionally over a period, as the Metrics route answers them; acts as the token's owner.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: {
        space: SPACE,
        period: S({ enum: ["30d", "90d", "all"], description: "The period the figures cover (defaults to the route's own)." }),
      },
      required: ["space"],
      additionalProperties: false,
    },
    outputSchema: OUT_METRICS,
    invoke: (ctx, args) =>
      callHandler(ctx, spacesMetrics, {
        params: { id: String(args.space) },
        ...(typeof args["period"] === "string" ? { query: { period: args["period"] } } : {}),
      }),
  },
  {
    name: "pod_leaderboard",
    description: "A pod's leaderboard for this week (and the season), optionally for a past week key; acts as the token's owner.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: {
        space: SPACE,
        week: S({ pattern: "^\\d{4}-W\\d{2}$", description: "An ISO week key such as 2026-W50; omit for this week." }),
      },
      required: ["space"],
      additionalProperties: false,
    },
    outputSchema: OUT_LEADERBOARD,
    invoke: (ctx, args) =>
      callHandler(ctx, spacesLeaderboard, {
        params: { id: String(args.space) },
        ...(typeof args["week"] === "string" ? { query: { week: args["week"] } } : {}),
      }),
  },
  {
    name: "my_credits",
    description: "The caller's credit balance, where it came from, the last eight weeks, the pod's standings and the rules; acts as the token's owner.",
    permission: "read",
    inputSchema: { type: "object", properties: { space: SPACE }, required: ["space"], additionalProperties: false },
    outputSchema: OUT_CREDITS,
    invoke: (ctx, args) => callHandler(ctx, creditsGet, { params: { id: String(args.space) } }),
  },
  {
    name: "my_credit_statement",
    description: "The caller's own credit statement, filtered by whether an entry counted and its source, one page at a time; acts as the token's owner.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: {
        space: SPACE,
        show: S({ enum: [...CREDIT_SHOWS], description: "all, counted, or zero (didn't count)." }),
        from: S({ enum: [...CREDIT_FROMS], description: "all, task, review, or turn." }),
        page: I({ minimum: 1, maximum: 10_000, description: "The page, starting at 1." }),
        per_page: I({ minimum: 1, maximum: CREDIT_STATEMENT_MAX, description: "Entries per page (default 25)." }),
      },
      required: ["space"],
      additionalProperties: false,
    },
    outputSchema: OUT_CREDIT_STATEMENT,
    invoke: (ctx, args) =>
      callHandler(ctx, creditsGet, {
        params: { id: String(args.space) },
        query: {
          show: typeof args["show"] === "string" ? args["show"] : "all",
          from: typeof args["from"] === "string" ? args["from"] : "all",
          page: String(typeof args["page"] === "number" ? args["page"] : 1),
          per_page: String(typeof args["per_page"] === "number" ? args["per_page"] : CREDIT_STATEMENT_PAGE),
        },
      }),
  },
  {
    name: "rotation_status",
    description: "A pod's rotation board: the caller's standing, their turn, turns in progress and the six-offer forecast; acts as the token's owner.",
    permission: "read",
    inputSchema: { type: "object", properties: { space: SPACE }, required: ["space"], additionalProperties: false },
    outputSchema: OUT_ROTATION,
    invoke: (ctx, args) => callHandler(ctx, rotationGet, { params: { id: String(args.space) } }),
  },
  {
    name: "pod_reviews",
    description: "The pod's review requests: those asked of the caller, the caller's own, the rest of the pod's and the finished ones; acts as the token's owner.",
    permission: "read",
    inputSchema: { type: "object", properties: { space: SPACE }, required: ["space"], additionalProperties: false },
    outputSchema: OUT_REVIEWS,
    invoke: (ctx, args) => callHandler(ctx, reviewsGet, { params: { id: String(args.space) } }),
  },
  {
    name: "rotation_extend",
    description: "Extend the accepted turn the caller holds by seven days, at most twice and only with a linked pull request; acts as the token's owner.",
    permission: "write",
    inputSchema: { type: "object", properties: { space: SPACE }, required: ["space"], additionalProperties: false },
    outputSchema: OUT_EXTEND,
    invoke: (ctx, args) => callHandler(ctx, rotationExtend, { params: { id: String(args.space) }, method: "POST" }),
  },
  {
    name: "rotation_set_turn_length",
    description: "Set how long turns on one repository last (1, 2 or 4 weeks) under the route's own who-may rule; acts as the token's owner.",
    permission: "write",
    inputSchema: {
      type: "object",
      properties: {
        space: SPACE,
        repo: S({ minLength: 1, description: "The repository's id in the pod." }),
        turn_days: I({ enum: [7, 14, 28], description: "The turn length in days: 7, 14 or 28." }),
      },
      required: ["space", "repo", "turn_days"],
      additionalProperties: false,
    },
    outputSchema: OUT_TURN_LENGTH,
    invoke: (ctx, args) =>
      callHandler(ctx, rotationTurnLength, {
        method: "PUT",
        params: { id: String(args.space), repoId: String(args.repo) },
        body: { turn_days: args.turn_days },
      }),
  },
  {
    name: "pod_review_ask",
    description: "Ask the caller's pod to review one of the caller's own open pull requests, with an optional note; acts as the token's owner.",
    permission: "write",
    inputSchema: {
      type: "object",
      properties: {
        space: SPACE,
        pr: S({ minLength: 1, description: "The pull request's id (from my_prs or the app)." }),
        note: S({ description: `An optional note (at most ${NOTE_MAX} characters).` }),
      },
      required: ["space", "pr"],
      additionalProperties: false,
    },
    outputSchema: OUT_REVIEW_ONE,
    invoke: (ctx, args) =>
      callHandler(ctx, reviewsAsk, {
        params: { id: String(args.space) },
        body: { pr: args.pr, ...(typeof args["note"] === "string" ? { note: args["note"] } : {}) },
      }),
  },
  {
    name: "pod_review_take",
    description: "Take an open pod review request that somebody else asked for; acts as the token's owner.",
    permission: "write",
    inputSchema: {
      type: "object",
      properties: { space: SPACE, request: REQUEST_ID },
      required: ["space", "request"],
      additionalProperties: false,
    },
    outputSchema: OUT_REVIEW_ONE,
    invoke: (ctx, args) => callHandler(ctx, reviewsTake, { params: { id: String(args.space) }, body: { request: args.request } }),
  },
  {
    name: "pod_review_finish",
    description: "Finish a review request the caller holds, with a short outcome and an optional link; acts as the token's owner.",
    permission: "write",
    inputSchema: {
      type: "object",
      properties: {
        space: SPACE,
        request: REQUEST_ID,
        outcome: S({ minLength: 1, description: `One line about the review (at most ${OUTCOME_MAX} characters).` }),
        url: S({ description: "An optional http(s) link to the review." }),
      },
      required: ["space", "request", "outcome"],
      additionalProperties: false,
    },
    outputSchema: OUT_REVIEW_ONE,
    invoke: (ctx, args) =>
      callHandler(ctx, reviewsDone, {
        params: { id: String(args.space) },
        body: { request: args.request, outcome: args.outcome, ...(typeof args["url"] === "string" ? { url: args["url"] } : {}) },
      }),
  },
  {
    name: "pod_review_release",
    description: "Let go of a review request the caller holds, returning it to the pool inside its seven days; acts as the token's owner.",
    permission: "write",
    inputSchema: {
      type: "object",
      properties: { space: SPACE, request: REQUEST_ID },
      required: ["space", "request"],
      additionalProperties: false,
    },
    outputSchema: OUT_REVIEW_ONE,
    invoke: (ctx, args) => callHandler(ctx, reviewsRelease, { params: { id: String(args.space) }, body: { request: args.request } }),
  },
  {
    name: "pod_review_withdraw",
    description: "Withdraw one of the caller's own review requests while it is untaken and inside its seven days; acts as the token's owner.",
    permission: "write",
    inputSchema: {
      type: "object",
      properties: { space: SPACE, request: REQUEST_ID },
      required: ["space", "request"],
      additionalProperties: false,
    },
    outputSchema: OUT_REVIEW_ONE,
    invoke: (ctx, args) => callHandler(ctx, reviewsWithdraw, { params: { id: String(args.space) }, body: { request: args.request } }),
  },
];

/* --------------------------------------------------------------------------- */
/* The call log                                                                 */
/* --------------------------------------------------------------------------- */

/** ok for a 2xx-3xx route answer; refused for the member's refusal; error for a server fault. */
function outcomeClass(status: number): "ok" | "refused" | "error" {
  if (status < 400) return "ok";
  if (status < 500) return "refused";
  return "error";
}

/**
 * Record one write tool call. It runs after the route handler answered, so the outcome is the
 * route's own (a refused call logs `refused`, a 5xx logs `error`); a read tool is never logged.
 * @param {RouteContext} ctx
 * @param {string} tool
 * @param {string | null} spaceId
 * @param {"ok" | "refused" | "error"} outcome
 */
async function logCall(ctx: RouteContext, tool: string, spaceId: string | null, outcome: "ok" | "refused" | "error"): Promise<void> {
  if (ctx.caller.tokenId === null) return;
  try {
    await ctx.env.DB.prepare(
      "INSERT INTO mcp_calls (id, token_id, user_id, tool, space_id, outcome, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), ctx.caller.tokenId, ctx.member.id, tool, spaceId, outcome, ctx.now)
      .run();
  } catch {
    // The action has already happened; a log that cannot be written must not turn the answer
    // into an error the member would retry (and repeat the action).
  }
}

/* --------------------------------------------------------------------------- */
/* The route: one JSON-RPC message per POST                                     */
/* --------------------------------------------------------------------------- */

/**
 * Read the request body as text, refusing anything over the cap. A declared length over the cap
 * is refused without reading; otherwise the body is read a chunk at a time and the read stops as
 * soon as it passes the cap, so a body sent without a length (chunked) is never held in full.
 */
async function readCapped(request: Request): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MCP_MAX_BODY_BYTES) return null;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MCP_MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * POST /mcp - the route. Identity is resolved by src/auth.ts like any other route, so a token
 * is the only way in and its permission is enforced below.
 * @param {RouteContext} ctx
 * @returns {Promise<Response>}
 */
export async function mcpPost(ctx: RouteContext): Promise<Response> {
  const text = await readCapped(ctx.request);
  if (text === null) return rpcError(-32600, "invalid_request: request too large", null, 413);

  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return rpcError(-32700, "parse_error: the body is not JSON", null, 400);
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return rpcError(-32600, "invalid_request: one JSON-RPC object is expected", null, 400);
  }

  const msg = message as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
  const id = hasId && (typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null) ? msg.id : null;
  if (msg.jsonrpc !== "2.0") return rpcError(-32600, "invalid_request: jsonrpc must be \"2.0\"", id, 400);
  if (typeof msg.method !== "string" || msg.method === "") return rpcError(-32600, "invalid_request: method is required", id, 400);

  const method = msg.method;
  const params = (msg.params ?? {}) as Record<string, unknown>;

  // A notification carries no id (and a notifications/... method is one by definition): the
  // server answers 202 with no body, as the transport specification requires.
  if (!hasId || method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
  }

  if (method === "initialize") {
    const asked = typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "";
    const chosen = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_LATEST_VERSION;
    return json(
      200,
      {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: chosen,
          serverInfo: { name: "ossledger", version: "1.0.0" },
          capabilities: { tools: {} },
        },
      },
      { "cache-control": "no-store" },
    );
  }

  if (method === "ping") {
    return json(200, { jsonrpc: "2.0", id, result: {} }, { "cache-control": "no-store" });
  }

  if (method === "tools/list") {
    return json(
      200,
      {
        jsonrpc: "2.0",
        id,
        result: {
          tools: MCP_TOOLS.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
          })),
        },
      },
      { "cache-control": "no-store" },
    );
  }

  if (method !== "tools/call") return rpcError(-32601, `unknown method: ${method}`, id);

  if (msg.params === undefined || msg.params === null || typeof msg.params !== "object" || Array.isArray(msg.params)) {
    return rpcError(-32602, "invalid params: tools/call needs an object", id);
  }
  const name = typeof params["name"] === "string" ? params["name"] : "";
  const tool = MCP_TOOLS.find((entry) => entry.name === name);
  if (tool === undefined) return rpcError(-32602, `unknown tool: ${name}`, id);

  const rawArgs = params["arguments"] === undefined ? {} : params["arguments"];
  if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    if (tool.permission === "write") await logCall(ctx, tool.name, null, "refused");
    return rpcError(-32602, "invalid params: arguments must be an object", id);
  }
  const args = rawArgs as Record<string, unknown>;
  const spaceId = typeof args["space"] === "string" ? args["space"] : null;

  const violations = validateSchema(tool.inputSchema, args);
  if (violations.length > 0) {
    if (tool.permission === "write") await logCall(ctx, tool.name, spaceId, "refused");
    return rpcError(-32602, `invalid params: ${violations[0]}`, id);
  }

  // The permission gate is the route's own rule, applied once here so every tool shares it.
  if (tool.permission === "write" && ctx.caller.permission !== "write") {
    await logCall(ctx, tool.name, spaceId, "refused");
    return rpcError(-32003, "insufficient_permission: this tool needs a read-write token", id);
  }

  let outcome: ToolCallOutcome;
  try {
    outcome = await tool.invoke(ctx, args);
  } catch {
    if (tool.permission === "write") await logCall(ctx, tool.name, spaceId, "error");
    return rpcError(-32603, "internal_error", id);
  }

  const isError = outcome.status >= 400;
  if (tool.permission === "write") await logCall(ctx, tool.name, spaceId, outcomeClass(outcome.status));

  // A refusal keeps its shape: the agent sees the same error a REST caller would, inside the
  // JSON-RPC result so the transport stays valid. A success carries the route's JSON both as
  // structured content (validating against the tool's outputSchema) and as text.
  const textBody = JSON.stringify(outcome.body);
  if (isError) {
    return json(
      200,
      { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: textBody }], isError: true } },
      { "cache-control": "no-store" },
    );
  }
  return json(
    200,
    {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: textBody }],
        structuredContent: outcome.body,
        isError: false,
      },
    },
    { "cache-control": "no-store" },
  );
}
