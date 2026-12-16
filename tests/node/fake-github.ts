/**
 * A fake GitHub for the M2 tests: a `fetch`-compatible function served from memory.
 *
 * Two things it does that a hand-rolled stub would not:
 *   - it answers with the same headers the client reads (Link for pagination,
 *     X-OAuth-Scopes for the scope refusal) and the same status codes the client
 *     branches on (401, 429, 500);
 *   - it can report a DIFFERENT final URL from the one requested, which is how a
 *     repo rename or transfer arrives (GitHub redirects), so the rename path is
 *     exercised rather than described.
 *
 * Every outbound call is recorded, so the budget test counts what was really spent.
 */

export interface FakeFailure {
  status: number;
  pathIncludes?: string;
  /** Matches against the decoded query string, to tell a `type:issue` search from a `type:pr` one. */
  queryIncludes?: string;
  times: number;
  message?: string;
}

export interface FakeRepo {
  id: number;
  full_name: string;
  language: string | null;
}

export type TimelinePage = Record<string, unknown>[];

export class FakeGitHub {
  /** Every URL the client asked for, in order. */
  calls: string[] = [];
  /** Search pages: searchPages[0] is page 1. */
  searchPages: Record<string, unknown>[][] = [];
  /**
   * Search pages for `type:issue` queries (the member's authored issues). Empty unless a test
   * sets them, so a search for issues answers "none" and every earlier test is unchanged.
   */
  issueSearchPages: Record<string, unknown>[][] = [];
  issueTotalCount = 0;
  totalCount = 0;
  /** full name -> repo object */
  repos = new Map<string, FakeRepo>();
  /** `${owner}/${name}#${number}` -> array of timeline pages */
  timelines = new Map<string, TimelinePage[]>();
  /**
   * Value of the X-OAuth-Scopes header on /rate_limit: "" is a clean OAuth token, and
   * null is a token that sends no header at all (a fine-grained personal access token).
   */
  scopes: string | null = "";
  /** Old path -> canonical path, to simulate GitHub redirecting a renamed repo. */
  redirects = new Map<string, string>();
  /** Old path -> absolute URL to redirect to, for the cross-origin and opaque cases. */
  redirectTo = new Map<string, string | null>();
  /**
   * The OAuth exchange, for the M3 sign-in tests. `scopes` is what the X-OAuth-Scopes header
   * on the token response carries: "" for a clean no-scope token, "repo" for a token with a
   * permission on it, null for a response with no such header.
   */
  oauthToken = "gho_test_token_value";
  oauthScopes: string | null = "";
  /** The profile GET /user answers with. */
  oauthUser = { id: 1001, login: "fixture-dev" };
  /** One-shot failures: [{status, pathIncludes, times}] */
  failures: FakeFailure[] = [];
  /** How many times each URL has been requested. */
  counts = new Map<string, number>();
  /**
   * PR-level facts the GraphQL query asks for, keyed `${owner}/${name}#${number}`.
   * Defaults are a clean, open, unreviewed PR.
   */
  pullRequests = new Map<
    string,
    {
      isDraft?: boolean;
      state?: string;
      merged?: boolean;
      mergeable?: string;
      reviewDecision?: string | null;
      baseRefName?: string;
      /** The merge commit's sha (AUD-14), or null for an unmerged pull request. */
      mergeCommit?: string | null;
    }
  >();

  /** What the client asked the platform to do with redirects. */
  lastRedirectMode: string | null = null;
  /** The Authorization header the client sent on the last request, if any. */
  lastAuthorization: string | null = null;

  pathOf(url: string): string {
    const parsed = new URL(url);
    return parsed.pathname + parsed.search;
  }

  callCount() {
    return this.calls.length;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof URL ? input.toString() : typeof input === "string" ? input : input.url;
    const parsed = new URL(url);
    this.calls.push(url);
    this.counts.set(url, (this.counts.get(url) ?? 0) + 1);
    this.lastRedirectMode = init?.redirect ?? null;
    this.lastAuthorization = new Headers(init?.headers ?? {}).get("authorization");

    // Like GitHub: a request with no User-Agent is refused with 403 before anything else.
    // Workers' fetch sends none by default, so a client that forgets it fails on the real API
    // (the first live sign-in did exactly this) and must fail here too.
    const userAgent = new Headers(init?.headers ?? {}).get("user-agent") ?? "";
    if (userAgent.trim() === "") {
      return this.respond(
        { message: "Request forbidden by administrative rules. Please make sure your request has a User-Agent header" },
        403,
        url,
      );
    }

    // Strict by endpoint: each route answers only its real method, so a call made with the
    // wrong verb fails here the way it fails on GitHub (404 for an unrouted method).
    const method = (init?.method ?? "GET").toUpperCase();
    const wanted = realMethodFor(parsed.pathname);
    if (wanted !== null && method !== wanted) {
      return this.respond({ message: "Not Found" }, 404, url);
    }

    // A scripted redirect: an absolute URL, or null for "opaque" (302 with no Location,
    // which is what Workers hands back for redirect: "manual").
    if (this.redirectTo.has(parsed.pathname)) {
      const target = this.redirectTo.get(parsed.pathname) ?? null;
      const headers: Record<string, string> = {};
      if (target !== null) headers["location"] = target;
      const response = new Response("", { status: 302, headers });
      Object.defineProperty(response, "url", { value: url, configurable: true });
      return response;
    }

    const failure = this.failures.find(
      (candidate) =>
        (candidate.pathIncludes === undefined || parsed.pathname.includes(candidate.pathIncludes)) &&
        (candidate.queryIncludes === undefined || decodeURIComponent(parsed.search).includes(candidate.queryIncludes)) &&
        candidate.times > 0,
    );
    if (failure !== undefined) {
      failure.times -= 1;
      return this.respond({ message: failure.message ?? "simulated failure" }, failure.status, url);
    }

    // OAuth: the token exchange and the profile read.
    if (parsed.pathname === "/login/oauth/access_token") {
      const headers: Record<string, string> = {};
      if (this.oauthScopes !== null) headers["x-oauth-scopes"] = this.oauthScopes;
      return this.respond(
        { access_token: this.oauthToken, token_type: "bearer", scope: this.oauthScopes ?? "" },
        200,
        url,
        headers,
      );
    }
    if (parsed.pathname === "/user") {
      return this.respond({ id: this.oauthUser.id, login: this.oauthUser.login, type: "User" }, 200, url);
    }

    // GraphQL: the same recorded timelines, converted to nodes, so one fixture source
    // serves both transports.
    if (parsed.pathname === "/graphql") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        variables?: { owner?: string; name?: string; number?: number; cursor?: string | null };
      };
      const vars = body.variables ?? {};
      const owner = vars.owner ?? "";
      const name = vars.name ?? "";
      const number = vars.number ?? 0;
      const asked = `${owner}/${name}`;
      const canonical = this.redirects.get(asked) ?? asked;
      const key = `${canonical}#${number}`;
      const pages = this.timelines.get(key) ?? [[]];
      const pageIndex = vars.cursor === null || vars.cursor === undefined ? 0 : Number(vars.cursor);
      const events = pages[pageIndex] ?? [];
      const facts = this.pullRequests.get(key) ?? {};
      return this.respond(
        {
          data: {
            rateLimit: { cost: 1, remaining: 4_990, resetAt: "2026-12-11T12:00:00Z" },
            repository: {
              nameWithOwner: canonical,
              pullRequest: {
                isDraft: facts.isDraft ?? false,
                state: facts.state ?? "OPEN",
                merged: facts.merged ?? false,
                mergeable: facts.mergeable ?? "MERGEABLE",
                reviewDecision: facts.reviewDecision ?? null,
                baseRefName: facts.baseRefName ?? "main",
                mergeCommit: facts.mergeCommit === undefined || facts.mergeCommit === null ? null : { oid: facts.mergeCommit },
                timelineItems: {
                  pageInfo: {
                    hasNextPage: pageIndex + 1 < pages.length,
                    endCursor: String(pageIndex + 1),
                  },
                  nodes: events.map(toGraphqlNode),
                },
              },
            },
          },
        },
        200,
        url,
      );
    }

    if (parsed.pathname === "/rate_limit") {
      const headers: Record<string, string> = {};
      if (this.scopes !== null) headers["x-oauth-scopes"] = this.scopes;
      return this.respond({ resources: {} }, 200, url, headers);
    }

    if (parsed.pathname === "/search/issues") {
      const page = Number.parseInt(parsed.searchParams.get("page") ?? "1", 10);
      const forIssues = (parsed.searchParams.get("q") ?? "").includes("type:issue");
      const pages = forIssues ? this.issueSearchPages : this.searchPages;
      const items = pages[page - 1] ?? [];
      const headers: Record<string, string> = {};
      if (page < pages.length) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        headers.link = `<${next.toString()}>; rel="next"`;
      }
      return this.respond({ total_count: forIssues ? this.issueTotalCount : this.totalCount, items }, 200, url, headers);
    }

    const repoMatch = /^\/repos\/([^/]+)\/([^/]+)$/.exec(parsed.pathname);
    if (repoMatch !== null) {
      const key = `${repoMatch[1]}/${repoMatch[2]}`;
      const canonical = this.redirects.get(key) ?? key;
      const repo = this.repos.get(canonical);
      if (repo === undefined) return this.respond({ message: "Not Found" }, 404, url);
      const finalUrl = `http://fake.local/repos/${canonical}`;
      return this.respond(repo, 200, url, {}, finalUrl);
    }

    const byIdMatch = /^\/repositories\/(\d+)$/.exec(parsed.pathname);
    if (byIdMatch !== null) {
      const wanted = Number(byIdMatch[1]);
      const repo = [...this.repos.values()].find((candidate) => candidate.id === wanted);
      if (repo === undefined) return this.respond({ message: "Not Found" }, 404, url);
      return this.respond(repo, 200, url);
    }

    const timelineMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/timeline$/.exec(parsed.pathname);
    if (timelineMatch !== null) {
      const asked = `${timelineMatch[1]}/${timelineMatch[2]}`;
      const canonical = this.redirects.get(asked) ?? asked;
      const page = Number.parseInt(parsed.searchParams.get("page") ?? "1", 10);
      const pages = this.timelines.get(`${canonical}#${timelineMatch[3]}`) ?? [[]];
      const events = pages[page - 1] ?? [];
      const headers: Record<string, string> = {};
      if (page < pages.length) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        headers.link = `<${next.toString()}>; rel="next"`;
      }
      const finalUrl = `http://fake.local/repos/${canonical}/issues/${timelineMatch[3]}/timeline`;
      return this.respond(events, 200, url, headers, finalUrl);
    }

    return this.respond({ message: "Not Found" }, 404, url);
  };

  respond(
    body: unknown,
    status: number,
    requestedUrl: string,
    headers: Record<string, string> = {},
    finalUrl = requestedUrl,
  ): Response {
    const response = new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
    Object.defineProperty(response, "url", { value: finalUrl, configurable: true });
    return response;
  }
}

/**
 * The one method GitHub accepts on each endpoint this fake serves. A path not listed has no
 * method opinion (it answers 404 anyway).
 */
function realMethodFor(pathname: string): "GET" | "POST" | "PUT" | null {
  if (pathname === "/graphql" || pathname === "/login/oauth/access_token") return "POST";
  if (/\/contents\//.test(pathname)) return "PUT";
  if (/\/git\/refs$/.test(pathname) || /\/pulls$/.test(pathname)) return "POST";
  if (
    pathname === "/user" ||
    pathname === "/rate_limit" ||
    pathname === "/search/issues" ||
    /^\/repos\/[^/]+\/[^/]+(\/issues\/\d+\/timeline)?$/.test(pathname) ||
    /^\/repositories\/\d+$/.test(pathname)
  ) {
    return "GET";
  }
  return null;
}

/**
 * A recorded REST timeline event, expressed as the GraphQL node the detail phase reads.
 *
 * Node ids are deliberately NOT the REST numeric ids: the ledger is keyed on GraphQL node
 * ids now, and the parity test compares rows modulo the key for exactly that reason.
 */
function toGraphqlNode(event: Record<string, unknown>): Record<string, unknown> {
  const type = String(event["event"] ?? "");
  const id = event["id"] === undefined ? "" : String(event["id"]);
  const login = String((event["user"] as Record<string, unknown> | undefined)?.["login"] ??
    (event["actor"] as Record<string, unknown> | undefined)?.["login"] ?? "");
  const authorType =
    String((event["user"] as Record<string, unknown> | undefined)?.["type"] ??
      (event["actor"] as Record<string, unknown> | undefined)?.["type"] ?? "User");
  const author = login === "" ? null : { login, __typename: authorType };
  const association = event["author_association"] ?? null;

  switch (type) {
    case "reviewed":
      return {
        __typename: "PullRequestReview",
        id: `PRR_${id}`,
        submittedAt: event["submitted_at"] ?? null,
        state: String(event["state"] ?? "").toUpperCase(),
        author,
        authorAssociation: association,
      };
    case "committed":
      return {
        __typename: "PullRequestCommit",
        commit: { oid: event["sha"], committedDate: (event["author"] as Record<string, unknown>)["date"] },
      };
    case "commented":
      return {
        __typename: "IssueComment",
        id: `IC_${id}`,
        createdAt: event["created_at"] ?? null,
        author,
        authorAssociation: association,
      };
    case "closed":
    case "merged":
    case "reopened":
    case "head_ref_force_pushed":
    case "ready_for_review":
      return {
        __typename:
          type === "closed"
            ? "ClosedEvent"
            : type === "merged"
              ? "MergedEvent"
              : type === "reopened"
                ? "ReopenedEvent"
                : type === "head_ref_force_pushed"
                  ? "HeadRefForcePushedEvent"
                  : "ReadyForReviewEvent",
        id: `EV_${id}`,
        createdAt: event["created_at"] ?? null,
        actor: author,
      };
    default:
      return { __typename: "UnknownTimelineItem" };
  }
}
