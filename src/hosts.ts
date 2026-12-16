import type { Env } from "./env.ts";

/**
 * Where an outbound request is allowed to go.
 *
 * Several hosts are configurable so a test run can point the Worker at a stand-in server. Each
 * of those variables carries something that must not reach a stranger: a member's GitHub token,
 * the upstream write credential, the Discord webhook traffic. So they are honoured **in
 * development only**, and every call site asks these helpers rather than reading the variable
 * itself.
 *
 * That is the whole rule, and `tests/node/hosts.test.ts` enforces the second half of it: no
 * file in `src/` may read `GITHUB_API_BASE`, `GITHUB_OAUTH_BASE` or `DISCORD_WEBHOOK_BASE`
 * outside this module. A direct read is how the same mistake comes back the next time somebody
 * needs a host.
 */

/** Development is the only environment where a host variable is obeyed. */
function overridable(env: Env): boolean {
  return env.ENVIRONMENT === "development";
}

/**
 * The GitHub REST base.
 *
 * `GITHUB_API_BASE` is read here and nowhere else. A deployed instance talks to api.github.com
 * whatever the variable says, because every request that goes out carries a member's token.
 * @param {Env} env
 * @returns {string}
 */
export function githubApiBase(env: Env): string {
  if (overridable(env)) {
    const configured = (env.GITHUB_API_BASE ?? "").trim();
    if (configured !== "") return configured.replace(/\/+$/, "");
  }
  return "https://api.github.com";
}

/**
 * GitHub's web host, for the OAuth endpoints. The same rule, for the same reason: the client
 * secret rides one call and the member's token rides the other.
 * @param {Env} env
 * @returns {string}
 */
export function githubWebBase(env: Env): string {
  if (overridable(env)) {
    const configured = (env.GITHUB_OAUTH_BASE ?? "").trim();
    if (configured !== "") return configured.replace(/\/+$/, "");
  }
  return "https://github.com";
}

/**
 * The prefix a Discord webhook URL must start with.
 *
 * Discord's webhooks live on `discord.com/api/webhooks/...`, and the platform verifies that a
 * member's webhook starts with this - so a var that could point elsewhere would let a member's
 * alert traffic be sent to a third party. Development only, like the rest.
 * @param {Env} env
 * @returns {string}
 */
export function discordWebhookBase(env: Env): string {
  if (overridable(env)) {
    const configured = (env.DISCORD_WEBHOOK_BASE ?? "").trim();
    if (configured !== "") return configured.replace(/\/+$/, "");
  }
  return "https://discord.com/api/webhooks";
}

/**
 * Sent on every request to GitHub. GitHub refuses any API request without a User-Agent (403),
 * and a Worker's fetch sends none of its own, so every call must carry this one.
 */
export const GITHUB_USER_AGENT = "OSSLedger (+https://github.com/ForkinNomadz/ossledger)";
