import type { Env } from "./env.ts";
import { snapshotLeaderboards } from "./spaces.ts";
import { advanceClaims, IssueFetchError, syncOpenIssuesForPods } from "./tasks.ts";
import { completeMergedTurns, nightlyRotation } from "./rotation.ts";
import { creditAllPods } from "./credits.ts";
import { readMemberToken } from "./oauth.ts";
import { GITHUB_USER_AGENT, githubApiBase } from "./hosts.ts";
import { runAlertSweep, type AlertSweepResult } from "./alerts.ts";

/**
 * The nightly run, 02:00 UTC (tech-spec "Sync": "a second trigger runs the stale sweep, claim
 * expiry and leaderboard snapshot").
 *
 * M4 owns the leaderboard snapshot. M5 owns the stale sweep and the claim alerts (lane B);
 * claim *expiry* - the state change that releases a lapsed claim - is M4b's (lane A). Both are
 * listed here as `not_yet` while they are somebody else's, so a reader of a nightly run's
 * output can see that the run did everything on this branch rather than wondering whether a
 * missing line was a bug.
 *
 * It never throws. A nightly job that throws is a job nobody finds out about.
 */

export interface NightlyResult {
  at: string;
  leaderboards: { spaces: number; rows: number; frozen: number };
  /** Claims that moved or lapsed: advanced from what the sync already stored, no GitHub call. */
  claims: { moved: number; dropped: number } | "not_yet";
  /**
   * M4c: turns that lapsed back to the queue, turns closed because their claim was merged, and
   * pods whose owner was warned about starvation. FEAT-CR adds the quiet returns and the offers
   * the night sent.
   */
  rotation: { lapsed: number; starved: number; completed: number; quiet: number; offered: number } | "not_yet";
  /** M8: the credit ledger recomputed for every pod, entries written or updated. */
  credits: { pods: number; entries: number } | "not_yet";
  /**
   * The open-issue refresh: one call per public repo per pod per day, on the pod owner's
   * connection or (when that one is missing) the longest-standing member's. See
   * `issueSyncActor` for the rule.
   */
  issue_sync: { pods: number; refreshed: number; skipped: number; issues: number; failed: number } | "not_yet";
  stale_sweep: "not_yet" | number;
  /** M5: the stale and claim alerts, one day's check-runs calls, and Discord delivery. */
  alerts: AlertSweepResult | null;
  /**
   * The first failure, or null. Kept for the caller that only wants "did anything go wrong".
   * `errors` is the honest record: one entry per phase that failed, so a later phase cannot
   * overwrite an earlier phase's error (AUD-23).
   */
  error: string | null;
  /** Every phase that failed, by phase name. A later failure never erases an earlier one. */
  errors: Record<string, string>;
}

/**
 * @param {Env} env
 * @param {string} now
 * @returns {Promise<NightlyResult>}
 */
export async function runNightly(env: Env, now: string): Promise<NightlyResult> {
  const result: NightlyResult = {
    at: now,
    leaderboards: { spaces: 0, rows: 0, frozen: 0 },
    claims: { moved: 0, dropped: 0 },
    rotation: { lapsed: 0, starved: 0, completed: 0, quiet: 0, offered: 0 },
    credits: { pods: 0, entries: 0 },
    issue_sync: { pods: 0, refreshed: 0, skipped: 0, issues: 0, failed: 0 },
    stale_sweep: "not_yet",
    alerts: null,
    error: null,
    errors: {},
  };

  /**
   * Record one phase's failure.
   *
   * Every phase used to write the same `result.error` string, so a later failure erased an earlier
   * one: a run whose leaderboard snapshot failed and whose credit pass also failed reported only
   * the second, and a phase that failed and then recovered was never mentioned at all (AUD-23).
   * A nightly job's whole value is that somebody can find out what went wrong, so nothing is lost.
   * @param {string} phase
   * @param {unknown} error
   */
  const failed = (phase: string, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    result.errors[phase] = message;
    if (result.error === null) result.error = message;
  };

  try {
    result.leaderboards = await snapshotLeaderboards(env.DB, now, { instanceUrl: env.INSTANCE_URL ?? "" });
  } catch (error) {
    failed("leaderboards", error);
  }

  // ---- alerts BEFORE the claims move -----------------------------------------
  // The claim rules read live `claims` rows: `claim_expiring` at day 12 and `claim_released` at
  // day 14 for a claim with no linked pull request. The expiry below DROPS a lapsed claim, so
  // the sweep has to run first - otherwise the night a claim lapses it is dropped before anyone
  // is told, and the member hears about it a night late (or never, since the row's state has
  // already changed). `runAlertSweep` never throws; it reports what it did.
  try {
    result.alerts = await runAlertSweep(env, now);
    result.stale_sweep = result.alerts.stale;
  } catch (error) {
    failed("alerts", error);
  }

  // The pod's open issues, on the connection the owner decision names. One call per public repo
  // per pod per day; a pod with nobody to read with is skipped and says so, and the run
  // continues.
  try {
    result.issue_sync = await syncOpenIssuesForPods(env, now, {
      readMemberToken: async (userId) => {
        const stored = await readMemberToken(env, env.DB, userId);
        return stored === null || stored.status !== "valid" || stored.token === "" ? null : stored.token;
      },
      fetchIssues: async ({ token, repo, page }) => {
        const [owner, name] = repo.full_name.split("/");
        const response = await fetch(
          `${githubApiBase(env)}/repos/${owner}/${name}/issues?state=open&per_page=100&page=${page}`,
          {
            headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": GITHUB_USER_AGENT },
          },
        );
        // AUD-05: a failed fetch is a failure, not an empty repository. Answering [] here made
        // the refresh wipe the pod's open set and then record `outcome: "ok"`, which is the one
        // thing NFR5 (fail visible) does not allow. The status travels with the error so a repo
        // that has gone private can be told apart from GitHub having a bad minute.
        if (!response.ok) {
          throw new IssueFetchError(
            response.status,
            `GitHub answered ${response.status} for ${repo.full_name}${page > 1 ? ` (page ${page})` : ""}`,
          );
        }
        const list = (await response.json()) as { number: number; title: string; labels: unknown[]; html_url: string }[];
        return list
          .filter((issue) => !("pull_request" in issue))
          .map((issue) => ({
            number: issue.number,
            title: issue.title,
            labels: (issue.labels ?? []).map((label) =>
              typeof label === "string" ? label : String((label as { name?: unknown }).name ?? ""),
            ),
            url: issue.html_url,
          }));
      },
    });
  } catch (error) {
    failed("issue_sync", error);
  }

  // M4c: a turn past its deadline returns to the queue, and the starvation guard tells any pod
  // owner whose repo is running out of members able to take it. Both run BEFORE the claim pass so
  // a lapsed turn's claim is dropped in the same night, and before anything that reads claims.
  // FEAT-CR folds the quiet return and the night's offers into the same pass: they need the same
  // facts, and one read of each fact is what keeps the run inside its 50-query budget.
  try {
    const rotation = await nightlyRotation(env.DB, now, { instanceUrl: env.INSTANCE_URL ?? "" });
    result.rotation = { ...rotation, completed: 0 };
  } catch (error) {
    failed("rotation", error);
  }

  // M8: recompute every pod's credit ledger. Idempotent, so a missed night corrects itself, and it
  // reads only what the sync already stored - no GitHub call, no member's token spent.
  try {
    result.credits = await creditAllPods(env, now);
  } catch (error) {
    failed("credits", error);
  }

  // Claims move and lapse from rows already stored: no GitHub call, so this cannot spend a
  // member's budget or fail on a token.
  try {
    result.claims = await advanceClaims(env.DB, now);
  } catch (error) {
    failed("claims", error);
  }

  // A3: a rotation turn whose claim was merged is done, so it stops holding its repo and its
  // member. This runs after the claim pass, because that is where a claim becomes 'merged', and
  // before the night ends, so the next lapse sweep can never touch a completed turn.
  try {
    if (result.rotation !== "not_yet") result.rotation.completed += await completeMergedTurns(env.DB);
  } catch (error) {
    failed("rotation_completion", error);
  }

  // FEAT-CR (C3): the night's offers are part of the rotation pass above, which runs after the
  // claim pass because a merged claim is what frees a turn and therefore a repository. One offer per
  // pod, by the same rule the route uses.

  return result;
}
