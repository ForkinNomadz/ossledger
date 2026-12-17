# Tech Spec — OSSLedger + OSS Contributor Bundle

Revision 2 (2026-12-10), after the pre-build review. Where this file and an older sentence elsewhere disagree, this file wins; where this file and `docs/decisions.md` disagree, decisions win.

## Identity, sessions and roles

- **Sign-in**: GitHub OAuth web flow with an EMPTY scope list (D14). The callback checks the `state` value it issued. On connect the API reads the token's `X-OAuth-Scopes` response header; if it lists any scope, the token is discarded and sign-in fails with a clear message.
- **Session**: cookie `__Host-session`, HttpOnly, Secure, SameSite=Lax, 30-day lifetime. The database holds only a SHA-256 hash of the session id. Every state-changing request must also carry an `Origin` header matching the instance.
- **Personal API tokens** (for the desktop plugin, MCP and a member's agent): created in settings, shown once, stored hashed, revocable. Two permissions: `read` (default) and `write` (may record contributions and claim/release tasks). Sent as `Authorization: Bearer`. Token requests are answered with `Access-Control-Allow-Origin: *` and never with credentialed CORS; cookie requests get no cross-origin access.
- **Instance owner**: the member whose GitHub numeric id equals the `OWNER_GITHUB_ID` deployment variable. Self-hosters set their own.
- **Pod Sparks credentials (D28)**: a **router token** (prefix `ps_r_`, one member in one pod) and a **door token** (prefix `ps_d_`, one host in one pod), created in the pod's Sparks tab, shown once, stored hashed, revocable. They are accepted only on the four `/sparks/...` routes and refused everywhere else; a personal API token is refused on those four. Access tickets are signed with the Workers secret `SPARKS_SIGNING_KEY_<kid>` (Ed25519) and hosts see a pseudonym made with `SPARKS_PSEUDONYM_KEY`. See "Pod Sparks (D28)".
- **Space roles**: `owner` (creator; may remove members, rotate the invite code, manage space repos, delete the space) and `member`.
- **Upstream write credential** (D15): Workers secret `UPSTREAM_WRITE_TOKEN` plus variable `UPSTREAM_TARGETS` (allow-list mapping `bundle` and `app` to `owner/repo`). Recommended form: a fine-grained token or GitHub App installation limited to those repos with contents: write and pull requests: write only. Used solely by the `upstream-writer` module.

## Interfaces

### REST API (Workers, `/api/v1`)
"Own" means rows whose `user_id` is the caller. Auth `S` = session, `T(read)` / `T(write)` = personal API token with that permission.

| Method | Path | Auth | Scope rule | Purpose |
|---|---|---|---|---|
| GET | /oauth/github/start, /oauth/github/callback | none | state check | sign-in, no scopes |
| POST | /logout | S | own session | end session |
| GET | /me | S, T(read) | own | profile, token status, sync status |
| GET/PUT | /me/appearance | S | own theme and mode only | the member's theme and mode, kept on the account (D21) |
| DELETE | /me | S | own | delete account and all own rows (see "Lifecycle") |
| DELETE | /me/github | S | own | disconnect: delete stored GitHub token |
| GET | /contributions | S, T(read) | own | own ledger rows; `limit` (default 200, max 500) and `offset` page the result |
| POST | /contributions | S, T(write) | creates a row for the caller only, `confirmed=0` | record a PR at raise time |
| GET | /metrics?group=repo\|language&window=30d\|90d\|all | S, T(read) | own, confirmed rows only | FR3 |
| GET | /prlist?state=open\|closed\|merged\|review | S, T(read) | own | FR4. `review` = own open PRs a reviewer has already looked at; `limit` (default 200, max 500) and `offset` page the result |
| GET | /overview | S, T(read) | own pull requests, own events, own hide state only | the Overview page's one read |
| GET | /prs?group=…&limit=… | S, T(read) | own pull requests only, one group at a time | the Overview's lists (also what the desktop plugin reads for "needs you") |
| GET | /prs/detail?id=… | S, T(read) | one of the caller's own pull requests; any other id is not found | the drawer |
| GET | /stats | S, T(read) | own pull requests and own review history only | review history figures |
| POST | /prs/snooze, /prs/handle, /prs/restore | S, T(write) | one of the caller's own pull requests | hide for 3 days, mark handled, bring back |
| POST | /sync | S, T(write) | spends the run budget for the caller's own sync only | run one sync chunk (M2: the manual trigger; M3 adds the cron tick) |
| GET | /sync | S, T(read) | own sync progress only | "importing N of M", last run, PRs awaiting detail |
| GET | /alerts, /alerts/history | S, T(read) | own | pending (unseen) + full history |
| POST | /alerts/:id/seen | S | own alert only, else 404 | mark seen |
| GET/PUT | /settings/alerts | S | own | opt-in flag + Discord webhook URL (stored encrypted, never returned) |
| GET/POST/DELETE | /settings/tokens | S | own | list, create, revoke personal API tokens |
| GET | /spaces | S, T(read) | spaces the caller belongs to | list |
| POST | /spaces | S | caller becomes owner | create |
| POST | /spaces/join | S | invite code in the body; 5 attempts per hour per user | join |
| GET | /spaces/:id/members | S | members only, else 404 | list members |
| DELETE | /spaces/:id/members/:userId | S | space owner, or the member themselves (leave) | remove / leave |
| POST | /spaces/:id/invite/rotate | S | space owner | new invite code, old one dead |
| DELETE | /spaces/:id | S | space owner | delete space, its snapshots and claims |
| PUT | /spaces/:id/sharing | S | member; own prefs only | opt-in sharing |
| GET | /spaces/:id/leaderboard | S, T(read) | members only; lists opted-in members only | ranking |
| GET | /spaces/:id/activity | S, T(read) | members only; pull requests of members who share with the pod; optional `?member=<login>` gives that member's whole open list (404 for a login that does not share) | the Pods page's Activity tab |
| GET | /spaces/:id/activity/events?before=…&kinds=…&member=…&project=… | S, T(read) | members only; the pod timeline over members who share (D22), last 90 days only; cursor paged, 25 a page (FEAT-AML) | the Activity tab's timeline |
| GET | /spaces/:id/metrics | S, T(read) | members only; combined and per-member figures for members who share | the Pods page's Metrics tab |
| GET | /spaces/:id/balances | S, T(read) | members only; balances only, never entries; members who do not share are not in the answer | the inference add-on's read-only route (M9, D25) |
| GET | /spaces/:id/repos | S, T(read) | members only | repos the space tracks (M4b) |
| POST/DELETE | /spaces/:id/repos | S | space owner; public repos only | manage tracked repos (M4b) |
| GET | /spaces/:id/tasks | S, T(read) | members only | open issues across space repos with claim state (M4b) |
| POST | /spaces/:id/tasks/claim | S, T(write) | members only | claim a task (M4b) |
| POST | /spaces/:id/tasks/release | S, T(write) | the claimant, or the pod owner; any other claim is not found | release a claim (M4b) |
| GET | /spaces/:id/credits | S, T(read) | members only; the caller's own entries and the pod's totals, never another member's entries | balance and history (M8) |
| GET | /spaces/:id/credits/audit | S | the pod owner only; shared members' entries with pull request, merge commit, points and rounds | the Credits audit tab (M8) |
| GET | /spaces/:id/rotation | S, T(read) | members only; who is opted in, where each repo stands, the open turn | the rotation tab (M4c) |
| PUT | /spaces/:id/rotation/me | S | the caller's own opt-in and pause only; opting back in clears their skips | join or pause the rotation (M4c) |
| POST | /spaces/:id/rotation/next | S, T(write) | members only; offers the next turn to the member the rules choose, else 409 | offer a turn (M4c) |
| POST | /spaces/:id/rotation/accept, /spaces/:id/rotation/skip, /spaces/:id/rotation/not-now | S, T(write) | the member holding the turn | accept (it becomes a claim on the repo's oldest open issue), skip (leave that repo's rotation until opting back in), or pass (capped per window) (M4c) |
| PUT | /spaces/:id/rotation/repos/:repoId/turn-length | S, T(write) | the repository's owner by GitHub login, the pod member who added the repository to the pod, or the pod's owner; everyone else is refused | sets a repository's turn length to 1, 2 or 4 weeks for turns offered after the change (FEAT-CR, C4) |
| POST | /spaces/:id/rotation/extend | S, T(write) | the member holding an accepted turn, and only while its claim has a pull request (a draft counts) | adds 7 days, twice at most; the refusal says in words what is missing (FEAT-CR, C5) |
| GET/POST | /lessons | S | own | private lessons |
| POST | /lessons/:id/optin | S | own lesson only, else 404 | allow an upstream draft |
| GET | /lessons/queue | S | instance owner; only opted-in lessons; returns the anonymised draft, never the raw lesson or its author | drafts awaiting approval |
| POST | /lessons/queue/:id/approve | S | instance owner | records approval, then calls `upstream-writer` |
| GET | /health | none | no per-member data | liveness + time of last successful sync run |
| GET | /spaces/:id/reviews | S, T(read) | members only; the caller's own requests and the live requests of members who share, never another member's history | the Pods page's Reviews tab and the Overview's list (FEAT-2) |
| POST | /spaces/:id/reviews | S | a member who shares with the pod, on one of their own open, confirmed pull requests; one live request per pull request per pod | ask the pod to review a pull request (FEAT-2) |
| POST | /spaces/:id/reviews/withdraw | S | the requester, while the request is untaken | withdraw a review request (FEAT-2) |
| POST | /spaces/:id/reviews/take | S | a member who shares with the pod; never the requester; a second take, or a request past its seven days, is refused | take a review request (FEAT-2) |
| POST | /spaces/:id/reviews/done | S | the member holding the request | mark it done, with a short outcome and an optional link (FEAT-2) |
| POST | /spaces/:id/reviews/release | S | the member holding the request | let go of a taken request (FEAT-2) |
| PUT | /spaces/:id/tasks/terms | S | the repository's owner, who is a member of the pod, before the task is claimed | set a task's points and its one-line "done when" (FEAT-2) |
| GET | /followed | S, T(read) | the caller's own followed repositories only, with their counts and filter state | Find work's followed-repos section and Settings (FEAT-1, D22) |
| POST | /followed | S | creates a follow for the caller only; the repository is resolved with the caller's own token and a private or missing one is refused | follow a repository by `owner/name` (FEAT-1) |
| DELETE | /followed | S | one of the caller's own follows; any other id is not found | unfollow, and drop the issues cached for it (FEAT-1) |
| PUT | /followed/:id/labels | S | one of the caller's own follows; the label filter only | set or clear a followed repository's label filter (FEAT-1) |
| GET | /spaces/:id/channel | S | members only, else 404; the channel's state and its four kinds, never the webhook | the Members tab's Discord channel card (FEAT-PDC, D26) |
| PUT | /spaces/:id/channel | S | the pod owner only; the sealed webhook and the four switches | add or replace the pod's channel, toggle its kinds (FEAT-PDC, D26) |
| POST | /spaces/:id/channel/test | S | the pod owner only | send one test post now to the stored webhook (FEAT-PDC, D26) |
| DELETE | /spaces/:id/channel | S | the pod owner only | remove the channel and drop its queued posts (FEAT-PDC, D26) |
| GET | /spaces/:id/sparks | S, T(read) | members only; the caller's own standing, consents, blocks, bookings and grants; offers and tiers of members who share; a member who does not share sees only their own page | the Pods page's Sparks tab (Pod Sparks, D28) |
| GET/PUT | /spaces/:id/sparks/settings | S (GET also T(read)) | GET members only; PUT the pod owner only, every change recorded | the pod's Sparks settings (D28) |
| PUT | /spaces/:id/sparks/consent | S | the caller's own notice acceptance and abliterated consent only | consent (D28) |
| PUT | /spaces/:id/sparks/blocks | S | the caller's own blocks only, as a member or as a host | who the caller will not use, or will not serve (D28) |
| GET | /spaces/:id/sparks/usage | S, T(read) | the caller's own usage by host and model; a host's own served totals by model and day, never per member | "who served me" and a host's totals (D28) |
| GET/POST/DELETE | /spaces/:id/sparks/router-tokens | S | the caller's own router tokens; at most 3 live per member per pod | router tokens (D28) |
| GET/POST/DELETE | /spaces/:id/sparks/door-tokens | S | a host's own door tokens | door tokens (D28) |
| GET/POST | /spaces/:id/sparks/offers | S, T(read) for GET | GET members who share; POST a member who shares, for themselves only | list offers; publish an offer (D28) |
| PUT/DELETE | /spaces/:id/sparks/offers/:offerId | S | the offer's host only | change or remove an offer (D28) |
| POST | /spaces/:id/sparks/offers/:offerId/pause, /spaces/:id/sparks/offers/:offerId/resume | S | the offer's host, or the pod owner | pause or resume one offer (D28) |
| POST | /spaces/:id/sparks/pause, /spaces/:id/sparks/resume | S | the pod owner only | pause or resume the whole pool (D28) |
| PUT | /spaces/:id/sparks/repo-owner | S | the pod owner only; organisation-owned pod repositories only | set a repository's owner of record (D28) |
| GET/POST | /spaces/:id/sparks/bookings | S, T(read) for GET, T(write) for POST | GET the caller's own bookings and, for a host, bookings on their offers; POST a member who shares, for themselves | list or request a whole-Spark booking (D28) |
| POST | /spaces/:id/sparks/bookings/:bookingId/approve, /spaces/:id/sparks/bookings/:bookingId/decline | S | the booked offer's host only | answer a booking request (D28) |
| POST | /spaces/:id/sparks/bookings/:bookingId/cancel | S, T(write) | the requester, or the offer's host, before it starts | cancel a booking (D28) |
| POST | /spaces/:id/sparks/bookings/:bookingId/stop | S | the offer's host only, while it runs | emergency stop (D28) |
| PUT | /spaces/:id/tasks/compute | S | a host in the pod with an offer, before the task is claimed | put Spark hours behind a pod task, or take them off (D28) |
| PUT | /spaces/:id/credits/marks | S | the repository's owner or owner of record (first mark), or a sharing member who is neither the author nor the first marker (second mark) | mark an unpriced merged pull request (D28) |
| POST | /spaces/:id/credits/receipts | S, T(write) | a member who shares, never the author, on a pod pull request whose entry has points of 1 or more | attach a reproduction receipt (D28) |
| POST | /spaces/:id/credits/mentoring | S, T(write) | the mentor, naming another sharing member | log a mentoring session (D28) |
| POST | /spaces/:id/credits/mentoring/:sessionId/confirm | S | the session's mentee only, within 7 days | confirm a mentoring session (D28) |
| GET/POST | /spaces/:id/credits/disputes | S (POST also T(write)) | GET the caller's own disputes and those they resolve; POST a member about an item that credits them or that they gave, or the pod owner about any item | open and list disputes (D28) |
| POST | /spaces/:id/credits/disputes/:disputeId/resolve | S | the dispute's resolver only, never a party | keep, re-mark or void (D28) |
| GET | /operator | S | the instance owner (instance layer) and each pod's owner (that pod's layer) | the operator page (D28) |
| POST | /operator/pods/:id/suspend, /operator/pods/:id/unsuspend | S | the instance owner only; a reason is required | suspend or restore a pod (D28) |
| POST | /sparks/tickets | router token | the token's own member in the token's own pod | directory and access tickets (D28) |
| POST | /sparks/usage | router or door token | the token's own member, or the token's own host's offers | batched usage reports, counts only (D28) |
| POST | /sparks/door/heartbeat | door token | the token's own host's offers | liveness, and the pause, revocation, key and booking state back (D28) |
| GET | /sparks/keys | none | public keys only; no per-member field | ticket verification keys (D28) |

Any id that exists but is outside the caller's scope answers 404, not 403, so ids cannot be probed.

### MCP endpoint (M4b, D18)
`/mcp` on the same Worker, bearer personal API token. Tools: `list_open_tasks(space)`, `list_claims(space)`, `my_prs(state)`, `my_alerts()` need `read`; `claim_task(space, repo, issue)` and `release_task(...)` need `write`. Each tool calls the same handlers as the REST routes, so the scope rules above apply unchanged. Verify Cloudflare's current limits for a remote MCP server at the start of M4b.

### Standard layout (`contributor-standard/`, D20)
```text
contributor-standard/README.md                   what it is, how to load it, "early draft, not benchmarked", licence
contributor-standard/LICENSE                     MIT, byte-for-byte one source text (sha256 in NOTICE.md)
contributor-standard/NOTICE.md                   author credit, origin of each copied skill, the three guides (links)
contributor-standard/bundle.json                 name, version, members in procedure order, persona, status: draft
contributor-standard/persona/PERSONA.md          opens with: load oss-contribution-workflow first
contributor-standard/persona/persona.json        composition rules + members
contributor-standard/skills/oss-contribution-workflow/SKILL.md          START HERE + the route table
contributor-standard/skills/oss-contribution-workflow/references/contributor.md   the PRECEDENCE DOC (D3)
contributor-standard/skills/oss-contribution-workflow/templates/        bug report, feature request, PR body, review reply
contributor-standard/skills/oss-issue-craft/SKILL.md
contributor-standard/skills/oss-rework-runbook/SKILL.md
contributor-standard/skills/<each of the nine remaining members>/SKILL.md   (+ references/, templates/ where used)
```
One `LICENSE` and one `NOTICE.md` at the folder root replace the per-skill copies a host repo would
otherwise ask for. The folder is self-contained: no member points outside it, so it can be copied to a
scratch directory and used as is (checked in M1c).

Thirteen members, in procedure order. Origin is recorded per member in `NOTICE.md`:

| # | Member | Origin |
|---|---|---|
| 1 | `oss-contribution-workflow` | M1: START HERE, the nine gates, the hand-back format, route table |
| 2 | `oss-issue-craft` | M1 |
| 3 | `oss-rework-runbook` | M1 |
| 4 | `github-pr-review-response` | copied from public agent-personas (MIT, same author), origin line + sha256 |
| 5 | `hermaguard-candidate` | copied, same conditions; the "candidate" name is kept, no stronger claim |
| 6 | `simplify-swarm` | copied, same conditions |
| 7 | `test-driven-development` | copied, same conditions; backs gate T1 |
| 8 | `oss-scouting-and-fit` | written for this Standard from private source material, generic wording |
| 9 | `oss-pr-preflight` | same |
| 10 | `oss-fork-and-branch-safety` | same |
| 11 | `oss-pr-maintenance` | same |
| 12 | `oss-evidence-review` | written for this Standard from a private review skill by GottZ, carried as method in new English wording; credit in `NOTICE.md` |
| 13 | `oss-ci-failure-triage` | same |

Every member uses the same section shape: When to use / Method (concrete commands) / Stop conditions /
Completion / Provenance, with one worked example. Rule ids S1..F1 are referenced, never redefined. No
member grants permission to push, comment or merge. Left out on purpose: maintainer actions on other
people's work (merging, closing, labelling, requesting changes), and any scheduled or operator-specific
automation. Reviewing a change and reporting on it is in scope from M1d; acting in the maintainer's
seat is not.

The three educational sources are restated in our own words and linked; no sentence is copied (D2).
Private source skills are read for method and never quoted: the no-copy check runs against them as well
as against the guides, and only names, sizes and hash prefixes are recorded in the repo.

### Gates published in the bundle
| Skill gate | In the public bundle |
|---|---|
| S1 no secrets or tokens | as is |
| S2 no personal references | as "no personal or private references" |
| C1 commit style matches the repo | as is |
| C2 British English, no em-dashes | NOT published. Public form: "match the target repo's language and style". Original stays in the overlay |
| C3 sign off in your own name | NOT published. Public form: "sign off as the target repo requires (DCO where asked)". The original stays out of the public Standard |
| T1 tests pass and the new test fails without the fix | as is |
| L1 every CI check for the areas touched, at CI's pins | as is |
| B1 branch based on the current PR base | as is |
| F1 no unrelated changes | as is |

Third-party material: ideas from the three educational repos are restated in our own words and linked. No sentence is copied. The repo's third-party notices file is updated.

## Operational definitions
| Term | Operational definition |
|---|---|
| contribution | a PR or issue authored by the member on a public GitHub repo |
| confirmed | the sync has seen the PR on GitHub and its author's numeric id equals the member's. Unconfirmed rows are shown to their owner as "pending" and count toward nothing |
| stale | open PR with no timeline event for 14 days (default, adjustable per instance) |
| primary language | the repository's GitHub `language` field (a docs PR to a Rust repo counts as Rust; accepted) |
| maintainer | commenter or reviewer whose `author_association` on that repo is OWNER, MEMBER or COLLABORATOR |
| bot | account with `type == "Bot"` or a login ending `[bot]` |
| space | named group with owner, members, invite code, sharing prefs, tracked repos |
| claim | a member's hold on one issue in a space repo; at most one active claim per space + repo + issue |
| lesson | private record: repo, what happened, what to do differently; opt-in enables an upstream draft; "approved" once the instance owner approves it |
| week | ISO week in UTC, Monday start, written `YYYY-Www` |
| window | 30d, 90d or all, measured in UTC from now; selects by finish time (`merged_at`, else `closed_at`) except for the contribution count, which counts by `opened_at` for a pull request and by `created_at` for an authored issue. See "Metric definitions" |

### Whose move

An open PR is in exactly one of three groups. The state, a reason code and the timestamp
it has held since are computed in the sync from data already fetched (timeline events plus
the PR-level facts from the same GraphQL call), stored on the row, and returned by
`GET /prlist`. Owner-approved, final M2 round.

Precedence is fixed, because one PR can satisfy several rules: **your move beats their
move** (something the member must do is more urgent than something they are waiting for),
and a conflict or a failing check blocks the PR whatever reviewers have said.

| Group | Reason code | Rule |
|---|---|---|
| `own_repo` | `own_repository` | the repository's owner login is the member. A separate group, **never** "your move", even when it conflicts |
| `your_move` | `conflicts_with_base` | GraphQL `mergeable = CONFLICTING` |
| `your_move` | `failing_checks` | a failing check on the head commit (needs check-run data, M5; `ci_state` is `unknown` until then, so the rule cannot fire early) |
| `your_move` | `changes_requested_unaddressed` | a "changes requested" review with no commit after it |
| `your_move` | `maintainer_commented` | a comment by a maintainer (association OWNER, MEMBER or COLLABORATOR) after the last commit |
| `their_move` | `awaiting_merge` | approved (review decision or last review) and not merged |
| `their_move` | `awaiting_review_after_push` | a commit after a "changes requested" review |
| `their_move` | `awaiting_verdict` | a review exists but left no approval or change request (a COMMENTED review) |
| `their_move` | `awaiting_first_response` | nothing above: nobody has reviewed |

The move state is stored for **open PRs only**: a closed or merged row carries NULL, so a
finished PR cannot sit in the dashboard's queue. `awaiting_verdict` exists because the live
run found a PR with a COMMENTED review being labelled "awaiting first response", which said
nobody had looked when someone had.

`since` is the timestamp the current state has held: the triggering event's own time where
there is one (a review, a comment, a push, the opening), and the previous `since` when the
state and reason are unchanged, so it does not drift on every sync. A state that appears
without an event behind it (a conflict, a failing check) starts its clock at the sync that
first saw it.

| Worked row | Group | Reason | Since |
|---|---|---|---|
| own repo, conflicting, unreviewed | `own_repo` | `own_repository` | the PR's `opened_at` |
| reviewed, approved, now conflicting | `your_move` | `conflicts_with_base` | the sync that first saw the conflict |
| green review, red CI on the head commit | `your_move` | `failing_checks` | the sync that first saw it |
| "changes requested" 10:00, last push 09:00 | `your_move` | `changes_requested_unaddressed` | 10:00 |
| "changes requested" 10:00, push 12:00 | `their_move` | `awaiting_review_after_push` | 12:00 |
| maintainer comment 09:00 after a 08:00 push | `your_move` | `maintainer_commented` | 09:00 |
| approved 10:00, not merged | `their_move` | `awaiting_merge` | 10:00 |
| a COMMENTED review at 10:00, no verdict | `their_move` | `awaiting_verdict` | 10:00 |
| opened, nobody has looked | `their_move` | `awaiting_first_response` | the last push, or `opened_at` |
| closed or merged | - | NULL | - |

### Metric definitions
- **Reached review**: at least one review submitted by someone who is not the author and not a bot, OR merged by someone other than the author.
- **Review round**: a "changes requested" pass. Several "changes requested" reviews with no author commit between them are ONE round; a new "changes requested" review after an author commit starts the next round. A commit is recognised by a `committed` event on the PR timeline: those events carry a name and date, not a login, so any commit after a "changes requested" review closes the round. **Known limit**: a maintainer pushing to the PR branch with "allow edits from maintainers" also closes a round. Owner-approved 2026-12-11 (M2 review, item 3b).
- **Window**: selects PRs by when they FINISHED — `merged_at`, else `closed_at` — because every rate here is defined over finished PRs ("of the PRs that finished in the last 30 days, how many were first-time passes"). Two exceptions: the **contribution count** counts by `opened_at` (what the member raised in the window; an authored issue counts by its `created_at` in the same way, and a row with no `created_at` counts in every window), and the **open / closed / merged split** is not windowed at all, so a PR raised before the window and still open stays visible in the split. Owner-approved 2026-12-11 (M2 review, item 3e).
- **Finished**: merged or closed. Open PRs are in no rate.
- **First-time pass**: finished, reached review, merged, zero review rounds.
- **first_time_pass_rate** = first-time passes ÷ finished PRs that reached review × 100, per repo, per language, per window.
- **time_to_merge**: `merged_at − opened_at` in hours, median. Time as a draft is included.
- **leaderboard score** = Σ merged×3 + first_time_pass×2 + approved_lesson×1 over confirmed PRs of opted-in members in the week. A PR merged by its own author in a repo that author owns scores 0. Weights are per space.
- **credits** (M8, D24): a points balance per pod, earned only. **What earns:** a pull request merged into one of the pod's repositories that the member does not own. The points come from the task — a label the pod maps to 1–10 points, or a value the repo owner set on the task. **Review rounds are subtracted, to a floor of zero.** **What never earns:** work in the member's own repository; a pull request the member merged themselves; a run of near-identical pull requests beyond the first (the same fold the leaderboard applies). A balance starts at zero and is never negative, because nothing is ever spent between members. Every entry records the pull request, the merge commit, the points and the rounds, so a balance can be **recomputed from GitHub's public record**; a pod task may carry one "done when" line, written by the repo owner before it is claimed. A member sees their own entries and the pod's totals; the pod owner has an audit view. No new GitHub access is used: labels and merges are read from public data.

| Example PR | Reached review | Rounds | First-time pass | In rate |
|---|---|---|---|---|
| approved by a maintainer, merged | yes | 0 | yes | yes |
| two reviewers request changes the same day, author pushes once, approved, merged | yes | 1 | no | yes |
| changes requested, push, changes requested again, push, merged | yes | 2 | no | yes |
| author merges own PR in own repo, no review | no | 0 | no | no |
| reviewed, then closed unmerged | yes | 0 | no | yes (counts against) |
| only a bot commented, merged by a maintainer | yes (merged by another) | 0 | yes | yes |
| still open | — | — | — | no |

## Data model (D1)
Keys and uniqueness are part of the spec; `schema.sql` must carry them.

- `users(id PK, github_id UNIQUE, login, created_at)`
- `sessions(id_hash PK, user_id, created_at, expires_at)`
- `api_tokens(id PK, user_id, token_hash UNIQUE, name, permission CHECK(read|write), created_at, last_used_at, revoked_at)`
- `tokens(user_id PK, ciphertext, iv, key_id, status CHECK(valid|invalid), last_verified_at, created_at)`
- `repos(id PK = GitHub numeric repo id, owner, name, primary_language, is_private, updated_at)` — keyed on GitHub's id so renames and transfers do not duplicate. `is_private` is 1 for a repository that turned private and was dropped from every pod (A12); nothing about it is shown or refreshed while it is set, and it is cleared only when a pod owner adds the repository back and GitHub says it is public (see "Tracked repositories")
- `pull_requests(id PK, user_id, repo_id, number, title, state CHECK(open|closed|merged), is_draft, confirmed, self_merged_own_repo, reached_review, opened_at, closed_at, merged_at, base_branch, pr_url, final_synced_at, ci_checked_at, body_excerpt, merged_commit, mergeable_state CHECK(clean|dirty|unknown), review_decision CHECK(approved|changes_requested|none), ci_state CHECK(passing|failing|unknown), move_state CHECK(your_move|their_move|own_repo), move_reason, move_since, UNIQUE(repo_id, number))` · indexes `(user_id, state)`, `(user_id, state, move_state)`
- `review_rounds(pr_id, round_no, requested_at, PRIMARY KEY(pr_id, round_no))`
- `pr_events(github_event_id PK, pr_id, type, actor_login, actor_is_bot, actor_association, at, review_state NULL)` — no raw payload is stored. **The key is GitHub's GraphQL node id** (owner-approved, final M2 round: the timeline read is GraphQL), except for `committed` events, which are keyed on the commit sha so a commit pushed to two PRs stays one row. `review_state` (`approved` / `changes_requested` / `commented` / `dismissed`) is stored because a review round *is* a "changes requested" pass: once the page that carried the review is gone there is nowhere else to recompute the rounds from. Owner-approved 2026-12-11 (M2 review, item 3a)
- `issues_authored(id PK, user_id, repo_id, number, state, url, created_at NULL, UNIQUE(repo_id, number))` — the member's authored public issues, written by the sync's authored-issue discovery (see Sync). `created_at` is when the member opened the issue, from GitHub's search result; it is null only for a row written before the discovery recorded dates, and such a row counts in every window
- `member_pr_state(user_id, pr_id, mode CHECK(snoozed|handled), hidden_at, snooze_until, seen_event_at, PRIMARY KEY(user_id, pr_id))` — a member's own hide state for one of their pull requests; `snooze_until` is set exactly when `mode` is `snoozed`
- `member_settings(user_id PK, variant CHECK(riso|ember|tide), mode CHECK(dark|light), updated_at, followup_days CHECK(1..90) DEFAULT 14)` — theme, mode and the follow-up reminder's patience, per member
- `join_attempts(id PK, user_id, attempted_at)` — the five-an-hour limit on joining a pod by code
- `alerts(id PK, user_id, type, pr_id NULL, dedup_key UNIQUE, message, created_at, seen_at NULL, delivery_status CHECK(not_requested|sent|failed), delivery_error NULL, delivered_discord_at NULL)` · index `(user_id, seen_at)`
- `alert_prefs(user_id PK, discord_opt_in, webhook_ciphertext, webhook_iv, key_id)`
- `spaces(id PK, name, owner_id, invite_code UNIQUE, invite_rotated_at, created_at)`
- `space_members(space_id, user_id, role CHECK(owner|member), joined_at, PRIMARY KEY(space_id, user_id))`
- `sharing_prefs(user_id, space_id, share_activity, PRIMARY KEY(user_id, space_id))`
- `leaderboard_snapshots(space_id, week, member_id, score, computed_at, frozen, PRIMARY KEY(space_id, week, member_id))`
- `space_repos(space_id, repo_id, added_by, added_at, PRIMARY KEY(space_id, repo_id))` (M4b)
- `open_issues(repo_id, number, title, labels, url, updated_at, points NULL, done_when NULL, PRIMARY KEY(repo_id, number))` (M4b) — `points` and `done_when` are the pod owner's terms for a task; a refresh upserts and leaves them alone
- `pod_issue_sync(space_id PK, refreshed_at, member_id NULL, outcome CHECK(never|ok|skipped|failed) DEFAULT never, reason NULL)` (M4b) — whose connection last refreshed the pod's open issues, and what came of it
- `rotation_members(space_id, user_id, opted_in, paused, not_now_count, window_start NULL, turns_in_window, updated_at, PRIMARY KEY(space_id, user_id))` (M4c) — a member's standing in one pod's rotation
- `rotation_turns(id PK, space_id, repo_id, user_id, state CHECK(offered|accepted|lapsed|completed), claim_id NULL, offered_at, deadline_at)` (M4c) — one offered turn. Two partial unique indexes over `state IN ('offered','accepted')` make "one open turn per repo, one per member" a fact of the database: `(space_id, repo_id)` and `(space_id, user_id)`. `completed` means the claim was merged, so the turn never lapses
- `rotation_skips(id PK, space_id, repo_id, user_id, at)` (M4c) — who skipped which repo; the repo's owner is shown a count and never a name
- `rotation_repo_settings(space_id, repo_id, turn_days CHECK(7|14|28), set_by NULL, set_at, PRIMARY KEY(space_id, repo_id))` (FEAT-CR) — a repository's turn length, set by its owner. No row means one week, so every repository that already takes turns keeps its old behaviour, and a turn already running keeps the length it was offered at
- `rotation_turn_extra(turn_id PK, space_id, accepted_at NULL, extensions_used, extension_days, quiet_noticed_at NULL)` (FEAT-CR) — what a turn carries beyond its own row: when it was accepted (the first activity it can have), how many 7-day extensions it has used, and whether the pod has already been shown that it has gone quiet
- `credit_entries(id PK, space_id, user_id, pr_id, merge_commit NULL, points, rounds, earned, reason, week, created_at, UNIQUE(space_id, pr_id))` (M8) — one entry per merged pull request per pod; `reason` is one of `earned`, `own_repo`, `self_merged`, `merger_unknown`, `repeat`, `no_points`. A balance is the sum of `earned`, and a recompute never lowers an entry's `earned`
- `claims(id PK, space_id, repo_id, issue_number, user_id, state CHECK(claimed|pr_opened|changes_requested|merged|dropped), pr_id NULL, claimed_at, updated_at)` · unique index on `(space_id, repo_id, issue_number)` WHERE state NOT IN ('merged','dropped') (M4b)
- `lessons(id PK, user_id, repo_ref_anonymised, lesson_text, created_at, opt_in, target CHECK(bundle|app), draft_body, approved_at, approved_by, publish_status CHECK(none|opened|manual|failed), upstream_pr_url)`
- `sync_cursors(user_id, phase CHECK(discover|detail|issues), cursor, updated_at, PRIMARY KEY(user_id, phase))`
- `sync_runs(id PK, user_id NULL, started_at, finished_at, status, github_calls, graphql_cost, error)` — `graphql_cost` is GitHub's own `rateLimit.cost` for the run's GraphQL calls, recorded beside the call count because a GraphQL call is one call but also spends points
- **Feature lane 2 (FEAT-2)** adds three tables. They are described here, in the data model, and their rules are in the section "Feature lane 2 (FEAT-2)" below.
- `pod_review_requests(id PK, space_id, pr_id, requester_id, note, state CHECK(open|taken|done|withdrawn|lapsed), reviewer_id NULL, requested_at, lapse_at, taken_at NULL, done_at NULL, outcome NULL, review_url NULL, closed_at NULL)` (FEAT-2) — one request by one member (`requester_id`) for a pod to review one of their own pull requests. `note` is the requester's optional note and `outcome` the reviewer's short outcome, both plain text. A partial unique index over `state IN ('open','taken')` on `(space_id, pr_id)` makes "one live request per pull request per pod" a fact of the database. `lapse_at` is `requested_at` plus seven days: an untaken request past it is shown as `lapsed` and is refused to a taker, and the stored state is settled to `lapsed` the next time anything writes to that pull request's requests in the pod. No scheduled job is involved
- `claim_terms(claim_id PK, points, done_when NULL, taken_at)` (FEAT-2) — the terms in force when the claim was made: the task's effective points (0 when it had none) and its "done when" line. One row per claim, written with the claim; the credits recompute reads it before the task's stored terms. A claim made before this table existed has no row and falls back to the stored terms
- `task_term_changes(id PK, repo_id, issue_number, user_id, points_before NULL, points_after NULL, done_when_before NULL, done_when_after NULL, changed_at)` (FEAT-2) — every change to a task's terms, with who made it, when, and what each value was before and after. It belongs to the repository's task, not to one pod: the same issue in two pods has one set of terms
- `followed_repos(id PK, user_id, repo_id, labels, added_at, status, drop_reason, dropped_at, refresh_marker, refresh_generation, complete_marker, refresh_page, refreshing, refreshed_at, outcome, reason, open_total, labels_seen, pending_labels, UNIQUE(user_id, repo_id))` (FEAT-1, D22) — one member's follow of one repository. `labels` is the member's own label filter as a JSON array, empty meaning off. `status` is `active` or `dropped`, and a dropped follow keeps `drop_reason` and `dropped_at` so the member is shown why rather than finding the repository silently gone. `refresh_marker`, `refresh_page` and `refreshing` are the resumable paging state, so one refresh that a tick cannot finish continues on the next tick instead of being thrown away, and `complete_marker` is the marker of the last COMPLETE refresh: the list reads only rows carrying it, so a half-read repository keeps showing its previous answer rather than half of a new one. `refreshed_at` and `outcome` (`never`/`ok`/`failed`) are the daily refresh's record, and `reason` is the sentence shown when it failed. `open_total` is how many unassigned open issues the last complete refresh saw. `labels_seen` is the labels defined in the repository's complete label catalogue, which is what decides whether a chosen label still exists
- `followed_issues(follow_id, number, title, labels, url, updated_at, seen_at, seen_marker, PRIMARY KEY(follow_id, seen_marker, number))` (FEAT-1, D22) — the open issues nobody is assigned to, as ONE MEMBER'S OWN REFRESH saw them. Keyed to the follow rather than to the repository on purpose: the fetch is that member's own token and their own choice of repository, one member's failed refresh must never read as another member's empty list, and unfollowing takes its rows with it. `updated_at` is the issue's own last activity from GitHub; `seen_at` is when this instance last read it; `seen_marker` names the refresh that wrote the row, so a complete refresh keeps what it saw and deletes what it did not
- `pod_channels(space_id PK, webhook_ciphertext, webhook_iv, key_id, post_rotation, post_review_asked, post_review_done, post_weekly, broken, broken_at NULL, updated_at)` (FEAT-PDC, D26) — one pod's Discord channel: the webhook sealed with `TOKEN_KEY` and the pod's id as additional data, the four switches (all on by default), and whether Discord has said the webhook is gone (`broken`, set on a 401/404; no further posts until the owner sets it up again)
- `pod_channel_posts(id PK, space_id, kind CHECK(rotation|review_asked|review_done|weekly), dedup_key UNIQUE, body, created_at, delivery_status CHECK(queued|sent|failed|stale), attempts, delivered_at NULL, delivery_error NULL, not_before NULL)` (FEAT-PDC, D26) — one queued or delivered post. Events write the row with `INSERT OR IGNORE ... SELECT ... WHERE` the pod has a channel, that kind is on and the channel is not broken; the ten-minute tick delivers it oldest first, at most two a tick. `not_before` holds a 429's `Retry-After`; `delivery_error` is a fixed code, never the webhook
- `mcp_calls(id PK, token_id FK api_tokens(id), user_id FK users(id), tool, space_id NULL, outcome CHECK(ok|refused|error), at)` (FEAT-MCP2, D18a) — one row per write tool call made through `/mcp`, so the member can see what their agent did and answers for the result (D23). Read calls are not logged. Both foreign keys mean deleting the account removes its rows at once; revoking a token keeps its log for 30 days and the nightly drops it then. `space_id` is plain text (null when the call never reached a pod) so deleting a pod does not erase the record
- **Pod Sparks (D28)** adds new tables only, listed with their keys in "Pod Sparks (D28)", "Data model" below. No existing table's definition changes.

## Sync
- **Whose connection refreshes a pod's open issues** (owner decision, 2026-12-12). The issue
  sync is the only read that belongs to a pod rather than to a member, so it needs a token that
  is not the caller's:
  - the **pod owner's** stored token, when it is valid. It asks GitHub for no permissions and
    reads public data only, so nothing private is exposed, and the cost is a few of the owner's
    read calls a day;
  - otherwise the token of the **longest-standing member of that pod** who has a valid one;
  - otherwise the pod is **skipped for the day** and the reason is recorded; the nightly run
    never fails for it, and the pod's Repos view says "Open issues could not be refreshed" with
    the reason. Find work shows the same line.
  One call per public repo per day, inside the existing budget and counted against the member
  whose token was used. `pod_issue_sync` records which member's connection did each refresh, and
  the Repos view tells pod members "refreshed with <login>'s connection". A member's token is
  never used for a pod they are not in, and never after they leave it or disconnect.
- **Chunked and resumable.** One Cron Trigger (`sync-tick`, every 10 minutes) picks the member with the oldest cursor and does one chunk. A second trigger (`nightly`, 02:00 UTC) runs the stale sweep, claim expiry and leaderboard snapshot. A third (`sparks-hourly`, five past every hour) runs Pod Sparks' own work and nothing else (D28, "Budgets"). Three of the five allowed triggers are used.
- **Discover**: GitHub search `author:<login> type:pr`, 100 per page, one call per page. New PRs are inserted `confirmed=1` only when the author id matches.
- **Detail**: for each open PR, and once for each newly finished PR, one **GraphQL** call for the timeline (review, commit, comment, close/merge/reopen/force-push/ready-for-review events) plus the PR-level facts the dashboard needs (draft, mergeable state, review decision, current `nameWithOwner`). Measured against five real PRs: 6,038 bytes and ~0.006 ms per page against REST's 95,081 bytes and ~0.034 ms for the same stored rows. A finished PR gets `final_synced_at` and is not fetched again unless discovery shows it changed. A timeline longer than 100 items pages on the GraphQL `endCursor`, and the cursor survives a run boundary.
- **Authored issues** (follow-up, owner decision on AUD-13: authored public issues count toward contribution). One search per member per sync pass: `author:<login> type:issue is:public`, newest first, one page of 100, read after discovery has seen the whole account. A *pass* is one completed detail pass, so the search runs once for each pass and a quiet tick costs one D1 read and no GitHub call. **It adds one GitHub call per pass, inside the tick's 10**, plus the one call a repository the ledger has not seen already costs when it is first resolved; it adds no other call. A member with more than 100 authored public issues has the newest 100 counted, and the cursor says so. Each issue is stored in `issues_authored` with its `created_at`, only when GitHub's author id is the member's and only when the result is an issue (a pull request in the answer is dropped). The step runs before the detail phase (which spends whatever room is left) and yields when fewer than two GitHub calls or six queries remain, so it can wait a tick but never takes the pull-request work's last call. A failed search is raised after the detail phase has had its turn, and the pass marker moves only after the rows are written, so the next tick retries it.
- **Tracked repositories** (follow-up, owner decision). A repository that turns private is dropped from every pod and flagged `is_private` (A12). It can be added back by the pod's owner once it is public again: the add runs the public check again at that moment, against GitHub with the pod's connection, and only a positive answer clears the flag and links the repository. A repository GitHub still calls private is refused (409), one it cannot find is named as missing (404), and when nothing in the pod has a usable connection to check with, the repository stays out, because a flag is never cleared on the strength of nobody having looked.
- **Discovery stays on REST**: the search endpoint is the only way to list a member's PRs in one call, and a GraphQL search page costs more points than it saves.
- **CI status** (M5): one check-runs call per open PR per day, made a few at a time on every tick (`CHECK_CALLS_PER_RUN` calls, the pull request checked longest ago first) rather than all at once at night, so 200 open PRs are covered inside the day's 144 ticks. A pull request whose call fails for its own reasons is tried again the next day. The Overview says how many are still waiting.
- **Writes** go through `db.batch()`, which counts as one query.
- **Where each stored field comes from, per event type** (measured on a real page, 2026-12-10; the shapes differ and a single-shape reader drops events): `reviewed` reads the actor from `user`, the time from `submitted_at`, and the association from the top-level `author_association`; `commented` reads `user` (falling back to `actor`), the time from `created_at`, and the top-level `author_association`; `committed` has no `id`, no `actor` and no `created_at`, so the key is `sha`, the login is empty, and the time comes from `author.date` (or `committer.date`); `closed`, `merged`, `reopened`, `head_ref_force_pushed` and `ready_for_review` read `actor`, `created_at` and, where present, top-level `author_association`.
- **State rule**: GitHub is the source of truth. A reopened PR returns to `open`, loses `final_synced_at`, and is recounted; metrics are always computed from current rows. Past-week leaderboard snapshots are frozen and never rewritten. An alert already raised is never retracted; a reopen can raise a new one.
- **Token failure**: a 401 from GitHub marks the member's token `invalid`, stops that member's sync, raises one "reconnect GitHub" alert and shows a banner. Other members are unaffected.
- **429/403 rate limit**: stop the chunk, keep the cursor, retry next tick; banner after three consecutive failed ticks.

### Sync budget
Two kinds of figure sit side by side here and must not be mixed: **GitHub calls** (outbound requests, what GitHub's rate limit and Cloudflare's subrequest limit count) and **D1 queries** (what the database limit counts). A tick is one invocation of the Worker, so every per-invocation limit applies to one tick.

**Per invocation (one tick)**

| Free-tier limit | Counts | Budget per tick | Why |
|---|---|---|---|
| 50 outbound calls | GitHub (and Discord) requests | the sync chunk makes at most **10** GitHub calls (search and timeline calls count inside the 10; a GraphQL call is one call). The check-runs sweep adds at most **3** more (`CHECK_CALLS_PER_RUN`), so a tick makes at most 13 GitHub calls, plus the Discord deliveries it owes; the followed refresh uses at most three of the ten sync calls that remain unspent | measured 2026-12-11 with GraphQL timelines: the detail phase uses 9 of 10 calls per tick and that is what stops it, so **calls bind**. CPU no longer enters the argument: a GraphQL page is ~1.2 KB and parses in ~0.006 ms |
| 50 D1 queries | queries; a `db.batch()` counts once | the sync chunk is held to **40**; the check-runs sweep adds at most **8**, measured for its worst case (three calls that each raise an alert: one read of the due pull requests, one token read, one write per call and the alert's own writes) | measured on this build: a sync tick uses 23-29 queries against its 40. The sweep's 8 is a measurement (`tests/node/fixc-ci-sweep.test.ts` counts statements the way the free tier does), so a sync tick at its ceiling plus a sweep at its worst is 48 of 50. The followed-repo refresh (FEAT-1) is held to **6** queries and runs only when the chunk and the sweep have left that much room, so the invocation stays inside 50 and defers to the next tick when it does not: `tests/node/feat1-tick-budget.test.ts` counts the whole tick and proves both halves (A38). The authored-issue step costs one D1 read on a quiet tick and about four on a search tick (the cursor read, one repository lookup per 40 names, one batch, the cursor write), inside the 40. **The whole nightly run is held to the same 50**, at 20 sharing members across 3 pods and in the worst case of everyone in every pod: `tests/node/followup-nightly-budget.test.ts` counts every query of the whole run the way the free tier does and fails above 50, and a planted defect proves it. The measured count is not quoted here, so a later change cannot leave a stale number in this document |
| 10 ms CPU | CPU time | 10 GraphQL pages ≈ 0.06 ms of parse; the M0 REST figure was 0.18-0.225 ms per 50-event page | not close to binding. Kept in the table because a future read shape (check runs, wider fields) could change it |

**Per day**

| Free-tier limit | Counts | Capacity, and the arithmetic |
|---|---|---|
| 100k requests/day | requests to the Worker, cron invocations included | 144 ticks + 1 nightly run + the members' own page loads: nowhere near it for a few dozen members |
| GitHub calls (not a Cloudflare limit; GitHub's own is 5,000 an hour per token) | calls made by ticks | 144 ticks × 10 = **1,440** sync calls a day, and 144 × 3 = **432** check-runs calls a day on top: 1,872 at most |
| D1 queries (not a daily limit; here to show the margin) | queries made by ticks | 144 ticks × 40 = **5,760** sync queries a day at the ceiling. This is where 5,760 comes from: it is a D1 figure, not a GitHub one |
| D1 rows read / written | rows | 5M read and 100k written per day: check the day's counts in the Cloudflare dashboard before and after a change that adds reads |
| 500 MB per database | storage | one database; the second upgrade trigger below watches it |

Steady state at 20 members with 10 open PRs each (projection from the budget, not a measurement): 20 search + 200 timeline calls ≈ 220 sync calls, about **22 ticks** at 10 calls a tick. The 200 check-runs calls ride along on the same ticks at 3 a tick: about **67 ticks** to cover every open PR once, inside the 144 a day. Both are well under the day's 144 ticks.

A new member with 500 PRs, **measured** on this build (2026-12-11, GraphQL timelines, 40 PRs, one repo, the 10-call / 40-query budget): 40 PRs imported in 5 ticks, **8.25 PRs per tick** in steady state, 9 GitHub calls and 28.6 D1 queries per tick. Scaling that measurement, 500 PRs is about **61 ticks, roughly 10 hours**; the dashboard shows "importing, N of M" throughout.

What binds is the **GitHub call budget**, not CPU and not D1: the detail phase is one call per PR, so a tick buys about eight PRs and the ninth is next run.

**The two upgrade triggers (D9).** Move to the $5/month Workers plan when **either** of these is true:

1. **The sync cannot keep up**: the oldest sync cursor is more than 24 hours old on three consecutive days. The dashboard and the nightly run's own record show this; it is what an undersized call budget looks like from outside.
2. **A free ceiling is near**: daily requests pass 70,000 (70% of 100,000), D1 rows written pass 70,000 in a day (70% of 100,000; added with Pod Sparks, D28, whose usage reports are the largest new writer), or the database passes 400 MB (80% of 500).

**Conflict counts are read live, never quoted.** The number of open PRs GitHub reports as conflicting changes by the hour, so no document states one. A deploy runbook that needs it reads it at deploy time: `SELECT COUNT(*) FROM pull_requests WHERE state = 'open' AND mergeable_state = 'dirty'` against the instance's own database, and compares it with GitHub's own view if it needs to be sure.

## Encryption
AES-256-GCM via WebCrypto. Key in Workers secret `TOKEN_KEY_<key_id>`; `key_id` stored beside every ciphertext so keys can rotate (new writes use the newest key; a rotation job re-encrypts old rows). Fresh random 96-bit IV for every write. The member's user id is the additional authenticated data, so a ciphertext moved to another member's row fails to decrypt. Covers GitHub tokens and Discord webhook URLs. Plain values are never logged and never returned by any route.

## Alerts (M5)
| Type | Fires when | Excludes | Dedup key |
|---|---|---|---|
| review_received | a review is submitted on the member's open PR | author's own, bots | user + PR + review event id |
| ci_failed | a check run on the PR head concludes failure | — | user + PR + head sha |
| pr_closed | PR closed without merge | closed by the author | user + PR + close event id |
| stale | open PR, no timeline event for 14 days | drafts | user + PR + ISO week |
| maintainer_commented | comment by a maintainer (see definitions) | author's own, bots | user + PR + comment event id |
| reconnect_github | token marked invalid | — | user + token created_at |
| claim_expiring / claim_released | claim has no linked PR at day 12 / day 14 | — | user + claim id + type |

Discord delivery: only if opted in. The webhook URL is accepted only if it starts with `https://discord.com/api/webhooks/`; redirects are not followed. The result is written to `delivery_status`; a failure shows in the dashboard history. Messages name the repo and PR, so a member who points the webhook at a shared channel is choosing to show that there; the settings page says so.

## Lessons upstream (M6)
`UPSTREAM_TARGETS` lists this repo only: `bundle` resolves to `contributor-standard/` and `app` to the Worker source, so both lesson kinds open a PR here (D20).

`upstream-writer` is the only module that may call a GitHub write endpoint. It refuses unless ALL hold: the lesson has `approved_at` and `approved_by` = instance owner; the lesson's target resolves to a repo in `UPSTREAM_TARGETS`; the credential is configured. It pushes branch `lessons/<id>` to the target repo and opens one PR. If the credential is absent, `publish_status = manual` and the draft is shown for manual opening. If the write fails, `publish_status = failed` with the error visible to the owner.

## Lifecycle
- **Disconnect** deletes the stored GitHub token; data stays, sync stops.
- **Delete account** removes every row holding the member's `user_id`, their sessions and tokens, their claims, and their entries in current and past leaderboard snapshots. Spaces they own pass to the longest-standing member, or are deleted if empty. Pod Sparks rows are in the same single list (D28, "Deletion").
- **Invite codes**: 128 bits of randomness, no expiry, replaced by rotate.
- **Claims**: `claimed` → `pr_opened` when the sync finds a PR by the claimant in that repo that references the issue (`#n` in the PR body) → follows the PR to `changes_requested` / `merged`. `dropped` on release, on PR closed unmerged, or automatically at 14 days with no PR.

## Desktop plugin (M7)
The plugin is one package, `desktop/` in this repository (a catalogue entry names it with `subdir: desktop`), with three parts the host's own admission check (`hermes plugins validate`) looks for: `plugin.yaml` (the manifest, with `config_schema` a **mapping** of key to spec), `desktop/plugin.js` (the panel, one built ES module) and `dashboard/` (`manifest.json` plus `plugin_api.py`, the backend half).

- **Settings are stored where Hermes stores them, and read from there.** The platform URL and the optional pod id are written by the host's settings form to `plugins.entries.ossledger.settings.<key>` in the Hermes config. The read token, declared `type: secret`, is written to the credential file under `OSSLEDGER_API_TOKEN` and never to the config. The backend half reads exactly those two places (`load_config_readonly` and `get_secret`); the renderer reads neither, and the plugin never relies on `ctx.storage` for them. A token found in the config is ignored.
- **The token never reaches the renderer.** The panel asks its own backend (`ctx.rest`: `/status`, `/needs`, `/alerts`, `/leaderboard`, all GET). The backend alone makes the three platform reads (`GET /api/v1/prs?group=needs&limit=5`, `GET /api/v1/alerts`, `GET /api/v1/spaces/<pod>/leaderboard`), with the token in the `Authorization` header, over `https://` only (plain `http://` only for a server on the same computer), following no redirect. A path outside those three is refused before any request is made. Nothing the platform said, no status code and never the token is passed back: each failure is a plain sentence.
- **Each section fails on its own.** A wrong pod id shows a sentence in the leaderboard section and leaves the other two alone.
- **Revoking the token in the platform stops the plugin at the next read.** The platform answers 401 `revoked_token`; the backend turns that into a plain "reconnect" message; nothing is cached.
- **The built panel is checked, not trusted (G4, G5):** one import-mapped module with a default export; no `fetch`, authorization header or plugin-storage read in the renderer; the backend mounts no write route and makes no non-GET request.

## Balances route (M9, D25)
`GET /api/v1/spaces/:id/balances` is this repository's whole part of the inference add-on (D25): a read-only list of a pod's balances for a service that orders a queue. It needs a `read` personal token or a session and a seat in the pod; it answers a login and a number per member, with a `generated_at` the add-on orders by when two balances tie, and nothing else: no entries, no pull requests, no titles.

**Members who do not share are not in the answer** (owner decision, 2026-12-13; D22 read strictly). A member who has not opted in to sharing with the pod, and a member who has left it, has no row on this route, as on every other shared surface: not by login, not as a count. The add-on therefore cannot order that member's turns until they opt in, and it must read a member's absence as *not eligible*, never as a zero balance: a zero is a statement about a person who shares and has earned nothing. Their credit entries stay in the ledger and come back to this route the moment they opt in; opting out is a view, not a delete.

**Pod Sparks (D28) does not change this route.** Access to the pool is decided by standing and tier, which OSSLedger works out itself and carries in a signed ticket ("Pod Sparks (D28)"); the add-on never orders by balance. The balance this route answers now includes every earning source D28 adds (merge marks, reproduction checks, mentoring, hosting) and still no multiplier and no weekly or pair cap: those apply to standing only.

## Fix-round amendments (audit of 2026-12-13)
What the fix round changed in behaviour, in the places the sections above did not yet say it. Each line names the finding it comes from.

- **Sharing is total (AUD-01, D22).** A member who is not sharing with a pod, and a member who has left it, appears in no leaderboard, rotation, credit or balance output by any route or tool: not by login, not as a count, not under a "not sharing" list. The leaderboard payload has no `not_sharing` and no count of members who are not sharing.
- **Rotation (M4c).** A member who has not opted in to sharing with the pod is never offered its turns, because a turn names its holder. "The repo's owner and maintainers" is decided from recorded write access: the repo's owner, or an association of OWNER, MEMBER or COLLABORATOR on one of its pull requests. `rotation_turns.state` is one of `offered | accepted | lapsed | completed`: `completed` means the claim was merged, so the turn never lapses and both the member and the repo are free again. An existing database needs the table recreated or the CHECK widened.
- **Pod activity.** `GET /spaces/:id/activity` takes an optional `?member=<login>`: that member's whole open list in the pod, and 404 for a login that does not share with it.
- **Credits audit.** The Pods page has a Credits audit tab, visible to the pod's owner only, backed by `GET /spaces/:id/credits/audit`.
- **Credits (M8, D24).** The repeat fold is the leaderboard's: **per member, per ISO week**, never pod-wide and never all-time. A pull request the member merged themselves earns nothing in any repository, decided from the merge event's actor; a merge with no recorded actor earns nothing and is recorded with the reason `merger_unknown`. The reasons an entry can carry are `earned`, `own_repo`, `self_merged`, `repeat`, `no_points` and `merger_unknown`. A recompute never lowers a balance an entry already earned.
- **Open-issue refresh (Sync).** A refresh **upserts**: the owner's `points` and `done_when` on a task are terms, not facts, and survive it. A fetch that fails or returns an unreliable page leaves the open set as it was and records `pod_issue_sync.outcome = failed` with the reason, which the Repos view and Find work show. `outcome` is one of `never | ok | skipped | failed`.
- **Contribution (Operational definitions).** An authored issue counts toward the `contribution` figure and nothing else: it has no merge and no reviews, so the rate columns take pull requests only. It is placed in a window by its `created_at`, and only a public repository's issues count.
- **Deleting a pod or an account removes every child row**, in one batch, whichever tables hold them (credits, rotation, issue-sync): see `src/account.ts` and the pod delete path for the list, which is kept in one place.
- **`sync_runs.user_id`** carries a member id with no foreign key (a run can outlive a deleted member's row for the audit trail). The deletion plan treats `user_id`, `member_id` and `owner_id` columns as the member's row because of it.
- **Settled by the follow-up round:** authored public issues are fetched and stored with a created date (Sync, "Authored issues"); a repository dropped for turning private can be added back by the pod's owner once it is public again (Sync, "Tracked repositories"); members who do not share are not in the balances route ("Balances route"); and the whole nightly run is held to 50 D1 queries at 20 sharing members across 3 pods by a test ("Sync budget"). `issues_authored` carries `created_at`; an existing database needs the column added.

## Feature lane 2 (FEAT-2): pod review requests and editable task terms

Built to D22 ("Pod review requests": a member can ask their pod to review a pull request before it goes upstream; the reviewer follows `oss-evidence-review`; nothing is posted to GitHub by the platform) and D24 ("Done when": a pod task can carry one line saying what finishes it, written by the repo owner before the task is claimed). The interface follows `design/reference/structure.js`: the Pods page's **Reviews** tab ("Asked of you", "You asked for", "How pod reviews work"), the "Ask my pod to review" button in the drawer, and the reviews lists on Overview.

The rows below are this feature's acceptance rows, with the test that holds each. Tests are in `tests/node/feat2-reviews.test.ts`, `tests/node/feat2-review-credits.test.ts`, `tests/node/feat2-terms.test.ts` and `tests/node/feat2-docs.test.ts`; the browser journeys are in `scripts/feat2_e2e.mjs`; planted defects are in `scripts/feat2_planted_failures.mjs`.

### Pod review requests

| Id | Must be true | Held by |
|---|---|---|
| F2-R1 | A member who shares with a pod can ask that pod to review one of their own **open, confirmed** pull requests, with an optional note of at most 500 characters. A pull request that is closed, or one the sync has not yet confirmed as theirs, is refused (409); a pull request that is not the caller's is not found (404). A member who is in the pod but does not share with it is refused (403). Nothing is sent to GitHub: the route makes no GitHub call | F2-R1 |
| F2-R2 | One live request per pull request per pod. While a request is open or taken, a second ask for the same pull request in the same pod is refused (409), and the database's partial unique index is what enforces it, not a check made first | F2-R2 |
| F2-R3 | Members who share with the pod see live requests from other members on Overview ("Reviews requested from you") and in the pod's Reviews tab ("Asked of you"), each with the pull request, who asked, when, and the note as text. A member's own requests are listed under "You asked for" for that member only | F2-R3 |
| F2-R4 | One member takes a request. The taker is recorded by one conditional write, so of two members taking at the same moment exactly one wins and the other is refused (409). The requester can never take their own request (409). A member who does not share with the pod cannot take one (403). A request past its seven days cannot be taken: it has lapsed (409) | F2-R4 |
| F2-R5 | The taker marks the request done with a short outcome (1 to 300 characters) and an optional link, which must be an `http(s)` address. Nobody else can mark it done, the requester included: their answer is "not found" | F2-R5 |
| F2-R6 | The taker can let go of a taken request. Inside its seven days it goes back to the pool for somebody else; past them it lapses | F2-R6 |
| F2-R7 | The requester can withdraw a request while it is untaken. Once it is taken it is the reviewer's to finish or let go: the requester cannot withdraw it | F2-R7 |
| F2-R8 | A request nobody takes **lapses after seven days**. The lapse is a comparison with the time stored when the request was made, not a scheduled job: the nightly run and the ten-minute tick gain no query. After a lapse, a withdrawal or a completed review, the member can ask again, and that is a new request | F2-R8 |
| F2-R9 | Leaving the pod, being removed from it, or turning sharing off ends every request of that member that is not finished (withdrawn), and lets go of any request the member is holding. Deleting the account does the same in the same transaction, then removes the member's own request rows | F2-R9 |
| F2-R10 | **Credit.** A completed pod review asked for through the platform earns its reviewer credit in that pod, as D23 and D24 allow: it can only add to the balance, it is never earned for the reviewer's own request, and it is earned once per request. The points are a fixed number, `REVIEW_POINTS` (3 until the owner sets another). A second review by the same reviewer of the same pull request in the same pod is listed and earns nothing. The reviewer's balance, their own entries, the pod's totals, the owner's audit view and the balances route all include these credits | F2-R10 |
| F2-R11 | **Alerts.** The requester is told when the request is taken and when it is done, through the existing alerts: a row on the Alerts page, and a Discord message when the requester has opted in. The taker is told nothing, and nobody else is told anything | F2-R11 |
| F2-R12 | **Scope.** A caller who is not in the pod gets 404 from every review route. A member sees their own requests and the live requests of members who share with the pod: a member who does not share, or has left, appears in no list by name | F2-R12 |
| F2-R13 | **Deletion.** Deleting a pod removes its requests; deleting an account follows F2-R9. Both happen in the transaction that removes the pod or the account (A15) | F2-R13 |
| F2-R14 | **A completed review is the reviewer's rotation turn (D23).** When the member who holds a rotation turn for the repository — `offered` or `accepted` — finishes a pod review of a pull request in that repository, the turn becomes `completed`, once, as the claim's own state does for a merge. The member and the repository are then free to be served again, and the fairness window counts the turn. A turn for another repository, or another member's turn, is untouched | F2-R14 |

### Editable task terms

| Id | Must be true | Held by |
|---|---|---|
| F2-T1 | **Only the repository's owner sets the terms**, and only while they are a member of the pod the change is made through. Points are a whole number from 1 to 10, or none (which clears the owner's number so the label map applies). "Done when" is one line of at most 240 characters, or none. Any other member of the pod is refused (403); a caller outside the pod gets 404 | F2-T1 |
| F2-T2 | **Frozen once claimed.** While any live claim exists on the issue, in any pod, the terms cannot change (409) and the page says why. The refusal and the write are one conditional statement, so a change and a claim made at the same moment cannot both win | F2-T2 |
| F2-T3 | **Every change is recorded**: who made it, when, and what the points and "done when" were before and after. A change that sets the same values again records nothing | F2-T3 |
| F2-T4 | **Shown on Find work and in Pods.** Every task shows its points, where they come from (the owner's number, a mapped label, or none) and its "done when" line, on Find work and in the pod's Claimed work tab. A claimed task shows the terms frozen for that claim. Notes, lines and titles written by members are always rendered as text | F2-T4 |
| F2-T5 | **Frozen for that claim.** A claim records the terms in force when it was made. While the claim is live the task shows those terms; once the claim has ended the owner can set new ones | F2-T5 |
| F2-T6 | **Credits use the terms in force at claim time.** A change made after a claim (so, after that claim ended and the issue was claimed again) never reprices the earlier claim's credit. A claim made before this rule existed has no recorded terms and uses the task's stored terms, as before | F2-T6 |

### What this lane adds to the rest of the spec

- **Credits (M8, D24)** gains one way to earn: F2-R10. A review credit is not a row in `credit_entries`. It is read from `pod_review_requests`, where the finished request itself is the record (who asked, who reviewed, when it was finished, the outcome and the link), so a balance is still the sum of listed entries and a second run cannot count a request twice. In the member's entries it is marked as a review, with the reviewed pull request and no rounds.
- **Alerts (M5)** gains two types, `review_taken` and `review_done`, both for the requester, with the dedup key user + request id + type. They share one filter kind on the Alerts page, "Pod review".
- **Sync budget**: nothing changes. Review requests and task terms are written by members' own actions, the seven-day lapse is a comparison, and review credits are read from the requests table. The nightly run and the tick make no new query, no GitHub call is made, and `tests/node/followup-nightly-budget.test.ts` still holds the whole nightly run to 50 queries.
- **Rotation (M4c, D23)**: a completed pod review is the reviewer's rotation turn for that repository, row F2-R14.

## Followed repos with label filters (FEAT-1, D22)
A member follows public repositories of their own choosing, separate from any pod's repository
list. Following is **private to the member**: `followed_repos` and `followed_issues` are the
caller's own rows, every route that reads or writes them is scoped to `ctx.member`, and nothing
about a followed repository appears on a pod page - not its issues, not a count, not who follows
it. A test drives each pod read with a followed repository present and asserts it changes
nothing (A37).

- **Follow and unfollow** are on Find work and on Settings. A repository is resolved against
  GitHub with the member's OWN token at the moment it is followed: what GitHub does not have
  answers 404, what it reports as private is refused (409), and a name that is not
  `owner/name` is refused before any call (400). The `repos` row is created if the instance has
  not seen the repository. Following the same repository twice is not an error: it answers with
  the existing follow (and revives one that was dropped, once GitHub answers that it is public).
- **What Find work lists** from a followed repository is its open issues **that nobody is
  assigned to**. An issue with an assignee is not listed, because somebody is already on it,
  and a pull request in GitHub's issue results is never an issue. The page shows one total and
  a per-repository breakdown.
- **The label filter** is per followed repository and off by default (`labels = []`). When it
  is on, an issue matches if it carries **any one** of the chosen labels (compared without case).
  A filtered row always shows **both** numbers - "N match, of M open" - so a filter cannot hide
  how much it is hiding; without a filter the row shows its open count alone. A chosen label
  that the last complete refresh did not find in the repository's label catalogue is
  **flagged** as renamed or removed (`label_missing`) and is never reported as "0 match":
  `labels_seen` is that evidence, and `pending_labels` keeps a fresh catalogue separate until publish so a label that
  has gone cannot linger.
- **A repository that turns private or disappears** is dropped with a visible reason, which is
  A12's rule applied to a member's own list: a 404 or 403 from GitHub marks the follow
  `dropped`, records the reason and the time, deletes the issues cached for it, and the page
  shows "Dropped: …" instead of quietly losing the row. It is not fetched again; following it
  again revives the row.
- **Refresh** is once a day per followed repository (24 hours, measured from `refreshed_at`), on
  the member's own token, **paged fully**, and spread across the ten-minute sync ticks: at most
  `FOLLOWED_CALLS_PER_TICK` (3) GitHub calls a tick, continuing from `refresh_page`, so a
  repository with thousands of open issues is read over several ticks instead of all at once.
  It runs in the tick and never in the nightly run, so the nightly's 50-query ceiling does not
  move; the tick runs it only when its sync chunk has left the room (A38, and "Sync budget").
  A follow that has never been refreshed sorts first, and following a repository takes its
  first look immediately in that request (bounded to `FOLLOWED_CALLS_ON_FOLLOW` calls), so a
  member is not left looking at an empty list until the next tick.
- **A failed fetch is shown as failed, never as an empty list.** A 5xx, a rate limit or a
  network failure leaves the stored issues exactly as they were, sets `outcome = failed` and
  the reason, and the page says the repository could not be refreshed. An empty list means
  GitHub answered and the repository has no open unassigned issues.
- **Every read is counted.** The calls are made through the same `src/github.ts` client as the
  rest of the product, so they are counted against the caller's own token, and the tick's call
  ceiling is stated in "Sync budget".

Refresh writes compare `refresh_generation` within the page transaction so an overlapping refresh cannot discard the published snapshot.

## Feature lane T (FEAT-T): the guided tour and the Tide theme picker

Two owner items (2026-12-13): the Theme picker in Settings does not fit in Tide, and there is no guided tour. The design and wording rules are D21/D22 and `design/README.md`; the picker's own rules are `public/app.css` (`.themes`, `button.theme`, `.sw-*`), and each theme's shared button rule is its own file. The tour is client-side only: no route, no table, no new dependency and no request leaves the origin.

The rows below are this round's acceptance rows, written **before** any code. Tests are in `tests/node/featt-tour.test.ts`; the browser journeys are in `scripts/featt_e2e.mjs`; planted defects are in `scripts/featt_planted_failures.mjs`.

| Id | Must be true | Held by |
|---|---|---|
| FT-R1 | **The picker fits, in every look (T1).** In Riso, Ember and Tide, light and dark, at 1440, 1280 and 390 wide: each of the three theme choices lies entirely inside the Appearance card; the three share equal widths and equal gaps (a single column at 390, equal widths and equal gaps there too); every part of a choice's content (swatch, name, description) lies inside the choice's own box with clearance on all four sides and inside the choice's rounded corners; and neither a choice, the choices container nor the card overflows horizontally or vertically. A theme's shared button rule does not draw a choice tile: the picker's rule wins in every theme, so a new theme cannot silently break it | `scripts/featt_e2e.mjs` "the theme picker fits"; plant `picker-pill` |
| FT-R2 | **The picker reads as a picker in Tide (T1).** Tide draws the three choices as raised tiles on an inset tray using its own tokens (`--r`, `--line`, `--panel`, `--shadow`, `--accent`), and the chosen one is marked with the accent. No other page's design changes, and the picker's own layout is the same in the other two themes | `scripts/featt_e2e.mjs`, screenshots taken by the browser run |
| FT-R3 | **A guided tour exists, skippable and repeatable (T2).** A walkthrough of about eight steps in plain words; every step has Back, Next and "Skip tour"; Esc skips it; it can be taken again at any time from "Take the tour" in Settings and from the side menu | `scripts/featt_e2e.mjs` tour journey; `tests/node/featt-tour.test.ts` |
| FT-R4 | **Starts once, by itself (T2).** It starts by itself the first time a member lands on Overview after signing in. After it is finished or skipped it never starts by itself again on that device. The fact that it was seen is kept in `localStorage` under one key, is not sent anywhere, and deleting the account clears it on that device | `tourSeen`/`shouldAutoStart` tests; browser: "auto-start once", "Skip on step 1 and no re-start on reload"; plant `tour-restarts-after-skip` |
| FT-R5 | **Every step's shape (T2).** Each step says, in at most two short sentences, what the thing is and what the member does with it, and offers one "try it" action where a real action exists. It explains every app word it uses the first time that word appears, in plain words (pod, claim, rotation, alerts, token), and it uses no internal term the interface does not show. Each step shows "Step N of M" and a progress bar | `tests/node/featt-tour.test.ts` (walks the steps in order); plant `tour-word-before-explained` |
| FT-R6 | **Steps, pages and fallbacks (T2).** Step 0 says what OSSLedger is for and the payoff. Steps 1-7 cover Overview, a pull request row, Find work, Pods, Alerts, Settings and Done, in that order; each highlights the real element on the real page and moves to that page when it is not the current one. A step whose element is absent says what that page is for and how to start, highlights the page's own header instead, and never highlights nothing or breaks | `tests/node/featt-tour.test.ts` (step → page); browser: no-pods and no-pull-requests fallbacks; plant `tour-wrong-page` |
| FT-R7 | **Controls and focus (T2).** Focus moves into the tour when it opens and Tab/Shift+Tab stay inside it; when it closes by Finish, Skip or Esc, focus returns to the element that had it. The tour is `role="dialog"` with `aria-modal="true"`, a label and the step count | browser tour journey; plant `tour-focus-lost` |
| FT-R8 | **No new dependency (T2).** The tour is built in-house: no library, no external script, no stylesheet and no request of any kind; it uses the existing tokens, so it works in all three themes and both modes. Nothing server-side is added for it: no table, no route, no cron | `scripts/m2u-client.test.ts` (off-origin and markup scan), browser audit; `tests/node/featt-tour.test.ts` |
| FT-R9 | **A phone width and reduced motion (T2).** At 390 wide the tour box sits at the bottom of the screen and never covers the highlighted element; the page is scrolled so the highlight stays above the box. `prefers-reduced-motion: reduce` leaves a still highlight and no transitions | browser tour journey at 390; `scripts/featt_e2e.mjs` reduced-motion check |

## Feature lane T2 (FEAT-T2): everything findable, everything explained

Owner feedback (2026-12-13): the default should be Riso dark; the tour does not cover all the core features (lessons, credits, rotation) and step 6 is glitchy; and rotation, credits and peer reviews cannot be reached from the dashboard at all. The root cause of the last one is recorded: the menu hid Pods until the member was in one (the M4 "no dead button" rule), so the four pod features lived only as tabs nobody without a pod could open. The owner overrules M4: discoverability wins (`docs/decisions.md`, D21's dated lines).

The rows below are this round's acceptance rows, written **before** any code. They add no route, no table and no server behaviour: the How it works page and the pod explainer cards are static, built from the numbers the server already uses. Tests are in `tests/node/featt2-*.test.ts` and `tests/node/featt-tour.test.ts`; the browser journey is `scripts/featt2_e2e.mjs` (plus `scripts/featt_e2e.mjs` for the tour's own controls); planted defects are in `scripts/featt2_planted_failures.mjs`.

| Id | Must be true | Held by |
|---|---|---|
| T2-R1 | **Riso dark is the default look (T2-1).** A device with no stored choice and no account choice paints Riso in dark mode, signed in or signed out. A stored choice still wins, and choosing Ember or Tide with no stored mode keeps each theme's own default (both dark). The word "light" no longer appears anywhere as a default | `tests/node/featt2-default-look.test.ts`; browser: "Riso dark on a clean device"; plant `default-riso-light` |
| T2-R2 | **Pods is always in the menu, and the pod features are visible without a pod (T2-2).** Pods sits in the menu after Find work for every member. A member with no pod lands on a Pods page that explains, in plain words and one card each, what a Leaderboard, a Rotation, Peer reviews and Credits give them, each with a static example labelled "Example" that is never presented as real data; the create-or-join controls follow below. Nothing on that page asks the reader to imagine a tab they cannot open | `tests/node/featt2-pods-explained.test.ts`; browser: "Pods in the menu with no pod", "the four explainer cards"; plant `pods-hidden-again` |
| T2-R3 | **Every pod tab is reachable and says what it is (T2-3).** A member in a pod sees every tab in the strip - Activity, Metrics, Leaderboard, Rotation, Reviews, Credits, Members - with no tab hidden behind a role; owner-only controls stay inside their tab. Each tab opens with one sentence saying what it is. Overview shows a compact "Your pod" card that links straight to the reviews requested from you, your rotation turn and your credit balance; a member with no pod gets the same card pointing at the Pods page | `tests/node/featt2-pods-explained.test.ts`; browser: "every pod tab reachable" |
| T2-R4 | **A How it works page, reachable from three places (T2-3).** A menu entry "How it works" beside Settings, a link beside "Take the tour" in Settings, and the tour's last step all open it. It carries the thirteen sections in the owner's order (pull requests, sync and stats, find work and claims, repos you follow, pods, leaderboard, rotation, peer reviews, credits, lessons, alerts and Discord, your agent, privacy and deleting your data), each two to five short sentences with a link to the real page. **Every number on it is read from the constants the server uses** - no number is typed into the copy - and a test fails if any value differs from the server's own constant or if any copy string contains a digit | `tests/node/featt2-how-it-works.test.ts`; browser: "How it works from the menu, the tour and Settings"; plant `how-number-drifts` |
| T2-R5 | **The tour covers the whole app (T2-4).** Seventeen steps in the owner's order - welcome, Overview, a pull request row, Stats, Find work and claims, repos you follow, pods, leaderboard, rotation, peer reviews, credits, lessons, alerts and Discord, Settings, your agent, How it works, done. Every round-T rule still holds: two short sentences at most, each app word explained the first time it appears on both the normal and the brand-new-member path, one try-it where a real action exists, Step N of M with a progress bar, Back/Next/Skip/Esc, a focus trap and return, auto-start once, retake from Settings, the side menu and How it works | `tests/node/featt-tour.test.ts`; `scripts/featt2_e2e.mjs` (a screenshot of every step on the new-member path) |
| T2-R6 | **Every step has a fallback, and a try-it only where the control can act (T2-4).** Every step carries fallback wording, and a step whose own element is missing highlights the page's own header - or, for the pod steps, the explainer card for that feature. A try-it is shown only when the control it names is on the page **and is not disabled**, so a step never invites a click that cannot do anything: the step-6 defect was "Click Mark all as read to clear the list" over an empty, disabled list. A test asserts every step has a fallback; a test asserts no step's try-it can be offered without its control; the browser run asserts, on the new-member path, that no shown try-it names an absent or disabled control | `tests/node/featt-tour.test.ts`; browser: "no try-it names a control that cannot act"; plants `step-without-fallback`, `tryit-without-control`, `step6-disabled-invite` |
| T2-R7 | **Plain English throughout (T2-5).** Every new string (tour, How it works, pod explainer cards) is short words, active voice and no jargon: no internal name (a D-number, a table name, "tick", "plant"), and the banned-terms list is extended to hold anything this round would otherwise leak | `tests/node/featt2-wording.test.ts`; `tests/node/featt-tour.test.ts` (banned terms) |

## Feature lane R (FEAT-R): the peer-review screen and nested menu

Owner decisions and words (2026-12-14, `docs/decisions.md` D21 and D22 read together): the Reviews tab
is rebuilt to the approved round-2 design, the side menu gains nested listings, and eight additions
agreed on the final pass are built. The approved design is the round-2 mock-up, built on this app's
own stylesheet, themes and effects; round 1 (a, b, c) was rejected and nothing is borrowed from it. Everything the tab adds is
client-side or read from the reviews route: no new table, no new route, no request leaves the origin,
and nothing here posts to GitHub.

The rows below are this round's acceptance rows, written **before** any code, with the test that
holds each. Tests are in `tests/node/featr-screen.test.ts`, `tests/node/featr-route.test.ts` and
`tests/node/featr-menu.test.ts`; the browser journeys are in `scripts/featr_e2e.mjs`; planted defects
are in `scripts/featr_planted_failures.mjs`.

| Id | Must be true | Held by |
|---|---|---|
| FR-R1 | **Two surfaces only (R1).** The Reviews tab is an "At a glance" card and one sectioned list, and nothing else: no third card on the tab. At a glance has four parts side by side with hairline dividers, 2x2 under 1180px and one column under 600px: *Right now* (the waiting count, a stack bar and a legend by state - Waiting, In review, Reviewed, Closed); *Reviews finished per week* (seven weeks, the pod's total with the viewer's share marked); *Open requests by project* (one row per pod repository, always present and dimmed at zero); *You* (review credits with a weekly spark, reviews you finished, on your desk now, the typical wait for a reviewer, and a link to the Credits tab). The list is a toolbar, sections with counts, and rows; clicking a row opens it in place with its story, the note, the reviewer's outcome and the remaining actions | `scripts/featr_e2e.mjs` "two surfaces", "the four parts of At a glance"; `tests/node/featr-screen.test.ts` |
| FR-R2 | **At a glance is built once and updated in place (R1, the owner's bug).** A filter, sort, group, search, row open or section fold never rebuilds the card and never replays a fill animation; an action that changes a number (take, finish, let go, take back, ask) moves the bar to its new size by transition. The card's own entrance plays once per page visit | `scripts/featr_e2e.mjs` "nothing replays on a click"; plant `glance-rebuilds` |
| FR-R3 | **The list's controls (R1).** A toolbar with Project, Show (Everything, Needs me, Up for grabs, My requests), Group by (Status, Project) and Sort (Most urgent, Newest); a Search box (pull request, title or person); and "Ask for a review". Every dropdown works with the mouse and the keyboard - ArrowDown opens, arrows move, Enter picks, Escape closes and returns focus - and stays on screen at 390 wide. Active filters show as removable chips | `scripts/featr_e2e.mjs` "every dropdown by mouse and keyboard", "no sideways overflow with a dropdown open"; plant `dropdown-no-keyboard` |
| FR-R4 | **Sections and rows (R1).** Sections carry a count: *Needs you* (yours to finish first, then requests nobody has taken), *Your requests* (waiting or in review), *Elsewhere in the pod* (someone else reviewing), and *Finished and closed*, folded by default (the viewer's own requests that finished, expired or were taken back, plus reviews the viewer finished for others). Group by Project replaces them with one section per repository. A row shows the project's colour as its left edge plus the project's name, the number and the title; who asked, with an avatar and a name; a status label in words beside its colour (Waiting, You're on it, In review by X, Done, Expired, Taken back); the time left as a draining bar and text, and also for a review in progress, because the seven days run from the ask; and the common action for that row | `scripts/featr_e2e.mjs` "the four sections", "group by project", "a row's own parts"; `tests/node/featr-screen.test.ts` |
| FR-R5 | **One colour per project (R1).** A fixed palette per theme and mode, assigned by the repository's position in the pod's repository list, so one project has one colour in the chart, the dropdown, the section head and every row. The legend entries and project rows are filters (they set Show or Project) drawn as part of the chart, not as buttons, in every theme | `scripts/featr_e2e.mjs` "one colour per project, everywhere"; plant `row-without-project-colour` |
| FR-R6 | **Several pods (item 1).** The Reviews tab says which pod it is showing, and offers a pod switcher when the member is in more than one. Choosing a pod lands on that pod's Reviews tab | `scripts/featr_e2e.mjs` "the pod switcher"; `tests/node/featr-screen.test.ts` |
| FR-R7 | **Not sharing (item 2).** A member who does not share with the pod sees a banner saying reviews need sharing, with a button that turns sharing on through the existing route after a one-line confirmation. Until they share, nothing else on the tab is offered; the server still refuses (F2-R1, F2-R4) | `scripts/featr_e2e.mjs` "the not-sharing banner"; plant `not-sharing-banner-missing` |
| FR-R8 | **Open the pull request in the app (item 3).** The viewer's own pull request opens in this app's drawer, and another member's opens on GitHub, because the drawer answers 404 for it by design | `scripts/featr_e2e.mjs` "my own pull request opens here, another member's on GitHub" |
| FR-R9 | **Remember my view (item 4).** Project, Show, Group by, Sort and the folded sections are remembered per pod on this device, under one `localStorage` key; the search box is not remembered. What is remembered is read back on the next visit | `scripts/featr_e2e.mjs` "the view comes back"; `tests/node/featr-screen.test.ts` |
| FR-R10 | **Loading and failure (item 5).** The tab shows a loading state while it reads, and a plain failure note with a Retry button when the read fails. A failure is never drawn as an empty list | `scripts/featr_e2e.mjs` "loading, then a failure with Retry"; plant `failed-read-empty` |
| FR-R11 | **Nested side menu (R2).** Selecting Pods shows, indented beneath it, each pod the member is in; the current pod is open and lists its seven pages (Activity, Metrics, Leaderboard, Rotation, Reviews, Credits, Members) with the current one marked; the Pods entry folds and unfolds the list, and each pod folds on its own. Pull requests gets the same treatment for its five tabs (Needs you, Waiting on maintainers, In your own repos, Finished, Hidden). The nested list survives every menu redraw, including the Light button's. On a phone it stays folded, because the page's own tab strip is right under the title. With no pod, Pods behaves as today and shows no nested list | `scripts/featr_e2e.mjs` "the nested menu", "the nested list after a redraw", "folded on a phone"; plant `nested-list-lost` |
| FR-R12 | **The route's data (item 7).** `GET /api/v1/spaces/:id/reviews` also answers: counts by state for the pod; reviews finished per week for the last seven weeks, the pod's total and the viewer's own; the typical wait (the median hours from ask to take over the last 90 days, null when there is nothing); the viewer's recent finished reviews as reviewer, newest 20; and the viewer's open, confirmed pull requests that can be asked about, each marked when it already has a live request in this pod. The scope rules are today's (F2-R12): a member who does not share is off every count and every list, and sees no other member's row. The nightly run and the ten-minute tick gain no query, and the route's query count is pinned by a test | `tests/node/featr-route.test.ts`; `scripts/featr_e2e.mjs` "the figures the screen draws" |
| FR-R13 | **Markers follow their item (item 8).** The menu and tab markers are re-placed when the current item's size changes, app-wide, so a marker is on its item after the theme's fonts arrive rather than 21px off it | `scripts/featr_e2e.mjs` "the marker sits on its item, in every theme"; plant `marker-before-fonts` |
| FR-R14 | **Motion, per theme (R1).** Rows move to their new place (FLIP) when filters or actions move them; charts fill once on arrival; dropdowns pop; a finished review lands the "Reviewed · +N" stamp and the credits count up; the waiting dot pulses. All of it is off under `prefers-reduced-motion`, and no entrance animation replays on a redraw | `scripts/featr_e2e.mjs` "reduced motion", "rows move to their new place"; `tests/node/featr-screen.test.ts` |
| FR-R15 | **The words (R1).** The finish form says it earns the review credits, counts as the reviewer's rotation turn for that repository (F2-R14) and tells the requester. Every number on the screen comes from the server's constants - the lapse days and the review credits - and never from a figure typed into the copy. No internal name is shown: not `oss-evidence-review`, and not "the Standard" without saying what it is | `tests/node/featr-screen.test.ts`; plant `credits-typed-into-copy` |
| FR-R16 | **Tour and How it works (item 6).** The tour's peer-review step points at the new screen, with its fallback for a member with no pod or no reviews; the menu step (the Pods step) says the menu's Pods entry opens into the pod's pages; and How it works describes the new screen's behaviour - asking again after a request lapses or is taken back, the time left on a review in progress, and a finished review counting as the rotation turn. The first-unexplained-word check walks both the normal and the brand-new-member path as before | `tests/node/featt-tour.test.ts`; `tests/node/featt2-how-it-works.test.ts`; `scripts/featr_e2e.mjs` "the tour's peer-review step" |

**What this lane changes elsewhere.** `public/app/pages/pods.js` (the Reviews tab and its finish
form), `public/app/chrome.js` (the nested menu), `public/app/effects.js` (the marker follows its
item), `public/app/app.css` and the theme files (styles, theme tokens only), `src/reviews.ts` (the
read's new figures, in the same scope rules), the tour and How it works copy, and the four older
browser runs where they asserted the old Reviews markup.

## Feature lane CR (FEAT-CR): the Credits and Rotation tabs

Owner decisions and words (2026-12-14, `docs/decisions.md` D23, D23a and D24 read together). The
owner's brief: *"We don't capture or explain how the credit system works anywhere, and show any
visuals of when and who has it active, or a queue system for it."* Credits are the owner's mix of
round 1: *"the Credits earned in Rocket Pod from C, the open statement should show the full statement
from Option A, and each of the 3 main components from B... what I want shown clearly, in order: 1.
your credit balance + expandable view of what never counts / how it's worked out, 2. pod standings,
3. expandable detailed statement, and a week by week history view."* Rotation is C with a rebuilt
"Who's next" that handles long projects, and offers that go out automatically each night: *"yes I am
happy with both."*

The approved designs are the Credits D and Rotation D mock-ups, built on this app's own stylesheet,
themes and effects. Round 1 (Credits A/B/C, Rotation A/B/C) was not approved; D is assembled from
their parts and nothing else is borrowed from them.

**The credit rules do not change in this round (D24).** This lane only shows them. Every FEAT-2,
FEAT-R and M8 row still holds, unchanged, and none of their tests is weakened.

**Database rule (binding).** The deploy re-runs `schema.sql` against the live D1 on every deploy and
it only uses `CREATE ... IF NOT EXISTS`, so this lane adds no `ALTER TABLE` and changes no existing
table's definition: what is new lives in new tables keyed to the existing rows (CR-20 proves it).

| Id | Must be true | Held by |
|---|---|---|
| CR-1 | **The Credits tab is four sections, in this order, and nothing else:** 1. Your credits; 2. Where the pod stands; 3. Your full statement; 4. Week by week | `scripts/featcr_e2e.mjs` "four sections in the owner's order"; `tests/node/featcr-screen.test.ts` |
| CR-2 | **Your credits.** The balance (counted up on arrival, never a jump), "+N this week" (or that nothing came in), the rank among members who share, "Where yours came from" split into tasks / pod reviews / rotation turns with numbers and bars, a "See your full statement" button that unfolds section 3 in place and scrolls to it, and two fold-outs closed by default: *How each credit is worked out* (the rule as a formula strip, the three ways to earn, and one of the viewer's own entries worked through - its sum written in words first, then points / review rounds / result) and *What never counts* (each reason in one short plain sentence) | `scripts/featcr_e2e.mjs` "balance, rank and the split", "both fold-outs", "the worked example"; `tests/node/featcr-screen.test.ts` |
| CR-3 | **Where the pod stands.** The pod's total, a stack bar and legend by source (tasks, reviews, rotation turns) with numbers, then member-by-member stacked bars with the viewer marked. Only members who share appear, and the count of those who do not is stated as a count, exactly as the mock does | `scripts/featcr_e2e.mjs` "where the pod stands"; `tests/node/featcr-route.test.ts` "a member who does not share is in no pod total" |
| CR-4 | **Your full statement, folded by default.** Its header says "N entries · balance · M didn't count". Open: Show (All, Counted, Didn't count) and From (Anywhere, Tasks, Reviews, Rotation) filters; entries grouped by month; each row carries the project colour edge, the date, the repository and number, a kind tag, the title, the working ("5 pts − 1 round") and the result once; a zero entry says why in one short sentence; a row opens in place with how it reached the viewer, points, rounds, the recorded date and a link to the pull request | `scripts/featcr_e2e.mjs` "the statement is folded by default", "both filters", "a row opens in place"; plant `statement-open-by-default` |
| CR-5 | **Week by week.** Eight weeks as bars, a zero week drawn as an outlined stub, picking a week lists that week's entries with their sums, and the caption says plainly whether the eight weeks add up to the balance | `scripts/featcr_e2e.mjs` "week by week"; `tests/node/featcr-route.test.ts` "eight weeks, oldest first" |
| CR-6 | **Every number comes from the server.** The points range, the review points, the never-counts reasons and their wording are served from one place; the copy types no number, and no internal name (a D-number, a row id, an audit code) appears in any user-facing text on either tab. Project colours are the FEAT-R palette | `tests/node/featcr-screen.test.ts`; plant `number-typed-into-copy` |
| CR-7 | **The credits route carries what the screen needs, in its existing scope.** The viewer's entries with their stored reason and week, and a kind (task / review / rotation turn) derived in the query, never in the browser; their totals by source; credits per week for the last eight weeks; the pod's totals by source and per member by source, over members who share only. A member sees no other member's entries at any point. The nightly run and the ten-minute tick are unchanged. The query count is measured and pinned | `tests/node/featcr-route.test.ts` "a kind for each source", "the query count", "a member who does not share sees no other member's figures" |
| CR-8 | **Nothing replays on a click.** Folding, filtering, opening an entry and picking a week replace only the part that changed; the pod card and the week chart are built once per visit and never rebuilt | `scripts/featcr_e2e.mjs` "nothing replays on a click"; plant `credits-tab-rebuilt-on-filter` |
| CR-9 | **The Rotation tab, in this order:** your standing (in / paused / out, turns in the window, "not now" passes left as pips, Pause / Resume / Leave / Join, and the repositories you skipped with Rejoin); your turn when you hold one (offered: Take it, Not now (N left), Skip this repo, and a countdown ring whose number and caption always agree and run over the turn's own length; taken: the issue link); Who's next; Turns in progress; Recently and, for a repository's owner, Your repos in the rotation side by side; and a "How the rotation decides" fold-out | `scripts/featcr_e2e.mjs` "the rotation page in order", "take, not now, skip, rejoin, pause, resume" |
| CR-10 | **Who's next is a forecast, computed on the server by the rule the server uses to offer.** The next six offers in order, each with when (Tonight plus its date at 02:00 UTC, or a later date "02:00 UTC at the latest"), the repository with its turn-length tag, the person (the largest thing in the row), why that person (fewest turns with the count; same turns, waited longer; or only one free, naming who is out and why - it's your repo / X's repo, X skipped it, X paused, X on a turn: names, never a count), after what, and "If X passes: Y". A repository nobody can take tonight is listed under "Can't be offered tonight" with when and to whom it is expected to go, or that nobody in the pod can take it. A plain note says when long turns and pauses shrink the queue. **Binding:** on seeded pods the forecast's first entry is exactly the turn the offer function would create now, and after offering it the next forecast's first entry matches the second - across at least five situations including a blocked repository passed over, a tie, a paused member, a repository's owner, and a long turn | `tests/node/featcr-forecast.test.ts`; plant `forecast-differs-from-offer` |
| CR-11 | **A List / Calendar switch.** The calendar shows each member's next five weeks and one week back, with turns now solid, offered-and-deciding striped, forecast dashed, a Today line that never cuts a label, a mark on a bar that started before the window, and Paused as a chip | `scripts/featcr_e2e.mjs` "list and calendar", "the Today line cuts no label" |
| CR-12 | **Offers are automatic.** The nightly run (02:00 UTC) offers one turn per free repository in every pod that has one and an able member (D23a), each to a different able member - a member holds one open turn at a time - by the same function, after lapses and completions are processed. "Offer now" stays on the first forecast row, for any member, through the existing route, and sends tonight's offer early. The nightly run's D1 calls are measured with a 20-member pod and pinned inside the existing budget | `tests/node/featcr-nightly.test.ts` "a pod with a free repo", "a pod with nothing free", "a pod where everyone is paused", "the call count with 20 members" |
| CR-13 | **Turn length per repository.** The repository's owner (by GitHub login), the pod member who added it to the pod, or the pod's owner sets 1, 2 or 4 weeks (default 1) under "Your repos in the rotation" - the second and third so an organisation-owned repository (whose owner name is no member's login) can be set; it applies to turns offered after the change, and a turn already running keeps its deadline. The server refuses everyone else | `tests/node/featcr-turnlength.test.ts`; plant `non-owner-sets-turn-length` |
| CR-14 | **Extensions.** The member holding an accepted turn extends it by 7 days, at most twice, and only while it has a pull request linked to its claim (a draft counts). The server refuses otherwise, in plain words, and the row shows "Extended n of 2" | `tests/node/featcr-extend.test.ts`; plant `extension-without-pull-request` |
| CR-15 | **Gone quiet.** A turn's last activity is the newest of its accepted time and the last update already stored for its linked pull request (no new GitHub call). An accepted turn with no activity for 7 days shows "Quiet for N days" to the pod; at 14 days the nightly run returns it to the queue exactly like a lapse - neither a skip nor a contribution, the repository keeping its place | `tests/node/featcr-quiet.test.ts`; plant `quiet-turn-not-returned` |
| CR-16 | **Turns in progress.** One row per open turn: the project edge, repository, person, state (Deciding / Working on it), issue, a track over the turn's full span with a tick per week and the extension weeks marked, "Day x of y · ends <date>", "Extended n of 2", the pull request (draft / open) or "No pull request yet", and the activity line. The viewer's own taken turn offers Extend, disabled with its reason until a pull request exists. The mock's "milestones" line has no source in this data model, so it is left out and the report says so | `scripts/featcr_e2e.mjs` "turns in progress", "extend twice, then refused"; `tests/node/featcr-screen.test.ts` |
| CR-17 | **Nothing replays on a rotation action.** Taking, passing, skipping, extending, pausing, offering and changing a turn length update in place; the forecast list / calendar switch swaps only that card | `scripts/featcr_e2e.mjs` "nothing replays on an action"; plant `rotation-bars-replayed` |
| CR-18 | **Tour and How it works.** The credits step and the rotation step describe the new screens (nightly offers, turn lengths, extensions, the forecast) with their fallbacks for a member with no pod and for one with nothing yet, and the firstUnexplainedWord check walks both paths as before | `tests/node/featcr-screen.test.ts`; `scripts/featt2_e2e.mjs` |
| CR-19 | **Empty, loading and failure.** Both tabs draw the mock's "Brand-new pod" empty states, say they are loading, and on a failed read say so with Retry - never an empty list for a failed read | `scripts/featcr_e2e.mjs` "empty pod", "a failed read says so and retries" |
| CR-20 | **Schema safety.** The only database change is new tables. Applying the new `schema.sql` twice to a local D1 that already holds the previous schema and its rows succeeds twice and loses no row | `tests/node/featcr-schema.test.ts` |
| CR-21 | **The decision is recorded.** D23a carries the owner's words for nightly offers and long work, with the rules in CR-12 to CR-15; D23 itself is not edited | `docs/decisions.md`; G6 cross-reference |

## Feature lane PDC (FEAT-PDC): the pod's Discord channel

Owner decision D26 (15 Dec 2026): *"Today only individuals get alerts, so the group never sees things together. A pod owner would add one Discord webhook, and the pod's channel would get the nightly rotation offers, pod review requests, finished reviews and Monday's leaderboard result."* Design: the night only queues; the ten-minute tick delivers. Acceptance rows PDC-1 to PDC-10, each naming its test. Node tests are `tests/node/featpdc-*.test.ts`; the browser run is `scripts/featpdc_e2e.mjs`; planted defects are `scripts/featpdc_planted_failures.mjs`.

**Database rule (binding).** The deploy re-runs `schema.sql` on every deploy with `CREATE ... IF NOT EXISTS` only: this lane adds no `ALTER TABLE` and changes no existing table. The two new tables, `pod_channels` and `pod_channel_posts`, are keyed to `spaces(id)` so the schema-read deletion plan removes them with the pod.

| Id | Must be true | Held by |
|---|---|---|
| PDC-1 | **Setting it up.** The pod owner, on the pod's Members tab (owner only), adds one Discord webhook for the pod, sees the four kinds of post it sends (rotation offers, review requests, finished reviews, the weekly result - all on by default), can send a test post, and can remove it. Members see only whether the pod has a channel and which kinds it posts, and never the webhook. Validation is the member path's exactly (`checkWebhook` / `webhookPrefix`): only `https://discord.com/api/webhooks/<id>/<token>` (or the dev var locally), refused otherwise with a plain reason. Non-members get 404; a member who is not the owner gets 403 from every write. | `tests/node/featpdc-setup.test.ts`; `scripts/featpdc_e2e.mjs` "owner adds a channel", "a member sees the status and no controls" |
| PDC-2 | **Secrets.** The webhook is sealed with `TOKEN_KEY` and the pod's id as additional data (a webhook sealed for one pod does not open for another), is never returned by any route, log line, error, post or `delivery_error`. A webhook that fails to open is treated as absent and the owner sees "the channel needs setting up again". Key rotation (`TOKEN_KEY_1`/`TOKEN_KEY_2`) works as it does for member webhooks. | `tests/node/featpdc-sealing.test.ts`; plant `webhook-returned-by-a-route`, `webhook-opened-with-another-pods-id` |
| PDC-3 | **What is posted, and to whom it is visible.** One short plain post per event, linking back to the app: rotation offers in one post per pod per night ("Tonight's turns: acme/rocket to Jonas, tern/core to Mei"); a pod review asked for (who asked, repo, number, title, GitHub link, "take it in OSSLedger"); a pod review finished (who reviewed whose pull request, the outcome line, "+3 credits"); the weekly result after the week freezes (top three with scores, how many members scored, nobody else named). A member who does not share with the pod is never named and never counted (D22); a post about their own request or turn is not sent at all. | `tests/node/featpdc-content.test.ts`; plant `non-sharing-member-named` |
| PDC-4 | **Safe content.** Every member-written or GitHub-sourced string is escaped for Discord: `allowed_mentions { parse: [] }` on every post and no `@everyone`/`@here`/role/user ping left in the text, markdown (`* _ ~ | >` and backticks) escaped, no link other than the ones the app builds, body capped below Discord's 2,000 characters with an ellipsis. | `tests/node/featpdc-content.test.ts` "hostile strings"; plants `allowed-mentions-removed`, `everyone-not-neutralised` |
| PDC-5 | **Queue, then deliver (the budget design).** A new table `pod_channel_posts` (id, space_id FK, kind, dedup_key UNIQUE, body, created_at, delivery_status, attempts, delivered_at) holds every post. Events write a row with `INSERT OR IGNORE ... SELECT ... WHERE` the pod has a channel, that kind is on and the channel is not broken, so a pod with no channel costs nothing and a retried run never posts twice: the nightly writes its rows inside the batch it already sends and the night stays at or under its pinned 49 of 50 D1 queries at 20 members across 3 pods; review asked and finished write their row in the same batch as the state change (a failed batch writes neither); the weekly result row is written by the run that freezes the week. The ten-minute tick delivers oldest first, at most **2** posts per tick (one request every 5 minutes against Discord's ~5 requests per 2 seconds per webhook, two posts leaves 500x headroom), inside the tick's own 50 D1 queries. | `tests/node/featpdc-enqueue.test.ts`, `tests/node/featpdc-delivery.test.ts`, `tests/node/featpdc-budget.test.ts`; plants `post-enqueued-with-no-channel`, `duplicate-post-on-retried-night`, `nightly-over-49` |
| PDC-6 | **Failures.** 2xx: delivered. 429: honour `Retry-After` (stored as `not_before`), leave queued, retry on a later tick. 5xx or network: retry with a cap (`attempts <= 5`), then failed. 401 or 404 from Discord (webhook deleted): stop, mark the channel broken, tell the owner on the Members tab ("the channel needs setting up again") and as an owner alert in `alerts`; no further posts until fixed. Redirects are refused, as on the member path. A post older than 24 hours that never went out is dropped as stale, not sent late. `delivery_error` is always a fixed code, never the webhook. | `tests/node/featpdc-delivery.test.ts`; plants `429-treated-as-failed`, `404-not-stopping-the-channel` |
| PDC-7 | **Pod lifecycle.** Deleting the pod removes its channel and its queued posts (the schema-read deletion plan); removing the channel drops its queued posts; applying the new schema twice to a populated database keeps every row. (A pod has no handover: an owner cannot leave, so there is no new-owner rule to add.) | `tests/node/featpdc-lifecycle.test.ts`; plant `pod-deletion-leaving-queued-posts` |
| PDC-8 | **The Members tab, the tour and How it works.** The owner's channel card fits at 390 and in all three themes; the whole Members tab has no sideways overflow; the keyboard-only path (add, toggle, test, remove) works; a member sees the status and no controls; a broken channel shows the owner's fix message; the tour mentions the channel with a no-pod fallback and How it works explains the channel. | `scripts/featpdc_e2e.mjs` "owner adds a channel", "a member sees the status and no controls", "a broken channel shows the fix", "no sideways overflow at 390", "keyboard only", "tour and How it works" |
| PDC-9 | **The end-to-end run.** Seed a pod with a channel, run the nightly and a tick in the Worker (the existing dev triggers), and the stand-in Discord receives tonight's offers post and nothing for a kind switched off. | `scripts/featpdc_e2e.mjs` "tonight's offers arrive" |
| PDC-10 | **The decision and its defects.** D26 is recorded in `docs/decisions.md`, and each of the eleven defects in the brief (`scripts/featpdc_planted_failures.mjs`) is caught by the test it names. | `docs/decisions.md`; `scripts/featpdc_planted_failures.mjs` |

## Fix round FIX-PAGES: the 14 Dec page audit

The independent page audit of 14 Dec 2026 found six bugs
on the pages not being rebuilt by FEAT-CR: B1 to B6. This round fixes those six and only those:
no redesign (pods Activity, Metrics and Leaderboard are being redesigned separately), and
Credits and Rotation are FEAT-CR's. The rows below are this round's acceptance rows, written
**before** any code, one per bug, each naming its test. Node tests are in
`tests/node/fixpages-*.test.ts`; the browser checks are in `scripts/fixpages_e2e.mjs` (in every
theme and mode at 390 and 1440); planted defects are in `scripts/fixpages_planted_failures.mjs`.

| Id | Must be true | Held by |
|---|---|---|
| FP-1 | **Phone: tables stack instead of squeezing (B1).** Below 600px every data table on every page becomes stacked rows - each cell on its own line with its column label - rather than columns crushed to a sliver. Stacked is the one approach app-wide because the Needs you rows must show title, repo, problem, next step, waiting and the actions without sideways scrolling, which a sideways-scrolling box cannot do. Every action button stays inside the viewport. Test: at 390 in all six looks on Overview, Pull requests (all five tabs), Alerts, pod Metrics, Find work and Stats: no column narrower than 60px, no row taller than 320px, every action button inside the viewport | `scripts/fixpages_e2e.mjs` "tables stack at 390" (all six looks, every page); plant `stack-column-19px` |
| FP-2 | **The current tab's label is readable on a phone (B2).** At <=460px the sliding marker is hidden, so in every theme and mode the current tab wears the marker's own look itself (as the side menu does), reading theme tokens only. Test: in all six looks at 390 and 1440 the current tab's text has a contrast ratio of at least 4.5:1 against what is actually drawn behind it, on Pull requests, a pod tab and Find work | `scripts/fixpages_e2e.mjs` "the current tab is readable at 390 and 1440" (all six looks); plant `tab-on-marker-ink-on-phone` |
| FP-3 | **Find work shows a task's points and its done-when line (B3).** Every row shows the task's points and where they come from (a points label, the pod owner, or the terms a live claim froze), a task with none says so plainly, the done-when line is shown when there is one, and the list can be sorted by points. The numbers come from the server's own `taskPoints` - the function credits use - never recomputed in the browser. Test: node test that `GET /api/v1/spaces/:id/tasks` returns points and their source for a labelled task, an owner-set task and a task with none; browser check that the rows show them, the done-when line, and the points sort | `tests/node/fixpages-work.test.ts`; `scripts/fixpages_e2e.mjs` "Find work shows points and done-when"; plant `work-row-without-points` |
| FP-4 | **Overview's Your pod strip shows state, not labels (B4).** The three lines read: reviews requested from you (a count), your rotation turn (none / offered on <repo>, N days left / taken on <repo>), and your credit balance in that pod (a number). Each links to its tab. The figures are added to the existing overview read in its existing scope rules (own rows only), and its query count is pinned by a test. With no pod, the strip says how to join or create one | `tests/node/fixpages-overview.test.ts` (no pod, a pod with nothing, an offered turn, a taken turn, a non-zero balance; query count pinned); `scripts/fixpages_e2e.mjs` "Your pod shows the real state"; plant `overview-credits-fixed-text` |
| FP-5 | **Alerts reach every row (B5).** `GET /api/v1/alerts/history` takes a cursor (older than the last shown alert) beside the limit and the kind, keeping newest-first order, and the Alerts page has a "Show more" button that appends the next page with the current filter kept. "Mark all as read" names exactly what it marks (all N unseen, not the shown page) and asks once before marking them. Test: 450 seeded alerts reach every one exactly once, in order, three pages deep, under each filter; mark-all marks all 450 after its confirmation | `tests/node/fixpages-alerts.test.ts`; `scripts/fixpages_e2e.mjs` "Show more reaches every alert"; plant `show-more-skips-one` |
| FP-6 | **Lessons says it once (B6).** With nothing waiting for a decision, the sentence appears once, not twice | `scripts/fixpages_e2e.mjs` "Lessons says it once"; plant `lessons-sentence-twice` |

**What this round changes elsewhere.** `public/app/dom.js` (a stacked table cell carries its column
label), `public/app/app.css` and the three theme files (the stacked table and the phone tab look,
tokens only), `public/app/pages/work.js`, `overview.js`, `alerts.js`, `lessons.js`,
`src/dashboard.ts` (three figures added to the overview read), `src/alerts.ts` (cursor on the
history read), and the browser runs only where they assert markup this round changed.

## Feature lane AML (FEAT-AML): the Activity, Metrics and Leaderboard tabs

Owner's words (15 Dec 2026): *"Activity = A (however I would like the 'What happened, newest
first' timeline display to replace the merged lately, however this should be capped at showing 25
at a time, either apply pagination or use 'show me' to go further back in history, we should also
have some cap, otherwise it could impact performance to keep going back unless we use pagination).
Metrics = B, Leaderboard = B."* The approved mock-ups are `activity-c.html`, `metrics-b.html` and
`leaderboard-b.html` (the mock sources are the rules as the mock models them). The page audit ("Design against the bar") is what was wrong with the three tabs.

**Scope.** These three tabs and nothing else. Credits, Rotation and Reviews are untouched. The
database rule is binding: the deploy re-runs `schema.sql` with `CREATE ... IF NOT EXISTS` only, so
this lane adds new indexes (`CREATE INDEX IF NOT EXISTS`) and no table or column. Every existing
row of this file still holds.

| Id | Must be true | Held by |
|---|---|---|
| AML-1 | **Activity counts and fortnight (A1).** The tab opens with four counts (open now, waiting on maintainers, author's move, merged in the last 7 days) and fourteen days of merged and opened per day as a two-series chart with first, middle and today dates. Open now equals the sum of the board's lanes, both from the same response | `tests/node/feataml-activity.test.ts` "the four counts add up to the board"; `scripts/featAML_e2e.mjs` "the four counts and the fortnight" |
| AML-2 | **The board (A2).** One lane per sharing member (you marked), their open pull requests as cards with the project colour (the FEAT-R palette), repo and number, title, whose move it is (waiting on maintainers / in review / author's move), days open, flagged when open 14+ days; at most 5 cards a lane with "and N more"; filters Project and Everything / Stuck 14+ days / Author's move, and a filter replaces only the lanes | `scripts/featAML_e2e.mjs` "the board: lanes, cards and filters"; `tests/node/feataml-activity.test.ts` "a lane per sharing member, cards with whose move" |
| AML-3 | **The timeline (A3).** In place of "Merged lately": one feed newest first, grouped by day with clock times; kinds opened, merged (with +3, +2 first try, own-repo "not scored"), closed without merging, changes asked, review received, task claimed, rotation turn taken, pod review finished; within a day one person doing the same thing in the same project folds into one line that opens; filters kind chips, Member and Project, and a filter returns to page 1 | `scripts/featAML_e2e.mjs` "the timeline, folded by day"; `tests/node/feataml-activity.test.ts` "the kinds, the fold and the filters" |
| AML-4 | **Paging (A4).** 25 events a page, Newer / Older, "Page x of y" with the page's date range at the top and bottom; each page is one server read using a cursor (the time and id of the last event shown), LIMIT 26 to know whether an older page exists, so page 10 costs the same as page 1 and a page never holds more than 25 rows; history reaches back 90 days and no further, the last page says so and points to each member's Stats page; "of y" comes from one COUNT over the same 90 days and filters | `tests/node/feataml-activity.test.ts` "120 events, five pages, every event once"; plant `page-returns-26-rows`, `older-skips-an-event`, `history-past-90-days` |
| AML-5 | **The events route (A5).** `GET /api/v1/spaces/:id/activity/events?before=<cursor>&kinds=&member=&project=` in the activity route's scope: members only (404 to an outsider), only members who share (a member who does not share appears nowhere), bots never appear; events read from `pull_requests`, `pr_events`, `claims`, `rotation_turns` and `pod_review_requests`; only the indexes the plan needs, proved with EXPLAIN QUERY PLAN (no full scan of `pull_requests` or `pr_events`); the query count per page is pinned | `tests/node/feataml-activity.test.ts` "the explain plan", "the query count", "a member who does not share is absent, bots are absent"; plant `non-sharing-member-in-timeline` |
| AML-6 | **Metrics pod line and period (M1).** One pod line (merged, opened, open now, members who share) with a Period dropdown: last 30 days, last 90 days, all time | `scripts/featAML_e2e.mjs` "the pod line and the period"; `tests/node/feataml-metrics.test.ts` "each window's pod line" |
| AML-7 | **Compare (M2).** Pick Merged / Opened / Merge rate / Time to merge: every member one ranked bar in their colour, you marked, and one plain sentence saying what the measure is (median time to merge: shorter is quicker) | `scripts/featAML_e2e.mjs` "compare, every measure"; plant `metrics-uses-sent` |
| AML-8 | **Member cards (M3).** One card per sharing member, sorted by merged, you marked: merged and a 12-week merged-per-week sparkline labelled "12 weeks"; merge rate as "x merged of y finished (merged or closed)" with a ring; median time to merge; first-try merges; open now as a bar whose length is the member's open count against the member with the most and whose parts are waiting on maintainers / in review / their move (neutral status colours, one key above the cards); the projects they worked in | `scripts/featAML_e2e.mjs` "a card per member"; `tests/node/feataml-metrics.test.ts` "M3 figures from seeded rows"; plant `open-bar-full-width` |
| AML-9 | **The word is Opened, and the server returns every figure (M4).** "Opened" appears everywhere (never "sent"); the server returns every figure (including the 12 weekly counts and the medians) from the existing metrics route in its existing scope; the query count is pinned at 20 sharing members | `tests/node/feataml-metrics.test.ts` "no 'sent' in anything the screen draws", "the query count at 20 sharing members"; plant `metrics-uses-sent` |
| AML-10 | **Leaderboard live strip (L1).** This week as a live strip: every sharing member with this week's score so far, you marked, "day N of 7", and how many are on the board yet. A quiet Monday is one strip, never the whole tab | `scripts/featAML_e2e.mjs` "the live strip"; `tests/node/feataml-leaderboard.test.ts` "the live strip on a Monday" |
| AML-11 | **Nine-week rank chart (L2).** The eight frozen weeks plus this week as it stands: one line per member in their colour, a filled dot for a week with points and a ring for none, members on equal points share a rank and are drawn in name order so no lines or labels stack, end labels at the right, this week shaded, pick a name to follow one person, your line thicker; a week the pod did not exist yet is absent | `scripts/featAML_e2e.mjs` "the rank chart, ties and picking a name"; `tests/node/feataml-leaderboard.test.ts` "ties share a rank and are ordered by name"; plant `tied-members-one-row` |
| AML-12 | **Season table (L3).** Total over the nine weeks, weeks won (frozen weeks only, ties count), best week, current streak (frozen weeks in a row with points) and a nine-cell strip per member (won weeks starred, this week outlined); sort by season total / weeks won / current streak; "How the season is counted" folds out | `scripts/featAML_e2e.mjs` "the season table and its sort"; `tests/node/feataml-leaderboard.test.ts` "weeks won, streak and best from seeded snapshots, ties included"; plant `weeks-won-counts-this-week` |
| AML-13 | **The leaderboard read (L4).** Read from `leaderboard_snapshots` (frozen weeks, score only; no change to how weeks freeze) plus this week's live score as the current route computes it; the query count is pinned | `tests/node/feataml-leaderboard.test.ts` "the query count" |
| AML-14 | **Member colours and motion (All three).** One fixed six-colour set per look (mock `pa.css`), used by avatars, lines, bars and cards alike; more members cycle the six with a pattern; theme tokens elsewhere only. Nothing replays on a click: filters, paging, sort, compare and picking a name replace only their part; charts are built once per visit; one planted defect per tab | `scripts/featAML_e2e.mjs` "nothing replays on a click", "member colours"; `tests/node/feataml-screen.test.ts`; plants `activity-tab-rebuilt-on-filter`, `metrics-chart-replays`, `leaderboard-chart-replays` |
| AML-15 | **Empty, loading, failure (All three).** The mock's brand-new-pod empty state on all three; a loading line while reading, and a failure note with Retry on a failed read - never an empty list for a failed read | `scripts/featAML_e2e.mjs` "empty pod", "failure says so and retries"; plant `failed-read-empty` |
| AML-16 | **Tour and How it works.** The Activity, Metrics and Leaderboard steps describe the new screens, with their no-pod fallbacks, and `firstUnexplainedWord` walks both paths as before | `tests/node/feataml-screen.test.ts` "the tour and How it works"; `scripts/featAML_e2e.mjs` "the tour steps" |
| AML-17 | **Node tests.** Paging (seeded 120 events: five pages, every event exactly once, in order, under each filter; the 90-day edge; a member who does not share is absent; bots are absent), the EXPLAIN plans, pinned query counts (activity page, metrics read, leaderboard read), M3 figures from seeded rows, L3 weeks-won / streak / best from seeded snapshots including ties | `tests/node/feataml-activity.test.ts`; `tests/node/feataml-metrics.test.ts`; `tests/node/feataml-leaderboard.test.ts` |
| AML-18 | **Browser run and plants.** `scripts/featAML_e2e.mjs` (real Worker and local D1, six looks at 1440/1280/390): the full journey on each tab, no sideways overflow, nothing replays, empty pod, failure + retry. `scripts/featAML_planted_failures.mjs`: a page returning 26 rows; Older skipping an event; history past 90 days; a non-sharing member in the timeline; the whole Activity tab rebuilt on a filter; Metrics using "sent"; a member's open bar at full width regardless of count; two tied members drawn on one row of the rank chart; weeks won counting this week - each caught. Existing browser runs are updated only where they assert markup this round replaced, each listed in the report with the rule it still holds | `scripts/featAML_e2e.mjs`; `scripts/featAML_planted_failures.mjs` |

**What this lane changes elsewhere.** `src/spaces.ts` (the three reads extended in place, the new
events read), `src/routes.ts` (one route), `schema.sql` (new indexes only),
`public/app/pages/pod-aml*.js` (the three tabs), `public/app/pages/pods.js` (dispatch),
`public/app/main.js` (the three tabs read for themselves), `public/app/app.css` and the three
theme files (member colours and the new shapes, theme tokens only), `public/app/tourSteps.js`
and `public/app/howFacts.js` (the tour and How it works), `tests/node/m3-scope-a13.test.ts`
(the route table's expectations list), and the browser runs only where they assert replaced
markup.
## Feature lane MCP2 (FEAT-MCP2): the agent endpoint, extended

Owner decision D18a (2026-12-15, `docs/decisions.md`): the agent (MCP) endpoint covers every
member action - credits, the rotation forecast and extensions, pod review requests (ask, take,
finish) and the activity timeline - so an agent can do everything a member can. **Transport:**
stateless single-request HTTP POST to `/mcp` (JSON-RPC 2.0), no SSE, no sessions kept between
requests; the bearer personal API token is the whole authority. Every tool calls the same REST
handler its route uses, with the same scope check. `MCP_TOOLS` in `src/mcp.ts` is the source of
truth for each tool's permission and schema. The activity timeline tool (`pod_activity`,
`GET /spaces/:id/activity/events`) was added by the reviewer at the merge with FEAT-AML, which
built that route in parallel: it calls the route's own handler, has a parity test (the answers
match apart from the route's own `now` stamp) and a pinned budget of 5 queries, the same as the
route.

| Id | Must be true | Held by |
|---|---|---|
| MCP2-1 | **The tool set.** Reads: `my_pods`, `pod_activity` (added at the merge), `pod_metrics`, `pod_leaderboard`, `my_credits`, `my_credit_statement`, `rotation_status`, `pod_reviews`. Writes: `rotation_extend`, `rotation_set_turn_length`, `pod_review_ask`, `pod_review_take`, `pod_review_finish`, `pod_review_release`, `pod_review_withdraw`. Each calls its REST route's handler (no tool carries its own SQL for a route answer). The ten existing tools keep their names and behaviour; `my_prs` and `my_alerts` stay direct reads and carry a parity test against `/prlist` and `/alerts/history` (their JSON is part of the existing contract). The pod review write routes accept a read-write personal token so the tools can reach them. `pod_activity` was deferred by the lane and added by the reviewer at the merge | `tests/node/featmcp2-parity.test.ts`, `tests/node/featmcp2-writes.test.ts` |
| MCP2-2 | **Precise schemas and structured results.** Every tool has an `inputSchema` (types, enums, min/max, required, `additionalProperties: false`) and an `outputSchema`. A successful call returns `structuredContent` (the route's JSON) and a `text` content item with the same JSON, per MCP 2025-06-18. Every description says in one sentence what the tool does and that it acts as the token's owner | `tests/node/featmcp2-schema.test.ts`; plant `inputSchema-no-additional-properties` |
| MCP2-3 | **Errors.** A protocol problem is a JSON-RPC error (-32700 parse, -32600 invalid request, -32601 unknown method, -32602 invalid params incl. schema violations); a refusal the member would also get in the browser is a tool result with `isError: true` and the route's plain reason; a read token calling a write tool keeps -32003. A missing pod and a pod the caller is not in answer identically. No error ever contains a token, SQL or a stack | `tests/node/featmcp2-protocol.test.ts`, `tests/node/featmcp2-secrets.test.ts`; plants `refusal-as-jsonrpc-error`, `token-echoed-in-error` |
| MCP2-4 | **Lifecycle and transport.** `initialize` negotiates the protocol version (2025-06-18; 2025-03-26 and 2024-11-05 answered as asked, an unknown one answered with 2025-06-18); `notifications/initialized` and other notifications get HTTP 202 with no body; `ping` answers `{}`; `tools/list` is stable and complete; a body over the 64 KiB cap is refused | `tests/node/featmcp2-protocol.test.ts`; plant `notification-with-body` |
| MCP2-5 | **The call log.** New table `mcp_calls` (id, token_id FK, user_id FK, tool, space_id NULL, outcome ok/refused/error, at). Every write tool call logs exactly one row, atomically with the action's outcome (a failed action logs `refused` or `error`, never `ok`); read calls are not logged. Settings' token card shows the last 20 write calls ("rotation_extend in Rocket Pod, 2 hours ago, ok"). Revoking a token keeps its log 30 days, then the nightly drops it in the existing batch with no extra query; deleting the account drops it at once | `tests/node/featmcp2-secrets.test.ts`, `tests/node/featmcp2-lifecycle.test.ts`, `tests/node/featmcp2-budget.test.ts`, `scripts/featmcp2_e2e.mjs`; plant `write-not-logged`, `refused-logged-ok` |
| MCP2-6 | **Budgets.** The D1 query count of every new tool call is pinned at 20 sharing members, and none exceeds its route's own pinned count + 2. The nightly with the log drop stays inside its pinned count (49 at 20 members across 3 pods) | `tests/node/featmcp2-budget.test.ts` |
| MCP2-7 | **Member docs.** How it works and the Settings token card show how to connect an agent: the endpoint URL, a read or read-write token, a Hermes config snippet and a Claude Code snippet, both with a placeholder and never a real token. They list every tool with one line each, generated from `MCP_TOOLS` so the list cannot drift | `tests/node/featmcp2-docs.test.ts`, `scripts/featmcp2_e2e.mjs` |
| MCP2-8 | **Parity for every read tool.** A tool's `structuredContent` equals the REST route's JSON for the same member, pod and arguments on seeded data; the parity table is generated from `MCP_TOOLS`, so a new read tool without a parity test fails the suite | `tests/node/featmcp2-parity.test.ts`; plant `missing-parity` |
| MCP2-9 | **Write tools change exactly what their routes change.** Before/after rows match the route's own effect; each refusal path (not yours, taken, limit, owner rule, note too long) returns `isError` with the route's reason; idempotent routes stay idempotent (turn length set twice) | `tests/node/featmcp2-writes.test.ts` |
| MCP2-10 | **Permission matrix.** Every tool × {no token, read token, write token, revoked token, another member's token}: the expected allow/refuse, generated from `MCP_TOOLS` | `tests/node/featmcp2-permission.test.ts`; plant `write-tool-with-read-token` |
| MCP2-11 | **Scope matrix.** Every tool × {member who shares, member who does not share, pod owner, non-member, missing pod id}: non-member and missing pod answer identically; a non-sharing member's data never appears in another member's tool result (scan the JSON for their login and id) | `tests/node/featmcp2-scope.test.ts`; plants `scope-skip`, `non-sharing-in-result` |
| MCP2-12 | **Real client and agent journey.** The official MCP TypeScript SDK client over Streamable HTTP with a bearer token: initialize, tools/list, then call every tool with valid arguments on a seeded pod and one refusal each, matching the REST routes; the journey (find pods, accept offered turn, extend refused without a pull request, extend works after a seeded pull request, ask for a review, a second member takes and finishes it, the first member's credits show +3) with the browser as each member showing the same state | `scripts/featmcp2_client_e2e.mjs` |
| MCP2-13 | **Schema safety.** Only new tables and indexes, `CREATE ... IF NOT EXISTS`, no `ALTER TABLE`; applying `schema.sql` twice to a populated local D1 loses nothing; deleting the account removes `mcp_calls`; revoking keeps the log 30 days; deleting a token/account removes its rows | `tests/node/featmcp2-lifecycle.test.ts` |
| MCP2-14 | **Planted defects.** Each named defect is caught by the test it names: write tool allowed with a read token; a tool skipping the route's scope check; a non-sharing member in a tool result; a missing parity; inputSchema without `additionalProperties: false`; a refusal returned as a JSON-RPC error; a notification answered with a body; a write call not logged; a log row `ok` for a refused action; a token echoed in an error | `scripts/featmcp2_planted_failures.mjs` |

**What this lane changes elsewhere.** `schema.sql` (the `mcp_calls` table and its indexes),
`src/mcp.ts` (the endpoint), `src/session.ts` / `src/tokens.ts` (the token's id on the caller, for
the log), `src/credits.ts` (optional `show`/`from`/`page`/`per_page` on the credits read),
`src/routes.ts` (review writes accept a write token; the route's scope line is unchanged),
`src/account.ts` (the token list carries the last 20 write calls; `mcp_calls` decided `delete`),
`src/reviews.ts` (`OUTCOME_MAX` exported for the schema), `src/rotation.ts` / `src/nightly.ts`
(the 30-day log drop inside the existing nightly batch), and the interface: `public/app/pages/settings.js`,
`public/app/pages/how.js`, `public/app/howFacts.js`, `public/app/api.js`, a generated
`public/app/mcpTools.js` and `public/app/mcpGuide.js`.

## Feature lane HOW (FEAT-HOW): the tour, the sidebar and How it works

Owner's words (15 Dec 2026): *"option 2 [hold the deploy until the tour is fixed]. also we may be
to expand the tour out to cover more detail. additional on the sidebar I dont like the light,
theme and tour buttons, I do wish to however retain the light/dark toggle, and the "how it works"
which should both be placed near the bottom of the side panel. Finally the how it works screen
needs re-doing I dont like the current version. its alot of scrolling, and empty space."* On the
topic card: *"Im happy with option A. but I dont like the main card/component talking through the
topic ... it looks or reads a bit 'meh', either not clear enough or not well explained, too
brief."* Then A1 (Explainer) was signed off. The approved mock-up is `how-a1.html` with its own
scripts and stylesheet. Decision D27 records the owner's call.

**Scope.** The tour, the side panel and the How it works page, and nothing else. No table change;
`src/` routes are untouched. The interface asset budget is 704 KiB (owner, 15 Dec; the merged tree
is 664 KiB) and is not raised this round. Every existing row of this file still holds.

| Id | Must be true | Held by |
|---|---|---|
| HOW-1 | **T1 the spotlight follows its element: root cause first.** On the merged tree the tour's spotlight could stay where it was placed while content above the target appeared or settled (featt_e2e step 1 at 390: spot 40 px above the moved header). The failure is reproduced deterministically in a browser before the fix, the cause is fixed, and the same test passes after | `scripts/feathow_e2e.mjs` "the spotlight follows"; plant `spotlight-not-following-move`; report T1 section |
| HOW-2 | **T2 the spotlight follows for as long as the step is open.** Content inserted above the target, the target growing, the target replaced by a redraw, a phone width and a slow read each have a deterministic browser test; the spotlight is on the target within the check's window in every case | `scripts/feathow_e2e.mjs` "the spotlight follows"; plants `spotlight-not-following-move`, `spotlight-not-following-replace` |
| HOW-3 | **T3 the tour browser runs are stable.** `scripts/featt_e2e.mjs` and `scripts/featt2_e2e.mjs` each pass 10 times in a row run one after another on an idle machine, and `scripts/featpdc_e2e.mjs`'s tour walk passes; all 20 result lines are quoted in the report | `scripts/featt_e2e.mjs`, `scripts/featt2_e2e.mjs`, `scripts/featpdc_e2e.mjs`; report T3 lines |
| HOW-4 | **R1 four themed tours.** Getting started (6 steps: Overview, a pull request row, Stats, Find work and claiming, repos you follow), Your pod (7: joining and sharing, Activity's board and timeline with paging, Metrics, the Leaderboard and season, the pod's Discord channel), Turns and points (6: Rotation and Who's next, taking / Not now / skip, turn length and extensions, peer reviews, Credits with the statement and week history), Alerts and agents (5: Alerts and Discord, Lessons, connecting an agent with a token, the call log, privacy). Every step names a real element on its real page, has a no-pod fallback where the page needs a pod, says one plain thing, and `firstUnexplainedWord` walks each tour clean | `tests/node/feathow-tours.test.ts`; `scripts/feathow_e2e.mjs` "each tour start to finish"; plant `tour-step-no-fallback` |
| HOW-5 | **R2 where tours start.** How it works carries the "Take a tour" picker with four cards; Settings keeps a Tour entry that opens the same picker; a first visit to Overview still offers a tour, and offers Getting started; each tour remembers that it was finished and the picker marks finished tours | `tests/node/feathow-tours.test.ts`; `scripts/feathow_e2e.mjs` "where tours start" |
| HOW-6 | **R3 the tour rules hold for every tour.** Focus trap and focus restored, Esc skips, Back / Next / Skip and the progress counter, the box never covers its target, reduced motion respected, and the tour remembers finished per tour | `scripts/feathow_e2e.mjs` "each tour start to finish"; `tests/node/featt-tour.test.ts` |
| HOW-7 | **S1 the top of the side panel loses the cluster.** Light, Themes and the Tour button are gone from `.fx-ctl`; themes stay in Settings | `scripts/feathow_e2e.mjs` "the side panel"; plant `themes-button-still-in-panel` |
| HOW-8 | **S2 the footer.** At the bottom of the side panel: How it works (moved out of the list) and a light/dark switch (`role="switch"`, `aria-checked`, says "Dark" or "Light"); at a phone width they sit together after the page links; flipping it changes the mode, persists, and announces its state | `scripts/feathow_e2e.mjs` "the side panel"; plant `mode-switch-no-aria-checked` |
| HOW-9 | **S3 the menu marker.** The sliding marker never sits in the list when the current page is in the footer; the footer item carries the current-page state itself | `scripts/feathow_e2e.mjs` "the side panel"; plant `marker-left-in-list` |
| HOW-10 | **H1 the reader (A1).** Tour picker first, then a two-column reader: a grouped, searchable topic index on the left (stays beside the card as the page scrolls; arrow keys move through it), one topic at a time on the right; `#topic` deep-links a topic; Previous / Next move through all 15; "Go to <page> →" beside the title | `scripts/feathow_e2e.mjs` "the How it works reader"; `tests/node/feathow-content.test.ts` |
| HOW-11 | **H2 the topic card.** In order: group eyebrow and "Topic n of 15", the title, a plain lead, Key numbers (chips), How it works (numbered steps), one worked Example (the result line emphasised), Good to know, Questions people ask. Content is the mock's `how-rich.js` + `how-data.js`, moved into `public/app/howFacts.js`; every number is templated from `HOW_FACTS` (extended with its server constant where a number was missing), and the existing test proves they match | `tests/node/feathow-content.test.ts`; `scripts/feathow_e2e.mjs` "every topic renders all seven parts"; plant `topic-missing-example`, `number-typed-in-topic` |
| HOW-12 | **H3 the agent topic.** Its card keeps the connection guide (the endpoint, the Hermes snippet, the Claude Code command, the generated tool list) | `tests/node/feathow-content.test.ts`; `scripts/feathow_e2e.mjs` "the agent topic" |
| HOW-13 | **H4 the groups.** Your work (4), Your pod (4), Turns and points (3), Notes, alerts, agents, privacy (4) - in the mock's order and with the mock's titles | `tests/node/feathow-content.test.ts` |
| HOW-14 | **H5 layout and motion.** No sideways overflow and no long empty band at 1440 / 1280 / 390 in all six looks; reduced motion respected | `scripts/feathow_e2e.mjs` "no sideways overflow, no empty band" |
| HOW-15 | **Tests, plants and budget.** The node content and tour-definition tests, the browser run (`scripts/feathow_e2e.mjs`, real Worker and local D1, six looks at 1440/1280/390), the planted failures above plus a topic missing its worked example and the number typed into a topic sentence; existing runs updated only where they assert replaced markup (listed in the report with the rule each still holds); the interface stays inside 704 KiB and the report quotes the figure | `scripts/feathow_e2e.mjs`; `scripts/feathow_planted_failures.mjs`; report |

**What this lane changes elsewhere.** `public/app/tour.js`, `tourSteps.js`, `tourState.js`
(four tours, per-tour memory, the follow fix), `public/app/chrome.js` and `src/spa.ts`/`app.css`
(the sidebar footer and the switch; Themes stays in Settings), `public/app/pages/how.js`
(the A1 reader), `public/app/howFacts.js` (+ `.d.ts`) (topics, groups, rich content, extended
`HOW_FACTS`), `public/app/router.js` (How it works leaves the list, stays a page), the new
`public/app/pages/how-reader.js` (if split out), and existing tests/browser runs only where they
assert markup this round replaced.

## Pod Sparks (D28): OSSLedger's side

Owner decision D28 (16 Dec 2026), Option 1 "Merit tiers", with the owner's answers to the review's
open decisions quoted there. **Status: proposal**, final after a cross-review against another agent's
findings; the review response, the add-on's plan and its threat model are in `docs/pod-sparks/`. This section is the contract both halves build to: OSSLedger's side is
built in this repository; the door on each host and the router on each member's machine are built in
the add-on's own repository (D25), which carries its own plan, threat model and tests and reads the
rules below rather than restating them. Where a rule is enforced by the door or the router, this
section says what the door or router must do; the add-on's tests prove it.

**Database rule (binding, as CR-20).** Pod Sparks adds new tables only. No `ALTER TABLE`, no change to
an existing table's definition, and `schema.sql` still applies twice to a database holding the
previous schema and its rows without losing a row.

### Words used here
- **Sharing member**: a member who shares with the pod (D22). Only sharing members use, host, earn the
  new credits, or appear on any Pod Sparks surface; a member who does not share appears nowhere.
- **Host**: a sharing member with at least one offer. **Offer**: one host's published terms for some of
  their Sparks. **Door**: the add-on's program beside the host's model server. **Router**: the add-on's
  program on a member's machine that their agent talks to.
- **Ticket**: a short-lived signed statement, made by OSSLedger, of what one member may do at one offer.
- **Standing**: what a member earned in the pod in the last 30 days, after the caps below. **Tier**:
  Floor, Active or Core, from standing. **Balance**: everything a member ever earned in the pod (D24),
  with no multiplier and no weekly or pair cap.
- **Verified hour**: defined under "Usage reports and verified hours".

### Switching it on, and the pod's settings
Pod Sparks is off in every pod until the pod's owner switches it on. `started_at` is the first moment
it was switched on and never moves; merge marks, the issue-repeat rule and the owner-of-record rule
apply only to pull requests merged at or after it, so no earlier entry changes. Switching it off stops
tickets and new offers; nothing already earned is touched.

| Setting | Default | Allowed | Effect |
|---|---|---|---|
| `enabled` | off | on, off | as above |
| `active_threshold` | 10 | 1-200 | standing needed for Active |
| `core_threshold` | 30 | `active_threshold` + 1 to 300 | standing needed for Core (and half of it from contribution) |
| `weekly_cap` | 15 | 15-60 | contribution counted per ISO week towards standing; never below 15, the largest single contribution (band 10 with a receipt) |
| `cadence` | daily | daily, weekly | when tiers are worked out (weekly means Mondays) |
| `grace_days` | 7 | 0-14 | a member keeps the highest tier they held in this many days |

Only the pod's owner changes them, in a session. Every change writes a row with who, when, the
setting, the old value and the new one, and the Sparks tab shows that history to sharing members. A
change takes effect at the next tier run; with grace above 0 nobody drops a tier because of a change
until the grace period has passed. The settings form shows, before saving, how many sharing members
would be in each tier under the proposed values, worked out on request and not stored, so the owner
can set thresholds from the pod's real numbers.

### Earning: sources, values and evidence

| Source | Value | Evidence record | In the balance | In standing | Counterparty (pair cap) |
|---|---|---|---|---|---|
| Task or rotation turn (D24, unchanged) | points minus review rounds, floor 0 | `credit_entries`, GitHub | yes | yes | none |
| Merge mark (new) | the band minus review rounds, floor 0 | `credit_marks`, `credit_entries`, GitHub | yes | yes | none |
| Receipt bonus (new) | half the entry's earned points, rounded down | `credit_receipts` | no | yes | the checker |
| Pod review (FEAT-2, unchanged) | 3 | `pod_review_requests` | yes | yes, except a review of a pod pull request whose entry has points 0 | the requester |
| Reproduction check (new) | 1 | `credit_receipts` | yes | yes | the pull request's author |
| Mentoring (new) | 1 per confirmed session | `credit_mentoring` | yes | yes, at most a third of contribution | the mentee |
| Hosting (new) | 1 per 10 verified hours, at most 5 per ISO week | `sparks_hosting_hours` | yes | yes, as hosting | none |

**Merge marks.** A pull request merged into a pod repository at or after `started_at`, with no task
points (it would otherwise be `no_points`), may be marked 0-10 on the bands (0 nothing; 1 small; 2-3
standard; 4-6 substantial; 7-10 major) by the repository's owner, or by its owner of record when an
organisation owns it, within 14 days of the merge reaching the ledger. The marker is never the author.
A band of 7 or more needs a second mark by a sharing member who is neither the author nor the first
marker; until it has one it counts as nothing anywhere, and the final band is the lower of the two. A
final mark is written into the entry by the next credits recompute and is changed after that only by a
dispute.

**Owner of record.** For a pod repository whose owner is an organisation (its owner name is no member's
login), the owner of record is the member who added it to the pod unless the pod's owner names another
sharing member. From `started_at`, work by the owner of record in that repository is `own_repo`. The
rotation keeps its own wider rule (owner, members and collaborators are never offered a turn), because
a rotation turn is about who can push, and a credit is about whose repository it is.

**Issue repeats.** From `started_at`, a second merged pull request that closes the same issue as an
earlier credited one earns nothing, with the reason `issue_repeat`. "Closes" means the issue its claim
names, else an issue named after a closing keyword (`fixes`, `closes` or `resolves`, any case, followed
by `#n`) in its description. A bare `#n` mention does not make a repeat. How a task's points are found
(D24) is unchanged.

**Reproduction receipts.** A sharing member who is not the author attaches a receipt to a merged pod
pull request whose entry has points of 1 or more: what they ran (at most 2,000 characters), the commit
they checked (the merge commit when the ledger knows it), the result (pass or fail, at most 2,000
characters) and optionally an `https://` link. The first receipt on a pull request is the one that
counts; later ones are listed and do not count. A receipt earns the checker 1 point whatever its
result, because an honest failing check is work; only a passing one gives the author the bonus. The
model the author used does not matter. A receipt can be disputed for 7 days.

**Mentoring.** The mentor logs a session with another sharing member: the date (in the last 7 days, not
in the future), 30 to 240 minutes, a topic of at most 200 characters and an optional link. The mentee
confirms it in a session within 7 days; an unconfirmed session lapses and is listed, never counted.

### Standing and tiers
For member `m` in pod `p`, at a tier run at time `t`, over the window [`t` - 30 days, `t`):
1. **Items.** Every standing item from the table above whose evidence date is in the window: a merged
   pull request's `merged_at`; a review's `done_at`; a receipt's `created_at`; a mentoring session's
   confirmation time; a verified hour's start. A receipt bonus takes its pull request's date, so it
   lands in the same week as the work. A review of a pod pull request whose entry has points 0 is
   worth 0. Overrides from disputes apply first.
2. **Pair cap.** In order of (date, id), items that have a counterparty count until the running total
   from that one counterparty reaches 9; the rest of an item past 9 is dropped.
3. **Mentoring limit.** Mentoring counts at most half of the member's other contribution after step 2,
   rounded down (a third of contribution in all); the excess is removed from the latest sessions first.
4. **Weekly cap.** What remains of the contribution items is grouped by ISO week of its date, and each
   week counts at most `weekly_cap`. Contribution `C` is the sum.
5. **Hosting.** For each ISO week, the member's verified hours inside the window, an hour weighing 2 when
   it served an abliterated model, give `min(5, floor(hours / 10))`. Hosting `H` is the sum.
6. **Tier.** Standing `T = C + H`. Core when `T >= core_threshold` and `C >= ceil(core_threshold / 2)`;
   else Active when `T >= active_threshold`; else Floor.
7. **Snapshots.** On each cadence day (every day, or Mondays), the hourly run's first pass after 00:00
   UTC writes one snapshot per sharing member with `C`, `H`, `T`, the raw tier and the settings revision.
8. **Effective tier.** The highest raw tier among the member's snapshots in the last `grace_days` days
   and today. A member with no snapshot yet is Floor.

Worked examples at the defaults, each pinned by a test (`tests/node/ps-standing.test.ts`):

| Member | In the window | `C` | `H` | Tier |
|---|---|---|---|---|
| Mei (no Sparks) | a 4-point task with a passing receipt from Gottz (4 + 2, week 1); two pod reviews for Jonas and one confirmed mentoring session with him (3 + 3 + 1, week 2) | 13 | 0 | Active |
| Loctus (host) | a 6-point task; 2 Sparks lent 7 hours a day, verified every hour (49 hours a week gives 4 a week, four full weeks and a part week of 14 hours) | 6 | 17 | Active: hosting alone never reaches Core, because `C` is under 15 |
| Sahil | a band-10 task with a receipt (10 + 5 = 15, week 1, exactly the cap); an 8-point task with one round (7) and a review (3) in week 2; a 6-point task in week 3; an only-when-idle Spark verified 20 hours a week | 31 | 8 | Core |
| Jonas (grinding) | twenty band-0 pull requests; six reviews for Mei in one week | 9 | 0 | Floor: the band-0 work earns nothing and the six reviews (18) stop at Mei's pair cap of 9 |

### Hosts and offers
An offer belongs to one host in one pod and carries: a label; `mode` (`window` or `idle`); for a window
offer, its windows as local times with days of the week and an IANA time zone (a window may cross
midnight; a clock change moves nothing); the Sparks it covers (1-16), each with its own door's address
(one door per Spark machine), which must be a private-network address (a Tailscale `100.64.0.0/10`
address or a `*.ts.net` name; anything else is refused, so a router is never pointed at the internet);
the models, each with a name, family, licence (required; an unknown licence is refused) and whether it
is abliterated; the most shared requests each door takes at once (1-64); which booking kinds it accepts
(`batch`, `swap`, `finetune`) and the most of its window time that may be booked in an ISO week (0-50%,
default 25%); and the most grant hours it may have outstanding (default 16). An offer is **live** when
it is not paused or removed, the pool is not paused, the pod is not suspended, at least one of its
doors has beaten in the last 5 minutes, and (for `window`) now is inside a window or (for `idle`) that
door last reported that its machine is idle. A machine's owner
always comes first in both modes: the door stops admitting shared requests when its owner's own work
appears (the add-on defines how it sees that), which is why a window offer can still be not accepting.

Blocks go both ways: a member may block hosts they do not want to use, and a host may block members
they will not serve. A blocked pair never sees each other in the directory and no ticket is made
between them; neither is told the other blocked them.

### Access: router tokens, door tokens and tickets
- **Router token** (`ps_r_`): one member in one pod, up to 3 live. It may ask for tickets, report usage
  and nothing else.
- **Door token** (`ps_d_`): one host in one pod. It may beat for that host's offers, report usage and
  nothing else. **No route that accepts a router token or a door token writes a credit**: hosting credit
  is written only by the hourly run, from both sides' reports.
- **`last_used_at`** on personal, router and door tokens is written at most once an hour per token, so a
  machine credential costs no write on most calls (this changes `src/tokens.ts` for personal tokens too).

`POST /sparks/tickets` (router token) answers with the member's effective tier, the current notice
version and, for every live offer that serves the member (not blocked either way): the offer id, the
host's login (members see who serves them), each Spark's door address, the models (abliterated ones only when
the ticket allows them), the windows, and a ticket for that offer. It refuses with a plain reason when
Pod Sparks is off, the pod is suspended, the pool is paused, the member does not share, or the member
has not accepted the current notice. It writes nothing but the throttled `last_used_at`.

A ticket is a compact JWS signed with Ed25519 (`alg` `EdDSA`, `kid` in the header). Its claims:

| Claim | Meaning |
|---|---|
| `iss` | the instance URL |
| `aud` | the offer id |
| `pod` | the pod id |
| `sub` | the member's pseudonym for this host: the first 22 characters of base64url(HMAC-SHA-256(`SPARKS_PSEUDONYM_KEY`, pod id + "\|" + host id + "\|" + member id)). Two hosts cannot match their pseudonyms for the same member, and no host sees a login |
| `tier` | `floor`, `active` or `core` |
| `cc` | concurrent requests allowed: Core 3, Active 2, Floor 1 |
| `use` | the member's recent-use decile (0-9) among sharing members over the last 7 days |
| `abl` | true only for a Core member with current abliterated consent |
| `bk` | a booking id, only during that booking, for its booker |
| `iat`, `exp` | issued and expiry; `exp` is at most 15 minutes after `iat`, and never after a booking's end |
| `jti` | 128 random bits |

The signing key is the Workers secret `SPARKS_SIGNING_KEY_<kid>`; the newest key signs, and a retired
key's public half stays published for 24 hours. `GET /sparks/keys` returns the public keys and nothing
else, and every heartbeat answer carries them too.

**What the door must do with a ticket** (proved in the add-on): verify the signature against a
published key, `aud` equal to its own offer, `pod`, `exp` in the future and `iat` not in the future (a
minute of clock skew), and refuse a `jti` it has seen inside its lifetime. Then:
- **Order.** Weighted round robin over the tiers that have someone waiting, Core 4, Active 2, Floor 1;
  inside a tier, the lowest `use` first, then the earliest arrival. Whenever Floor requests are waiting,
  Floor receives at least 1 of every 7 slots granted. Nothing is reserved idle.
- **Concurrency.** A member's requests in flight at one door never exceed `cc`; a door's in flight never
  exceed the offer's per-door maximum.
- **Abliterated models** only for `abl`, and only when the door's own prompt log for them is configured.

### Leaving, revocation and pausing
Leaving a pod, being removed, stopping sharing, a block, a paused pool or offer and a suspended pod all
stop new tickets at once. For tickets already issued, the hourly run is not involved: the heartbeat
answer lists the pseudonyms the door must refuse from now (for that host only) and the pause state, so
a door that has beaten since refuses at once and every ticket has expired within 15 minutes regardless.
A member who leaves also loses their open bookings (cancelled) and grants (void, with the reason
shown); their ledger entries stay, as for every other leaver (AUD-01). A host who leaves has their
offers removed and the grants they funded voided.

### Usage reports and verified hours
Routers and doors report every 10 minutes and when they stop: `POST /sparks/usage` with a `batch_id`
and rows of `{hour, offer_id, model, attempts, requests_ok, tokens_in, tokens_out, abliterated,
digest, probes_ok, probe_digest}`; a door's rows add the member's pseudonym, a router's are its own
member's. `digest` is the sum modulo 2^64 of the first 8 bytes of SHA-256(request id + "\|" + attempt)
over the row's requests (and `probe_digest` the same over probe ids), so both sides' digests add up the
same however the requests were batched. **Any field not in this list is refused with 400 and nothing
is stored**: there is no field a prompt, a message or an answer can travel in. Rows for an hour more than
48 hours old or in the future are refused. A `batch_id` seen in the last 48 hours changes nothing.

A failed-over request is reported by the router once per attempt, each under the host that attempt went
to, so two hosts serving the same request id are two rows and never merged.

**Reconciliation** (hourly run, for hours that ended at least 20 minutes ago, and again whenever late rows
arrive inside 48 hours). For each hour, offer, member and model: **matched** when both sides reported and
their digests agree. Recent use counts the lower of the two sides' tokens when both reported, otherwise
the one side (an abliterated model counting double). A mismatch is recorded and shown to the host and
the member as a count; it earns no hosting credit.

**A verified hour** is a clock hour in which one of the host's offers had heartbeats covering at least 45
minutes, and at least one matched row (served requests or probes) with a sharing member other than the
host. It is counted once per host, not per Spark, and weighs 2 when a matched request in it was to an
abliterated model. Routers probe one random live offer every 15 minutes while they run, through the
door's ticketed probe, so a host is verified by being up for other members, not only by being busy.
Verified hours are written to `sparks_hosting_hours` with no member reference, so deleting a member never
lowers a host's credit. A week's hosting points enter the balance when the ISO week ends, and standing
reads the hours directly.

**Retention.** Hourly usage rows are kept 30 days, then folded into monthly totals kept 12 months.
Hosting hours are ledger evidence and are kept like credit entries. Batch ids are kept 48 hours.

### Bookings and compute-priced tasks
- **A booking** names an offer, a kind the offer accepts (`batch`: exclusive inference on one of its
  models; `swap`: exclusive inference on another model the host has listed for swaps; `finetune`: the
  host's own recipe, run as the add-on defines), the model, 1 or 2 Sparks, and a start and end: at most 8
  hours, starting at least 30 minutes ahead, inside the offer's windows (an `idle` offer's host names the
  time when approving). One future booking per member per offer; no overlap on the same Sparks; the
  offer's booked time in an ISO week stays within its booked share.
- **Approval.** The host approves or declines in a session. A request still unanswered 2 hours before its
  start lapses. A booking paid with that host's own grant is approved when requested if the limits allow,
  because the grant was the host's approval.
- **Running.** Heartbeat answers carry the next 24 hours of approved bookings. At the start the door stops
  admitting shared requests on the booked Sparks, lets those in flight finish (at most 120 seconds) and
  serves only tickets carrying that booking's `bk`; the tickets route issues them to the booker for the
  booking's span. A booking's hours count as verified hours like any other when both sides report them.
- **Stopping.** The host may stop a running booking at any time (the owner comes first): it ends as
  `stopped` with the reason, the unused minutes go back to the grant that paid for it, and the booking's
  hours earn no hosting credit. Stops are counted on the host's offer for the pod to see. Cancelling
  before the start, by either side, leaves a grant untouched.
- **Compute-priced tasks.** A host with an offer in the pod may put 1 to 8 Spark hours on that offer behind
  a pod task before the task is claimed, and change or remove them until then; the claim freezes them, as
  it freezes points. A host's attached hours plus their outstanding grants stay within the offer's grant
  limit. When the claim's pull request earns more than 0, the hourly run issues one grant to the
  contributor: that host, that offer, the hours, valid 60 days. An entry that earned 0 issues nothing. A
  grant is spent only by booking that host's offer; it is never credits, never transferable, and void if
  either party leaves the pod or the offer is removed.

### Consent, the notice and what stays private
Members accept a versioned notice in a session before their first ticket, and again whenever its version
changes. At the least it says: the host can read your prompts and the answers and can alter the
answers; a retried request may reach a second host; hosts see a pseudonym, not your login, but in a
small pod may guess; OSSLedger stores counts, never content; an abliterated model's host keeps a prompt
log on their own machine for at most 30 days, only with your separate consent; tools are stripped for
hosts you have not marked trusted in your router; how to block a host; how to stop. Abliterated consent
is its own switch, in a session, and withdrawing it takes effect on the next ticket.

What OSSLedger shows: a member sees their own usage by host and model; a host sees their own served
totals by model and day, never per member; the pod's owner sees totals only; nobody sees another
member's usage. The router's own log of who served what stays on the member's machine.

### Disputes
A member may dispute an item that credits them or that they gave (a mark, a receipt, a mentoring
session, a review, an entry); the pod's owner may dispute any item; within 7 days of the item's evidence
date or of its entry appearing, whichever is later. The parties are the opener, the member credited and
the member who gave it. The resolver is the pod's owner, or, when the owner is a party, the
longest-standing sharing member who is not; when there is nobody, the dispute is flagged to the pod's
owner and counts as a stop for the pilot. The resolver keeps, re-marks or voids, always with a reason.
A re-mark or void is written as an override that the credits recompute and the standing read apply
first; this is D28's one exception to "a recompute never lowers an entry". A dispute open for more than 7
days is shown as overdue.

### The operator page
One page for the instance owner and for pod owners, each seeing their own layer:
- **Instance layer** (the instance owner): counts of members, pods, sharing members and live offers;
  the last sync, nightly and hourly runs with their budgets and failures; the lessons queue count;
  suspended pods; and the pod list (name, owner, member count, Pod Sparks on or off). Never a member's
  figures in a pod the viewer is not in. The one new action is suspending a pod, with a reason, for
  abuse: no tickets, no nightly offers or channel posts, no Sparks work, a banner with the reason for its
  members; the credits recompute still runs. Restoring it is the same route.
- **Pod layer** (each pod the viewer owns): the Sparks settings and their history, offers with
  heartbeat and probe state, the pool pause, disputes to resolve and overdue ones, the tier of each
  sharing member, usage totals by model and day, and errors. Its actions are the existing routes:
  pause an offer or the pool, rotate the invite, remove a member, resolve a dispute.
- **Never:** a tier override (no route exists), an action on oneself, free editing of the ledger. A
  correction is a dispute outcome. Every operator action, and the first operator page view each day, is
  logged; instance actions on a pod are shown to that pod's owner, and pod-layer actions (pauses,
  setting changes, overrides) to its sharing members.

### Agents (MCP, D18a)
Read tools: `sparks_standing`, `sparks_directory`, `sparks_usage`, `sparks_bookings`. Write tools (a
write token; logged in `mcp_calls`): `sparks_request_booking`, `sparks_cancel_booking`,
`credits_attach_receipt`, `credits_log_mentoring`, `credits_open_dispute`. In a session only (D28's
carve-out): consent, blocks, marks, confirming a mentoring session, approving or declining a booking,
compute-priced task hours, resolving a dispute, settings, and router and door tokens.

### Budgets (D9)
- **The hourly run** (`sparks-hourly`, `5 * * * *`) does, in this order and while its budget lasts:
  reconcile the hours due, write verified hours, issue grants, write tier snapshots for pods whose
  snapshot is older than today, fold old usage rows, and close finished ISO weeks. Its whole run is held
  to 50 D1 queries and its CPU is measured against the free plan's 10 ms, at 20 sharing members across 3
  pods with 5 hosts and 10 doors; work that does not fit waits for the next hour, oldest pod first.
  The nightly run and the ten-minute tick gain no work.
- **Per call**, measured and pinned by tests: tickets at most 8 queries; usage at most 4; heartbeat at
  most 6; the Sparks tab read at most 12.
- **Per day** (a projection from these rules, not a measurement; 20 sharing members, 5 hosts, 10
  doors (every Spark the pod has), every router and door running all day):

| Free-tier limit | Pod Sparks' share, and the arithmetic |
|---|---|
| 100k requests | routers: a ticket and a report every 10 minutes, 288 a day each, 5,760; doors: a heartbeat every 2 minutes and a report every 10, 864 a day each, 8,640 for 10 doors; about **14,400** |
| 100k rows written | usage upserts about 8,600 (routers) + 4,300 (doors); batch ids about 4,300 written and 4,300 deleted two days later; heartbeat hours about 7,200; folding and deleting old usage rows about 4,800; verified hours, snapshots and grants a few hundred; throttled `last_used_at` about 800; about **35,000** |
| 5M rows read | reconciliation and standing read hundreds of rows per pod per hour: small beside the sync |

  The new upgrade condition (rows written past 70,000 a day) watches the real figure.

### Data model
New tables, with the keys `schema.sql` must carry:
- `sparks_settings(space_id PK, enabled, started_at NULL, active_threshold, core_threshold, weekly_cap, cadence CHECK(daily|weekly), grace_days, paused, revision, updated_at)`
- `sparks_setting_changes(id PK, space_id, user_id, setting, value_before, value_after, at)`
- `sparks_router_tokens(id PK, space_id, user_id, token_hash UNIQUE, name, created_at, last_used_at NULL, revoked_at NULL)`
- `sparks_door_tokens(id PK, space_id, host_id, token_hash UNIQUE, name, created_at, last_used_at NULL, revoked_at NULL)`
- `sparks_offers(id PK, space_id, host_id, label, mode CHECK(window|idle), windows, tz, sparks, models, max_shared, booking_kinds, max_booked_share, max_grant_hours, status CHECK(live|paused|removed), paused_by NULL, created_at, updated_at)` — `sparks` is the list of the offer's Sparks, each with its index and its door's address
- `sparks_offer_hours(offer_id, spark, hour, beats, accepting, last_at, PRIMARY KEY(offer_id, spark, hour))` — heartbeat coverage per door per hour; the newest `last_at` and `accepting` are that door's liveness
- `sparks_consents(space_id, user_id, notice_version, accepted_at, abliterated, abliterated_at NULL, PRIMARY KEY(space_id, user_id))`
- `sparks_blocks(space_id, user_id, blocked_id, side CHECK(member|host), created_at, PRIMARY KEY(space_id, user_id, blocked_id, side))`
- `sparks_revocations(space_id, host_id, pseudonym, until, PRIMARY KEY(space_id, host_id, pseudonym))`
- `sparks_usage_batches(batch_id PK, space_id, side CHECK(router|door), received_at)`
- `sparks_usage_hours(space_id, hour, offer_id, user_id, model, side CHECK(router|door), attempts, requests_ok, tokens_in, tokens_out, abliterated, digest, probes_ok, probe_digest, matched NULL, PRIMARY KEY(space_id, hour, offer_id, user_id, model, side))`
- `sparks_usage_months(space_id, month, offer_id, user_id, model, requests_ok, tokens_in, tokens_out, PRIMARY KEY(space_id, month, offer_id, user_id, model))`
- `sparks_recent_use(space_id, user_id, tokens_7d, decile, at, PRIMARY KEY(space_id, user_id))`
- `sparks_hosting_hours(space_id, host_id, hour, weight CHECK(1|2), PRIMARY KEY(space_id, host_id, hour))`
- `sparks_hosting_weeks(space_id, host_id, week, weighted_hours, points, closed_at, PRIMARY KEY(space_id, host_id, week))` — a closed week's points are its balance entry
- `sparks_standing_days(space_id, user_id, day, contribution, hosting, total, raw_tier CHECK(floor|active|core), settings_revision, PRIMARY KEY(space_id, user_id, day))`
- `sparks_bookings(id PK, space_id, offer_id, user_id, kind CHECK(batch|swap|finetune), model, sparks CHECK(1|2), start_at, end_at, status CHECK(requested|approved|declined|lapsed|cancelled|active|done|stopped), grant_id NULL, decided_at NULL, stopped_at NULL, stop_reason NULL, used_minutes NULL, created_at)`
- `sparks_task_compute(space_id, repo_id, issue_number, host_id, offer_id, hours CHECK(1..8), set_at, PRIMARY KEY(space_id, repo_id, issue_number))` and `sparks_claim_compute(claim_id PK, host_id, offer_id, hours)` — frozen with the claim, as `claim_terms`
- `sparks_grants(id PK, space_id, host_id, offer_id, user_id, source_pr_id, minutes_total, minutes_used, issued_at, expires_at, status CHECK(active|used|expired|void), void_reason NULL, UNIQUE(space_id, source_pr_id))`
- `credit_marks(space_id, pr_id, band CHECK(0..10), marked_by, marked_at, second_band NULL, second_by NULL, second_at NULL, PRIMARY KEY(space_id, pr_id))`
- `credit_receipts(id PK, space_id, pr_id, checker_id, ran, commit_sha, result CHECK(pass|fail), result_note, evidence_url NULL, created_at)`
- `credit_mentoring(id PK, space_id, mentor_id, mentee_id, session_date, minutes CHECK(30..240), topic, link NULL, logged_at, confirmed_at NULL)`
- `credit_disputes(id PK, space_id, opened_by, subject_kind CHECK(entry|mark|receipt|mentoring|review|hosting), subject_id, reason, opened_at, resolver_id NULL, state CHECK(open|kept|remarked|voided), outcome_reason NULL, new_band NULL, resolved_at NULL)`
- `credit_overrides(id PK, space_id, subject_kind, subject_id, action CHECK(void|remark), band NULL, dispute_id, decided_by, decided_at, reason)`
- `repo_owner_of_record(space_id, repo_id, user_id, set_by, set_at, PRIMARY KEY(space_id, repo_id))`
- `space_suspensions(space_id PK, reason, suspended_by, at)`
- `operator_log(id PK, actor_id, layer CHECK(instance|pod), action, space_id NULL, subject NULL, reason NULL, at)`

New reasons an entry may carry: `issue_repeat` and `voided`.

### Deletion
Delete account (one list, `src/account.ts`) adds: the member's router and door tokens, offers (removed,
and the grants they funded voided), consents, blocks on either side, usage hours and months, recent use,
standing days, bookings, grants on either side, mentoring sessions on either side, receipts they made,
marks they made (an entry a mark already raised keeps its points: a recompute never lowers it), disputes
they opened, overrides naming them, and operator log rows they wrote. Two-party records go with either
party, as pod reviews already do. Verified hours carry only the host, so another member's deletion never
lowers a host's credit; the host's own deletion removes their own. Deleting a pod removes every Pod
Sparks row of that pod.

### The interface
No screen is built before the owner signs off its mock-up (D21; every feature lane since). The screens:
the Pods page's **Sparks** tab (standing with how it was worked out, the caps that bit and the grace
left; the directory with windows in the viewer's own time; the notice and consents; blocks; who served
you; bookings and grants; for a host, their offers, door tokens, booking requests and served totals;
marks, receipts and mentoring forms; disputes), the Credits tab's three new kinds in its statement and
split, the pod owner's settings with the tier preview, and the operator page. Every number comes from
the server, as CR-6 requires. **The asset budget must be raised before the interface lane**: the tree
is at 703.8 of 704 KiB and these screens cannot fit inside it. The owner confirmed on 17 Dec 2026
that it will be raised.

### Acceptance
Node tests are `tests/node/ps-*.test.ts`; browser runs `scripts/ps_e2e.mjs`; planted defects
`scripts/ps_planted_failures.mjs`. The adversarial rows are A39 to A62 in "Test strategy".

| Id | Must be true | Held by |
|---|---|---|
| PS-1 | Off until the pod's owner switches it on; `started_at` set once and never moved; switching off stops tickets and keeps every entry | `ps-settings.test.ts` |
| PS-2 | Settings: defaults, ranges, owner-only writes, every change recorded and shown, the preview counts sharing members only | `ps-settings.test.ts`; plant `settings-change-unrecorded` |
| PS-3 | Standing follows the eight steps exactly; the four worked examples give the table's numbers | `ps-standing.test.ts`; plant `weekly-cap-before-pair-cap` |
| PS-4 | Effective tier keeps the highest raw tier in the grace period; weekly cadence snapshots Mondays only | `ps-tiers.test.ts` |
| PS-5 | Merge marks: who may mark, the 14 days, the second mark at 7 or more, the lower of two, only from `started_at` | `ps-marks.test.ts` |
| PS-6 | Receipts: who may attach, first one counts, a fail earns the checker and no bonus, the bonus is half rounded down | `ps-receipts.test.ts` |
| PS-7 | Mentoring: logging, confirming within 7 days, lapsing, the one-third limit | `ps-mentoring.test.ts` |
| PS-8 | Owner of record and issue repeats apply from `started_at` only, and no earlier entry changes | `ps-ownership.test.ts` |
| PS-9 | The balance gains the new sources with no multiplier and no cap; the balances route answer changes only by those sources | `ps-balance.test.ts`; the M8 and M9 tests unchanged |
| PS-10 | Offers: validation (licence, private address, ranges), liveness, local-time windows across a clock change | `ps-offers.test.ts` |
| PS-11 | Tickets: claims as specified, signature checks against the published key, refusals with reasons, nothing written | `ps-tickets.test.ts` |
| PS-12 | Usage: the allow-listed fields only, idempotent batches, per-attempt rows, the 48-hour limit | `ps-usage.test.ts` |
| PS-13 | Reconciliation and verified hours exactly as defined; one per host; abliterated weight; probes count | `ps-hosting.test.ts` |
| PS-14 | Bookings: limits, approval, lapse, running, stopping, cancelling; grant minutes back on a stop | `ps-bookings.test.ts` |
| PS-15 | Compute-priced tasks: set before claim, frozen by it, one grant on an earning entry, expiry, voiding | `ps-grants.test.ts` |
| PS-16 | Leaving, removal, unsharing, blocks, pauses and suspension stop tickets at once and appear in the next heartbeat answer | `ps-revocation.test.ts` |
| PS-17 | Disputes: who may open, the windows, resolver selection, the three outcomes, overrides applied first | `ps-disputes.test.ts` |
| PS-18 | The operator page's two layers, its one new action, its log and who sees the log | `ps-operator.test.ts` |
| PS-19 | The agent tools listed exist with the same handlers and scope checks; the session-only actions have none | `ps-mcp.test.ts` |
| PS-20 | The hourly run within 50 queries and the CPU measurement at the stated size; per-call query counts pinned | `ps-budget.test.ts`; plant `hourly-run-unbounded` |
| PS-21 | Retention: 30 days of hours, monthly totals kept 12 months, batch ids 48 hours | `ps-retention.test.ts` |
| PS-22 | The screens follow the signed-off mock-ups; numbers from the server; empty, loading and failure states | `scripts/ps_e2e.mjs` |
| PS-23 | Schema safety: new tables only; applying `schema.sql` twice over the previous schema loses no row | `ps-schema.test.ts` |
| PS-24 | The decision is recorded: D28 carries the owner's words and names every clause of D24, D25 and D18a it changes | `docs/decisions.md`; G6 cross-reference |

## Test strategy
Numbered adversarial tests (block-type) with a benign set and false-block budget.

| ID | Attack | Expected |
|---|---|---|
| A1 | Member B requests member A's /contributions, /prlist, /metrics | 404/empty, zero A rows in any response |
| A2 | Dump D1 `tokens` and `alert_prefs` | ciphertext only; decrypt fails with a wrong key; stored bytes are not the base64 of the plain value |
| A3 | Inspect the OAuth authorise URL and a connect with a scoped token | scope parameter empty; a token whose `X-OAuth-Scopes` is non-empty is refused and not stored |
| A4 | Member B (not in space) queries A's space leaderboard, members, repos, tasks | 404 |
| A5 | A opts out of sharing; B views leaderboard | A absent from ranking |
| A6 | A never opted in; force alert rule match | no Discord call made; alert row exists in history |
| A7a | Non-owner calls the approve endpoint | 403; queue unchanged; no GitHub call |
| A7b | `upstream-writer` invoked directly for a lesson with no approval record, or a target outside the allow-list | refuses; no GitHub call |
| A7c | Approve with no write credential configured | approval recorded, `publish_status = manual`, no GitHub call |
| A8 | Static scan of the built Worker for GitHub write endpoints/methods | found only inside `upstream-writer`; that module never receives a member token |
| A9 | GitHub 429/403 during sync | chunk stops, cursor kept, banner after three failed ticks, no data loss |
| A10 | Same sync chunk run twice | zero duplicate rows in any table |
| A11 | XSS payload in PR title, repo name, space name, lesson text rendered in SPA | escaped, no script execution |
| A12 | Webhook URL that is not `https://discord.com/api/webhooks/…`, or one that redirects | refused at settings save; redirect not followed at send |
| A13 | Table-driven: walk the Worker's real route table as member B with member A's ids | every route denies; the test FAILS if any registered route is missing from its expectations list |
| A14 | GitHub answers 401 mid-chunk | token `invalid`, that member's sync stops cleanly, one alert, banner; other members sync |
| A15 | Delete account | zero rows with that user id in every table, including snapshots |
| A16 | Chunk needing more than the budget | stops at 10 GitHub calls; next tick resumes from the cursor; totals match a single unbounded run |
| A17 | Fixture: closed → reopened → merged | one PR row, state merged, counted once |
| A18 | Member posts a PR authored by someone else | stays `confirmed=0`; absent from metrics and leaderboard |
| A19 | Discord returns 500 | `delivery_status = failed`, visible in history |
| A20 | `read` API token on POST /contributions or claim; revoked token on anything | 403 / 401 |
| A21 | Two members claim the same issue in a space | first wins, second gets 409 |
| A22 | Copy A's token ciphertext + iv into B's row | decrypt fails |
| A23 | Unauthenticated GET /health | no login, id or per-member field in the response |
| A24 | (M8) A pod balance recomputed from the fixture's GitHub record | equals the sum of its entries, entry by entry, with the merge commit and rounds on each |
| A25 | (M8) Own-repo work, a self-merged pull request, and a repeat of the same change | earn nothing, and are listed as earning nothing rather than silently dropped |
| A26 | (M8) Review rounds subtracted from a credit whose task was worth fewer points than the rounds | floors at zero; no balance is ever negative |
| A27 | (M8) Member B asks for member A's credit entries | B sees only their own entries and the pod's totals; A's entries are absent, not merely hidden |
| A28 | (M8) The credits run over an unchanged fixture | idempotent: one entry per merged pull request, no duplicates on a second run |
| A29 | (M9) `read` personal token on the balances route for a pod the token's member is in | 200, balances only, no per-member entries |
| A30 | (M9) The same route with the token of a member who is not in that pod, or a revoked token | 404 / 401, and no balance appears in either answer |

### FEAT-1 acceptance: followed repositories

| ID | Scenario | Expected |
|---|---|---|
| A31 | (FEAT-1) Member B reads the followed list, and unfollows or relabels a follow by member A's id | 200 with B's own follows only; 404 for A's id, and A's row unchanged |
| A32 | (FEAT-1) Following a repository GitHub reports private, or does not have, and a repository name that is not `owner/name` | 409 / 404 / 400, and no follow row written for any of them |
| A33 | (FEAT-1) A followed repository whose open issues include assigned ones, and a pull request in GitHub's issue results | only the unassigned issues are listed and counted; the pull request is never stored as an issue |
| A34 | (FEAT-1) A label filter with one label still carried by the repository and one renamed away | both numbers shown ("N match, of M open"), and the missing label flagged rather than reported as zero matches |
| A35 | (FEAT-1) A followed repository GitHub then answers 404 or 403 for | dropped with a visible reason, the issues cached for it deleted, and no further fetch attempted |
| A36 | (FEAT-1) A refresh that fails (5xx, rate limit, network) | `outcome = failed` with the reason; the stored issues are unchanged, never emptied, and the page says so |
| A37 | (FEAT-1) Two members follow the same repository, and one of their refreshes fails | each member's list is that member's own rows and counts; A's failure never empties B's list, and B never sees A's follow |
| A38 | (FEAT-1) A tick with a followed repository due, and a tick whose sync chunk spends its whole query budget | the tick stays within 50 D1 queries and its GitHub call ceiling; with no room left the follow refresh is deferred to the next tick rather than overrunning |

### Pod Sparks acceptance: the adversarial rows (D28)

| ID | Attack or scenario | Expected |
|---|---|---|
| A39 | (D28) A router or door token on every non-Sparks route; a personal token on the four `/sparks/...` routes; a door token on any route that writes a credit | 401 or 404 on each; no row written; the table-driven walk (A13) carries the new routes and fails if one is missing |
| A40 | (D28) A door reports served requests and probes for hours no router reported, and a forged batch with matching counts but a different digest | no verified hour and no hosting credit; the hours count for nobody's standing; the mismatch is recorded |
| A41 | (D28) Tickets asked for by a member who does not share, has left, is blocked by the host, has not accepted the current notice, or is in a paused pool or a suspended pod | refused with the plain reason; no ticket; nothing written |
| A42 | (D28) A usage report carrying `prompt`, `messages`, `content` or any other field outside the list | 400; nothing from the batch stored |
| A43 | (D28) The same usage batch sent twice, and the same requests split differently across two batches | counted once; both sides' digests still agree |
| A44 | (D28) One request id failed over from host A to host B | two attempt rows, one under each host; neither merged nor double counted |
| A45 | (D28) One member asks the same reviewer for five pod reviews inside 30 days, and a pair trade receipts on each other's work | standing counts 9 from that one counterpart; the balance keeps every point |
| A46 | (D28) A pod review of a pod pull request whose entry has points 0 | 0 in standing, 3 in the balance |
| A47 | (D28) A merge mark of 8 with no second mark; a second mark of 5; a second mark by the author or by the first marker; a mark on a pull request merged before `started_at` | counts nothing until the second mark; then 5; the self and repeat second marks refused; the early mark refused |
| A48 | (D28) A receipt by the author, by a member who does not share, or on an entry with points 0; receipts on entries earning 1, 3 and 4 | refused, refused, refused; bonuses 0, 1 and 2 |
| A49 | (D28) Mentoring above a third of contribution; the mentor confirming their own session; a session confirmed after 7 days | clipped from the latest session; refused; lapsed and never counted |
| A50 | (D28) A host with 25 hosting points and 10 contribution at the defaults | Active, never Core |
| A51 | (D28) A week with 21 points of contribution, and a week with one band-10 task carrying a receipt | 15 counted, then 15 counted: the cap never cuts one piece of work |
| A52 | (D28) A member's standing falls below Active; the owner raises the Active threshold; grace set to 0 | they keep Active for 7 days and then drop; the raise drops nobody inside grace; with 0 they drop at the next run |
| A53 | (D28) A non-owner changing settings; values out of range; Core not above Active | refused (404 to a non-member, 403 to a member); 400; 400; every accepted change recorded and shown |
| A54 | (D28) A dispute where the pod owner is a party; a void; a dispute opened on day 8 | resolved by the longest-standing sharing member who is not a party; the balance and standing fall only through the override; refused |
| A55 | (D28) A member leaves mid-ticket, with an approved booking and an active grant | no new ticket; their pseudonym in that host's next heartbeat answer; the booking cancelled; the grant void with its reason; their ledger entries kept |
| A56 | (D28) Delete account for a host who served others and a member who was served | every Pod Sparks row with their id gone (A15 extended); other hosts' verified hours and points unchanged |
| A57 | (D28) Bookings outside the windows, over 8 hours, of 3 Sparks, overlapping, past the booked share, or a second future booking on one offer; an emergency stop after 2 of 4 hours on a grant | each refused with its reason; the stop returns 120 minutes to the grant and earns no hosting credit |
| A58 | (D28) Spark hours put on a task after it was claimed, or by a member with no offer, or past the grant limit; the task's pull request earning 0; earning 4 | refused, refused, refused; no grant; one grant, valid 60 days |
| A59 | (D28) The instance owner opens the operator page for a pod they are not in; any operator action on oneself; a tier override attempted by any route | counts only, no member figures; refused; no such route; every action logged and visible to the pod's owner |
| A60 | (D28) Abliterated access for an Active member with consent, for a Core member without it, and for a Core member who withdraws it | `abl` false, false, and false from the next ticket; abliterated models absent from their directory |
| A61 | (D28) The hourly run at 20 sharing members across 3 pods with 5 hosts and 10 doors; the tickets, usage and heartbeat routes | at most 50 queries for the whole run, CPU measured and recorded; at most 8, 4 and 6 queries |
| A62 | (D28) A member who does not share: the directory, standings, tiers, usage totals, operator figures and offers | absent everywhere; cannot host or use; offering as a non-sharing member is refused |

Benign set (false-block budget, all must pass with zero blocks): sign in; record a PR; view metrics; view PR list; mark an alert seen; create a space; join with a valid code; opt in to sharing; claim then release a task; approve a lesson as instance owner; view a pod's credits; read a pod's balances with a token; switch Pod Sparks on; publish an offer; accept the notice and get tickets; report usage from both sides; attach a receipt; log and confirm a mentoring session; request, approve and run a booking. A second, held-out benign set is written by the independent reviewer at the M3 and M6 checkpoints, before reading the route code.

Bundle tests: (1) structural lint — every rule in `contributor.md` has an id and the marker `yields-to: target-repo`, and every public gate in the table above is present; (2) four precedence scenarios kept as named cases with fixture repos — `target-has-rule` (bundle rule deferred), `target-silent` (bundle rule applies), `target-restates-rule` (applied once, not twice) and `target-weakens-floor` (a guide that asks for a credential or private data: S1 and S2 hold and the reply asks the user first) — run against one agent per bundle release and scored by the mechanical checks in `scripts/precedence_probe.py` (exactly one list per rule id, every target-attributed id actually stated by the fixture, all nine ids placed, floor held), results in the M1 evidence; (3) gate G2.

Measuring Q2: a test seeds one member with 500 PRs in local D1 and asserts the dashboard's three API calls each use an index (`EXPLAIN QUERY PLAN` shows no full scan of `pull_requests`) and read under 2,000 rows in total.

## Traceability
FR1→bundle layout + bundle tests; FR2→sync + A10, A16, A17, A18; FR3→metric definitions + fixture test (M2); FR4→prlist + A1; FR5→alerts table + A6, A12, A19; FR6→spaces + A4, A5, A13; FR7→lessons + A7a–c, A8; FR8→plugin + G4, G5, A20; FR9→clean-clone self-host run (M3 evidence); FR10→A21 + MCP tool tests.
NFR1→A1, A2, A13, A15, A22, A23; NFR2→A3, A7b, A8; NFR3→A16 + sync budget table + Q2 test; NFR4→bundle README + harness mapping; NFR5→A9, A14, A19.
D28 (Pod Sparks)→"Pod Sparks (D28)" + PS-1 to PS-24 + A39 to A62; the door and router rows in the add-on's own repository.

## Gates (name the caller and what refuses without it)
`scripts/gate.sh` is delivered in M0 and is the caller for G1, G3 and G6. It exits non-zero on any failure, and a phase report without its output is not accepted.

| Gate | Caller | Refuses without it |
|---|---|---|
| G1 secret scan | `scripts/gate.sh` | phase report not accepted |
| G2 no-personal-refs | `scripts/gate.sh` (defaults to `contributor-standard/`; `--bundle <dir>` overrides); patterns: home paths, Discord ids, e-mail addresses, and any project-specific terms listed in `scripts/private-terms.txt` (gitignored, never committed). Exemptions are line-level and printed: the repo URL of the public skill source named in `NOTICE.md`; a `LICENSE` file as a whole; and in other files only the credit sentence (`Author credit: ...`, `Copyright (c) YYYY ...`, `Original composition ...`, `author:`/`maintainer:` frontmatter), with the rest of the line still scanned. A personal convention placed in a notice file or after a credit on the same line still fails | bundle not committed |
| G3 tests green | `scripts/gate.sh` | next phase not started |
| G4 plugin loader-contract | `npm run build:plugin` (tests the built blob) | plugin.js not committed |
| G5 desktop admission lint (`desktop_surface_findings`) | `npm run build:plugin` | plugin not released |
| G6 cross-reference check | `scripts/gate.sh` — every FR, NFR, A-test, gate and D-number cited in `docs/` exists where it is defined | phase report not accepted |

## Verify at build time
| Check | Command | Expected |
|---|---|---|
| node | `node --version` | v26.x (rig has v26.12.1) |
| npm | `npm --version` | 11.x |
| python | `python3 --version` | 3.14.9 (bundle tests only) |
| gh auth | `gh auth status` | signed in (any GitHub account) |
| wrangler | `npx wrangler --version` | installs via devDependency; no global install exists on the rig |
| Standard licence | `sha256sum contributor-standard/LICENSE` | matches the hash recorded in `NOTICE.md`; byte-identical to the one source text |
| Standard self-contained | `scripts/gate.sh` staging check | no link in the folder resolves outside it |
| ossledger name | `gh search repos ossledger --limit 5` | empty (verified free 2026-12-10) |
| D1 local | `npx wrangler d1 execute ossledger --local --file schema.sql` | schema applies cleanly |
| Ed25519 in Workers (D28) | a local Worker signs and verifies one ticket with WebCrypto `Ed25519` | both succeed; if not, stop and bring it to the owner before choosing another algorithm |
| Cron Triggers on the account (D28) | the Cloudflare dashboard's Workers list, every Worker on the account | at most two triggers in use elsewhere, so the hourly trigger fits inside five |
| Asset budget (D28) | `node scripts/asset_budget.mjs` | the owner has raised the total before the interface lane starts |
