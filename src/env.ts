import type { Db } from "./d1.ts";

/**
 * Bindings available to the OSSLedger Worker.
 *
 * Auth secrets (TOKEN_KEY_<key_id>) and UPSTREAM_WRITE_TOKEN are Workers secrets
 * added by the instance owner; they are never read from vars and never committed.
 * M2 reads one GitHub credential from the environment (OSSLEDGER_TEST_GITHUB_TOKEN)
 * because token storage and encryption are M3 work.
 */
export interface Env {
  /** D1 database. The Workers API is the only writer. */
  DB: Db;
  /** "development" locally; "production" on a deployed instance. */
  ENVIRONMENT: string;
  /** "1" enables the dev-only spike routes. Never "1" in a deployed config. */
  ENABLE_SPIKE_ROUTES: string;
  /** GitHub REST base. A var so tests can point it at a local fake server. */
  GITHUB_API_BASE: string;
  /** M2 single-user identity: the GitHub numeric id of the one local member. */
  DEV_USER_GITHUB_ID: string;
  /** M2 single-user identity: that member's GitHub login. */
  DEV_USER_LOGIN: string;
  /**
   * M2 bridge, still honoured in development only: a no-scope GitHub token supplied by the
   * owner in the run environment, used when the member has no stored token. Never logged,
   * never stored, never returned by a route. In M3 a member's own token (encrypted in
   * `tokens`) takes precedence, and a deployed instance has no fallback at all.
   */
  OSSLEDGER_TEST_GITHUB_TOKEN: string;
  /**
   * The M3 settings below are all optional in the type because a test environment (and the
   * M2 fixtures) legitimately lack them; the routes that need one answer 503 when it is
   * missing rather than pretending.
   */
  /** GitHub's web host, for the OAuth endpoints. A var so tests can point at a fake. */
  GITHUB_OAUTH_BASE?: string;
  /** OAuth app client id. A var: it is public in the authorise URL. */
  OAUTH_CLIENT_ID?: string;
  /** OAuth app client secret. A secret; never logged and never in a response. */
  OAUTH_CLIENT_SECRET?: string;
  /** The instance's own URL, for the redirect URI and for redirecting after sign-in. */
  INSTANCE_URL?: string;
  /** The GitHub numeric id of the instance owner (tech-spec "Identity"). */
  OWNER_GITHUB_ID?: string;
  /**
   * Encryption keys: `TOKEN_KEY_<n>`, base64 of 32 bytes. The highest n is the newest and
   * is what new writes use; older ids stay so their rows still open (crypto.ts).
   */
  [key: `TOKEN_KEY_${string}`]: string | undefined;
  /**
   * M5: the prefix a Discord webhook must start with. Absent in production, where the code's
   * default (`https://discord.com/api/webhooks/`) is the only accepted address (A12). A var so
   * the local runs can point delivery at a stand-in Discord and prove a real socket delivery,
   * exactly as `GITHUB_API_BASE` lets them point the sync at a stand-in GitHub.
   */
  DISCORD_WEBHOOK_BASE?: string;
  /**
   * M6 (lane B), D15: the allow-list a lesson may be published to, as
   * `bundle=owner/repo,app=owner/repo`. A var because it is configuration, not a secret, and
   * because a self-hoster sets their own. An empty list means nothing may be published, which
   * is the safe default and what a fresh checkout gets.
   */
  UPSTREAM_TARGETS?: string;
  /**
   * M6 (lane B), D15: the instance's own write credential, a Workers secret. Never a member's
   * token, never in the database, read by src/upstream.ts and by nothing else. Absent means
   * approval still works and the draft is opened by hand (A7c).
   */
  UPSTREAM_WRITE_TOKEN?: string;
}
