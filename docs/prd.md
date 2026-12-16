# PRD — OSSLedger + OSS Contributor Bundle

## Problem
Contributing to open source is easy to start and easy to get wrong. Newcomers learn by trial and error; experienced contributors repeat avoidable mistakes (wrong branch base, missing RED test proof, etiquette slips, scope creep). Nobody measures contribution quality: which repos, how many PRs, first-time pass rate, review rounds. Groups of friends who contribute to each other's repos have no shared standard, no visibility of each other's work, and no way to see who is already working on what.

## Evidence and its limits
- An earlier contribution skill by the author already encoded nine gates (S1, S2, C1, C2, C3, T1, L1, B1, F1), scouting and review-response etiquette — used in real upstream PRs (NousResearch/hermes-agent). LIMIT: that skill was private, two of its gates were personal, and it was not portable to other harnesses or group members.
- ContribRadar (prior art) shows one other builder wanted contribution tracking. LIMIT: it is a personal CLI with no public adoption (0 stars on 2026-12-10), so it is not evidence of demand. Its roadmap lists success-rate metrics and a "cohort mode", so our lead on metrics and groups may narrow.
- The three educational repos show the newcomer-guide format is widely used. LIMIT: static prose; no execution, no measurement, no group features.
- The real evidence of demand is our own group: it exists, it contributes, and it asked.

## Users
1. **The operator** — owns the hosted instance, approves lessons-upstream PRs, uses the private overlay.
2. **Group members** — private Discord group contributing to each other's repos and outside OSS; each sees only their own data, opts into sharing.
3. **Agent harnesses** — any harness loading the Standard (Hermes-style SKILL.md first), and any agent calling the MCP endpoint.
4. **Newcomers** — use the Standard offline; no account needed.

## Functional requirements
- **FR1 Standard**: one profile in `contributor-standard/` — persona + up to thirteen member skills + `contributor.md` with target-repo-first precedence; carries the public gates (tech-spec "Gates published in the Standard"), PR-comment etiquette, rework principles, hermaguard/simplify-swarm review methods, and a route table from job to member.
- **FR2 Ledger**: per-user contribution ledger (repos, PRs, issues, review rounds, outcomes) over public GitHub data; events recorded at raise time; chunked GitHub sync confirms authorship and keeps states current.
- **FR3 Metrics**: per-repo and per-language views — PR count, first-time pass rate, review rounds, time-to-merge, open/closed/merged splits.
- **FR4 Visibility**: each member sees own repos, open PRs, issues, closed/under-review items.
- **FR5 Alerts**: alerts for items needing attention (review received, CI failed, PR closed, stale, maintainer commented, claim expiring); dashboard history always; Discord opt-in via a webhook URL in settings.
- **FR6 Group spaces**: member-created spaces, invite codes, access management, opt-in activity sharing, per-space leaderboards.
- **FR7 Lessons loop**: private per-PR lessons ledger; opt-in generation of upstream PR drafts (both targets are this repo: practice lessons against `contributor-standard/`, platform lessons against the app); owner approval before anything opens; the platform opens the approved PR through the scoped permission config (D15).
- **FR8 Desktop plugin**: Hermes Desktop plugin showing own PRs, pending alerts, leaderboard snapshot.
- **FR9 Self-host**: public repo deployable by anyone on Cloudflare free tier.
- **FR10 Shared tasks + MCP** (D16, D18): a space registers repos; members see open issues across them, claim and release tasks; one MCP endpoint exposes this, plus own PRs and alerts, to members' agents.

## Non-functional requirements
- **NFR1 Privacy**: per-user data isolation enforced server-side on every route; tokens encrypted at rest; never displayed or logged.
- **NFR2 Least GitHub access**: member sign-in requests no OAuth scopes — member tokens can read public data only and cannot write. The only write to GitHub is the owner-approved lessons PR, made with a separate instance credential limited to an allow-list of target repos (D15).
- **NFR3 Free tier**: every scheduled run stays inside the per-run limits in D9, and the instance stays inside the daily limits at 20 members.
- **NFR4 Portability**: the Standard is harness-neutral (SKILL.md primary; other harnesses documented, not promised).
- **NFR5 Fail-visible**: sync failures, invalid tokens and alert-delivery failures surface in the dashboard, never go silent.

## Metrics proposed before build
Exact definitions and worked examples are in tech-spec "Metric definitions".
| Metric | Summary |
|---|---|
| first_time_pass_rate | finished PRs that reached review and merged with zero review rounds ÷ finished PRs that reached review × 100 |
| review_rounds | number of separate "changes requested" passes on a PR |
| time_to_merge | opened → merged hours, median per repo/language |
| contribution_count | confirmed PRs + issues per member per window |
| leaderboard_score | space-configurable weights over merged PRs, first-time passes, approved lessons |

## Risks
- **R1 Token leakage** — reduced at source: member tokens carry no scopes (public read only). Still encrypted at rest and never rendered (tests A2, A3, A22). The one write credential is a Workers secret limited to named repos.
- **R2 Free-tier exhaustion** — per-run budgets and named upgrade triggers (tech-spec "Sync budget"); test A16.
- **R3 GitHub API rate limits** — chunked sync with conditional requests; degraded mode shows stale data with a visible sync-status banner (A9).
- **R4 Lessons PR leaking private data** — anonymisation pass + owner approval before any PR opens (A7a–c).
- **R5 Group sharing overreach** — opt-in per member per space; leaderboard confined to space membership (A4, A5, A13).
- **R6 Score gaming** — only sync-confirmed PRs count; self-merged own-repo PRs score nothing (A18).
- **R7 Scope** — eight phases for a friend group. Each phase stops for review; the owner may stop after any phase and still have a working product from M3 on.

## Open questions
Settled on 2026-12-10 and no longer open: task claims (D16), licence (D17), MCP placement (D18), and the D19 defaults (local-only M0, self-merged own-repo PRs score 0, lessons count when approved, 14-day claim expiry).
1. **Leaderboard weights** — PROPOSED: merged=3, first-time-pass=2, approved lesson=1; space owner can override.
2. **Alert staleness threshold** — PROPOSED: 14 days without movement.
3. **Bundle harness targets beyond Hermes-style SKILL.md** — PROPOSED: document AGENTS.md/CLAUDE.md mapping; no installers promised.
4. **Lessons anonymisation level** — PROPOSED: strip repo names and personal references, keep the practice lesson generic; owner reviews the draft regardless.
5. **Deploy timing** — the first deploy is the M3 stop; Standard content opens to the group after the M1 skeleton. No change needed unless the owner wants it earlier.
