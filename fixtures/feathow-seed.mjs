/**
 * FEAT-HOW fixtures. The rich member is the round-T fixture (a pod with two sharing members, a
 * repository, an open pull request that needs its author and an open issue) plus an offered
 * rotation turn for the member, so every tour step's own element exists on the first pass. The
 * new-member seed is round T's first-time seed: nothing seeded, so every fallback is read.
 */
import {
  FEATT_BETA,
  FEATT_FIXTURE,
  FEATT_NEWCOMER,
  FEATT_POD,
  FEATT_REPO,
  feattFirstTimeSeedSql,
  feattSeedSql,
} from "./featt-seed.mjs";

export const FEATHOW_MEMBER = FEATT_FIXTURE;
export const FEATHOW_BETA = FEATT_BETA;
export const FEATHOW_POD = FEATT_POD;
export const FEATHOW_REPO = FEATT_REPO;
export const FEATHOW_NEWCOMER = FEATT_NEWCOMER;

/**
 * @param {string} nowIso
 * @returns {string} SQL for `wrangler d1 execute --file`
 */
export function feathowSeedSql(nowIso) {
  const offeredAt = new Date(Date.parse(nowIso) - 2 * 86_400_000).toISOString();
  const deadlineAt = new Date(Date.parse(nowIso) + 5 * 86_400_000).toISOString();
  return `${feattSeedSql(nowIso)}
INSERT INTO rotation_turns (id, space_id, repo_id, user_id, state, claim_id, offered_at, deadline_at)
VALUES ('rt-feathow', '${FEATHOW_POD.id}', '${FEATHOW_REPO.id}', '${FEATHOW_MEMBER.id}', 'offered', NULL, '${offeredAt}', '${deadlineAt}');
`;
}

export function feathowFirstTimeSeedSql(nowIso) {
  return feattFirstTimeSeedSql(nowIso);
}
