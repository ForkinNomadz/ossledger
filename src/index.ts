import { jsonError } from "./http.ts";
import { anonymousContext, matchRoute, ROUTES } from "./routes.ts";
import { timelineSpike } from "./dev.ts";
import { resolveCaller } from "./auth.ts";
import { runSyncTick } from "./tick.ts";
import { runNightly } from "./nightly.ts";
import type { Env } from "./env.ts";
import type { Caller } from "./session.ts";

export { ROUTES };

const NO_CALLER: Caller = {
  member: { id: "", githubId: "", login: "" },
  via: "session",
  permission: null,
  sessionIdHash: null,
  tokenId: null,
};

/**
 * The Worker's entry point.
 *
 * Order: the dev-only spike routes, the CORS preflight, the route table, then one identity
 * resolution for every route that needs someone (src/auth.ts). A response to a request that
 * carried a bearer token gets `Access-Control-Allow-Origin: *` and no credentials, so a
 * browser-based client can use a token; a cookie request gets neither, so no other origin
 * can ride a session.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const now = new Date().toISOString();

    // Dev-only spike routes: 404 unless explicitly switched on for `wrangler dev`.
    if (url.pathname.startsWith("/__cpu/")) {
      if (env.ENABLE_SPIKE_ROUTES !== "1") return jsonError(404, "not_found");
      const spike = await timelineSpike(request, env);
      if (spike) return spike;
      return jsonError(404, "not_found");
    }

    // CORS preflight for the API. `Authorization` is a non-simple header, so a browser sends
    // this before any token request. No `Access-Control-Allow-Credentials`: a cookie is never
    // readable from another origin.
    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/v1")) {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
          "access-control-allow-headers": "authorization, content-type, accept",
          "access-control-max-age": "600",
        },
      });
    }

    const match = matchRoute(request.method, url.pathname);
    const withCors = (response: Response): Response => {
      if (request.headers.get("authorization") === null) return response;
      const headers = new Headers(response.headers);
      headers.set("access-control-allow-origin", "*");
      return new Response(response.body, { status: response.status, headers });
    };

    if (match.kind === "not_found") return withCors(jsonError(404, "not_found"));
    if (match.kind === "method_not_allowed") {
      return withCors(jsonError(405, "method_not_allowed", { allow: match.allow }));
    }

    if (match.route.auth === "none") {
      const anonymous = anonymousContext(request, env, url, now);
      return withCors(await match.route.handler({ ...anonymous, caller: NO_CALLER, params: match.params }));
    }

    // One identity seam: every route that is not public resolves the caller here, so a
    // handler cannot accidentally run unscoped.
    const resolution = await resolveCaller(request, env, now, match.route.auth);
    if (!resolution.ok) return withCors(resolution.response);

    return withCors(
      await match.route.handler({
        request,
        env,
        url,
        member: resolution.caller.member,
        caller: resolution.caller,
        params: match.params,
        now,
      }),
    );
  },
  /**
   * The Cron Trigger (wrangler.toml, every ten minutes). One member, one chunk, whoever has
   * waited longest - the fairness rule is in src/tick.ts. It never throws: a cron that throws
   * every ten minutes is a cron nobody reads.
   */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const now = new Date().toISOString();
    // The cron expression decides which job runs: the ten-minute tick syncs one member's one
    // chunk, the 02:00 run does the nightly work. Neither throws into the trigger.
    if (event.cron === "0 2 * * *") {
      ctx.waitUntil(runNightly(env, now).catch(() => undefined));
      return;
    }
    ctx.waitUntil(runSyncTick(env, now).catch(() => undefined));
  },
} satisfies ExportedHandler<Env>;
