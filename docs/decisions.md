# Decisions — OSSLedger + OSS Contributor Bundle

Decisions are BINDING and win every conflict. Items marked PROPOSED are defaults: nothing that depends on one is published or deployed until it has been settled.

Recorded from 2026-12-10 as the project was planned and built. D1–D13 were taken at the start; D14–D19 followed the same day with the pre-build corrections, and all are binding. Later decisions carry their dates. Open questions are listed in `docs/prd.md`.

## D1 — Project shape: BOTH layers
A public knowledge bundle (the Contributor Standard, shipped in this repo since D20) AND a hosted platform (dashboard + metrics + alerts). Neither layer replaces the other.

## D2 — Bundle form: contributor persona bundle
Persona + skills, harness-installable, following the agent-personas repo's own layout (see tech-spec). The three educational reference repos (Syknapse/Contribute-To-This-Project, freeCodeCamp/how-to-contribute-to-open-source, danthareja/contribute-to-open-source) inform the persona's knowledge. Their ideas are restated in our own words with links; no text is copied (the freeCodeCamp guide is CC-BY-SA-4.0 and cannot be copied into an MIT repo). No parallel docs site.

## D3 — contributor.md precedence
The bundle ships its own `contributor.md` that hard-codes the precedence order: the TARGET repo's CONTRIBUTING.md / contributor rules win first; the bundle's collection (gates, etiquette, standards) fills gaps only where the target repo is silent.

## D4 — Data: hybrid ledger
A D1 (SQLite) database records contribution events as they happen; a GitHub sync keeps PR states honest. The sync runs in small resumable chunks, not as one daily job (the free tier allows 50 outbound calls per run). GitHub is the source of truth for PR state; a PR counts toward metrics and scores only once the sync has confirmed the member authored it.

## D5 — Alerts: Discord opt-in + dashboard history
Discord alerts are OPT-IN: a member enables them by saving a Discord webhook URL in dashboard settings. The dashboard always shows full alert history regardless.

## D6 — Rework/lessons: public principles + private ledger
The public bundle carries generic rework principles and checklists. Per-PR lessons (repo, maintainer feedback, outcome) are private data in the platform, feeding back over time.

## D7 — Audience: generic public persona + private overlay
One generic persona publishes. The project owner's personal conventions (sign-off wording, British English rule, personal gates) live in a private overlay only their agents load. The bundle is the standard for a private Discord group of users contributing to each other's repos, for the group's own private repos, and for any outside OSS project — newcomers and experienced members alike. (The bundle works on private repos because it runs in the member's own agent. The platform's ledger does not read private repos in version 1 — see D14.)

## D8 — Dashboard multi-user from day one
Each member signs in with their own GitHub account; every member sees only their own repos, PRs, issues and alerts. No shared data by default.

## D9 — Hosting: Cloudflare Workers/Pages free tier
Workers + D1 + Cron Triggers + Pages on the free tier. Limits that shape the design (checked against Cloudflare's limits pages, 2026-12-10): 100k requests/day; 10 ms CPU, 50 outbound calls and 50 D1 queries per run; 5 Cron Triggers per account; D1 500 MB per database (5 GB per account), 5M rows read and 100k rows written per day. Tokens stored encrypted. Move to the $5/month Workers plan when either trigger in tech-spec "Sync budget" is hit. GitHub OAuth app under the operator's account.

## D9a — Group spaces (2026-12-10)
Hosted group spaces members subscribe to; opt-in sharing of contribution activity; per-space leaderboards for friendly competition; members create and manage their own spaces (invites, access). Access = hosted URL + GitHub sign-in + invite code. Offline "standard repo" use = clone the bundle, no account needed.

## D10 — Platform repo: public and self-hostable
`ossledger` (name verified free on GitHub, npm, PyPI and the Hermes plugin catalogue, 2026-12-10). The hosted instance is one deployment of the public repo; others can self-host their own group spaces.

## D11 — Lessons upstream: dual targets, opt-in per lesson
Contributor-practice lessons → PR against the agent-personas bundle. Platform bugs/feature gaps → issue/PR against the ossledger repo. Every lesson is opt-in; the instance owner reviews before any PR opens. How the PR gets opened is D15.

## D12 — Hermes Desktop plugin
A Hermes Desktop plugin surfaces the platform inside Hermes Desktop: own PRs, pending alerts, leaderboard snapshot. It talks to the hosted API with the configured platform URL and a read-only personal API token (never a session). Desktop plugin contract: `desktop/plugin.js` is ONE self-contained ESM blob (esbuild bundle, SDK import map only, `export default` present), `dashboard/manifest.json` name matches `plugin.yaml`, loader-contract test + `desktop_surface_findings` admission lint must pass before commit.

## D13 — Positioning vs ContribRadar (found during name check)
Standalone on the gap. ContribRadar (AtharvaAher26/contribradar, MIT, a personal CLI) solves "find work to contribute to" for one person; OSSLedger solves "contribute well and measure it" for a group. No dependency on ContribRadar code. What we borrow is narrowed by D16.

## D14 — No private repos in version 1 (owner, 2026-12-10)
The ledger reads public GitHub data only. Sign-in requests NO OAuth scopes, so a member's stored token can read public information and nothing else, and cannot write anywhere. Private-repo tracking is deferred; if wanted later it goes through a GitHub App with read-only permissions (ADR-0005), never through a wider OAuth scope.

## D15 — The platform opens the lessons PR itself, through a scoped permission config (owner, 2026-12-10)
After the owner approves a lesson draft, the platform opens the PR. It does so with one instance-level write credential, separate from every member token:
- configured by the instance owner, held as a Workers secret, never in the database;
- limited to an allow-list of target repos (configured per instance) with only the permissions needed to push a branch and open a PR;
- used by one module only, which refuses unless an approval record exists for that exact draft.
If the credential is not configured, approval still works and the draft is offered for manual opening. Self-hosters configure their own targets or leave it off.

## D16 — The "pipeline" becomes shared task claims (owner accepted, 2026-12-10)
Background: ContribRadar tracks each issue a user is interested in through stages (found → saved → claimed → PR opened → changes requested → merged, or dropped). D13 originally borrowed all of it, but the design never used it.
Decision: keep only the part a group needs — claims.
- A space lists the repos its members contribute to. Members see the open issues across those repos.
- A member claims an issue; nobody else in the space can claim it until it is released or expires.
- From there the state moves by itself from the GitHub sync: claimed → PR opened → changes requested → merged, or dropped.
- "Found" and "saved" are personal bookmarking; they are dropped.
Why: (1) two members picking up the same issue is a real cost in a group that contributes to each other's repos, and nothing else in the design prevents it; (2) it is what the shared task finder in D18 needs to stand on; (3) only claim and release are manual, so it stays accurate without upkeep; (4) personal issue-finding on outside repos is ContribRadar's job, and we chose not to compete there.

## D17 — Licence (owner accepted, 2026-12-10)
Owner direction: open source, but not simply MIT — changes should come back upstream. The repo root carries the official AGPL-3.0 text as `LICENSE`.
- Platform (`ossledger`): **AGPL-3.0-or-later**. Anyone may use, self-host and modify it; anyone who runs a modified copy for other people must publish their changes under the same licence. It is the standard open-source licence for hosted apps that stops closed forks.
- What no open-source licence can do is force someone to send a pull request to us. AGPL makes their changes public so we can take them; a CONTRIBUTING file asks for upstream PRs as the norm, with a Developer Certificate of Origin sign-off.
- Bundle: when it lived in `agent-personas` it shipped under that repo's MIT licence; since D20 the Standard lives in this repo, in `contributor-standard/`, with its own MIT licence.
- Desktop plugin folder: MIT, so it can sit in the Hermes plugin catalogue without licence friction. The folder carries its own `LICENSE` and the root README says which licence covers what.

## D18 — Shared task finder over MCP (owner idea and placement accepted, 2026-12-10)
One MCP endpoint on the same deployment, so any member's agent can ask: what is open across our space's repos, who has claimed what, what are my open PRs and alerts — and can claim or release a task. Built after group spaces (phase M4b). Depends on D16 and on personal API tokens.

## D18a — The agent endpoint covers every member action (owner, 2026-12-15)
The owner approved: *"Extend MCP to the new features: credits, the rotation forecast and extensions, pod review requests (ask, take, finish) and the activity timeline, so agents can do everything a member can."* Every tool calls the same REST handler and the same scope check as the browser, so an agent never sees or does more than the member could. Pod review writes accept a read-write personal token (the FEAT-2 lane kept them session-only pending this decision). Every write tool call is recorded in `mcp_calls` — the member gets the credit and answers for the result (D23). The activity timeline tool is deferred to the merge with FEAT-AML, which is building its route in parallel.

## D19 — Defaults (owner accepted, 2026-12-10)
- M0 runs local checks only; the first CI run happens at the owner's first push.
- Instance owner = the GitHub account id set in the deployment's config. Space owners never see members' lessons.
- Leaderboard: a PR the member merged themselves in a repo they own scores nothing; a lesson counts once the instance owner has approved it.
- A claim with no linked PR after 14 days is released automatically, with an alert to the claimant.

## D20 — One repo, one profile (owner, 2026-12-11). Supersedes the agent-personas placement in D1, D2, D11, D15 and D17
The Contributor Standard lives in this repo, in the folder `contributor-standard/`, and ships with the platform as one public project. The separate `agent-personas` collection is not touched.
- **One profile.** There is exactly one persona, `oss-contributor`, and one bundle. Every skill the Standard needs is inside the folder, so it installs and works without any other repo.
- **Skills come from four kinds of source, all rewritten for a public reader:** (a) the three skills written in M1; (b) skills already public in agent-personas (MIT, same author), copied in with a line saying where they came from; (c) the operator's private contribution skills, used as source material and rewritten generic — never copied verbatim, because they carry private names, paths and infrastructure; (d) ideas from the three reference guides, restated, never copied (D2).
- **Size.** At most **13** member skills (amended 2026-12-11, owner: M1d adds `oss-evidence-review`, so reviewing someone else's pull request - and checking findings that arrived from elsewhere - is now in the Standard). Maintainer *actions* (merging, closing, labelling, requesting changes) and operator-specific automation (scheduled jobs, private pipelines) stay out.
- **Licence.** `contributor-standard/` carries its own MIT `LICENSE`, so people can copy the skills into their own agent setups. The rest of the repo stays AGPL-3.0-or-later (D17). The root README says which licence covers what.
- **Status.** Published as an early draft, labelled "not benchmarked": no claim about how much it helps until it has been tested against a plain agent. A tested version may be published separately later.
- **Lessons upstream (D11, D15).** Both lesson targets are now this one repo: practice lessons open a PR against `contributor-standard/`, platform lessons against the app. The write credential's allow-list is this repo only.
- **Private overlay (D7)** is unchanged: personal conventions stay out of the public folder.

## D21 — The interface design (owner signed off, 2026-12-11)
The reference is `design/` (see `design/README.md`). It wins over any earlier description of the dashboard.
- **Pages, in this order:** Overview, Pull requests, Find work, Pods, Stats, then Lessons, Alerts, Settings. Plain wording, visible actions, no private nouns. A page appears in the menu only once the phase that feeds it has landed.
- **Overview** answers two questions in order: what needs me now, and what should I pick up next.
- **Pull requests** are grouped by what they wait for: Needs you, Waiting on maintainers, In your own repos, Finished, Hidden. The state and reason come from the whose-move rules already in the platform. Open pull requests in a repository the member owns are their own group and never count as waiting on anyone.
- **Three themes, all kept, chosen in Settings: Riso (default), Ember, Tide.** Each has a dark and a light mode. The choice belongs to the member: stored on the device until accounts exist (M3), with the account after.
  - **2026-12-13 (owner): the default is Riso dark.** A device with no choice and no account choice opens Riso in dark mode, signed in or signed out. A stored choice still wins, and Ember and Tide keep their own dark defaults.
- **2026-12-13 (owner): Pods is always in the menu, and the pod features are explained without a pod.** This overrules M4's "Pods appears only in a pod" (the no-dead-button rule): a member with no pod could not see that the leaderboard, rotation, peer reviews or credits existed. Discoverability wins. The Pods page explains the four features, with an example each, and offers create-or-join.
- **Motion is part of the design:** a live background per theme, page-arrival choreography, charts that fill as they scroll into view, a gliding marker on menu and tabs, a loading bar on page change, real progress on sync and import.
- **Limits that are not negotiable:** readable text always sits on a surface; reduced-motion and no-WebGL both work; nothing is loaded from another origin; contrast meets AA.

## D22 — Product additions agreed during the design work (owner, 2026-12-11)
- **Snooze and handled.** A member can hide an open pull request for 3 days, or mark one that needs them as handled. Both are listed under Hidden and can be brought back. A handled item returns by itself when something new happens on it.
- **Follow-up reminder.** A per-member threshold, default 14 days. Past it, a pull request waiting on a maintainer offers a drafted follow-up to copy. The platform never posts to GitHub.
- **Followed repos.** A member follows repos; Find work lists their open, unassigned issues with one total and a per-repo breakdown. An optional label filter per repo, off by default, matches any chosen label, always shows "N match, of M open", and flags a label that no longer exists instead of showing zero. This is per member and separate from a pod's repo list (D16).
- **Pods** is the interface word for group spaces (the table stays `spaces`). A pod shows: members' open pull requests (activity), the pod's combined and per-member figures (metrics), the leaderboard, claimed work, review requests, the pod's repos, and members with invites.
- **Sharing with a pod is all or nothing per pod.** A member who shares shows everything on the pod pages, including pull requests closed without merging. Private repositories are never included anywhere.
- **Leaderboard score.** Pull requests merged in the window into public repositories the member does not own; a run of near-identical pull requests (same repo, same title once version numbers are removed) counts once; merges in the member's own repositories are shown beside the score and not scored. First-time passes and approved lessons add to it as D19 already says.
- **Pod review requests.** A member can ask their pod to review a pull request before it goes upstream; the reviewer follows `oss-evidence-review`. Nothing is posted to GitHub by the platform.
- **Alerts** also have a page (newest first, filter by kind, mark as read) beside the optional Discord delivery.

## D23 — Repo rotation in pods (owner, 2026-12-11; near-future)
A pod's opted-in repos take turns getting worked on, so no repo is starved and nobody jumps the queue. Idea contributed by a group member.
- **Which repo is next:** the opted-in repo that was served longest ago; ties by repo id.
- **Who gets the turn:** among members who opted in and have not paused, the one with the fewest turns in the rolling window; ties go to whoever waited longest. Never the repo's own owner or maintainers, never someone who has left that repo's rotation, never someone already holding an open turn (one at a time to start).
- **Skip** means leaving that repo's rotation until the member opts back in themselves. It is one-way: the skipper's own repo can still be given to that repo's owner. A skip carries no penalty. The repo owner sees a count of skips, never names.
- **Not now** passes one turn without leaving the rotation, and is capped per window.
- **A turn is a claim** (D16) offered by the platform instead of picked by the member, with its own deadline (default 7 days). If it lapses, the turn returns to the queue, counts as neither a skip nor a contribution, and the repo keeps its place.
- **Credit comes from the evidence, not a sign-off:** a turn counts when its pull request is merged, or when a pod review asked for through the platform is completed. A member cannot credit their own turn.
- **Agents:** a member may hand a turn to their own agent through the MCP endpoint (D18). The member gets the credit and answers for the result.
- **Starvation guard:** when the members able to take a repo's turn drop below a threshold (default 2), the pod owner is alerted. Nothing is reassigned automatically.

## D23a — Rotation: nightly offers and long work (owner, 2026-12-14)
The owner, on the rotation designs: *"Option C, but I don't like the Who's next component; it needs to be improved and also be able to handle long-term projects."* Then: *"Yes, turns should be offered automatically each night."* And on the finished design: *"yes I am happy with both."* D23 is not edited; this records what changed around it.
- **Offers go out every night.** The nightly run (02:00 UTC) offers the next turn in every pod that has a free repository and an able member, by the same function the "offer now" route uses, after lapses and completions are processed. One night offers one turn per free repository the pod has, each to a different able member (a member holds one open turn at a time), so a pod with three free repositories and three able members receives three offers that night. Any member can still send tonight's offer early.
- **Who's next is a forecast, not a guess.** It runs the same rule forward in time and shows the next six offers in order, each with when it goes out, who gets it, why that person, and who is after them. A repository nobody can take tonight is named, with when and to whom it is expected to go. A forecast is an estimate: dates are the latest each can happen, because open turns are assumed to run to their deadline.
- **Long projects.** Each repository's owner sets its turn length - 1, 2 or 4 weeks, default 1 - and it applies to turns offered after the change; a turn already running keeps its deadline.
- **Needing more time.** The member holding an accepted turn extends it by 7 days, at most twice, and only while it has an open pull request linked to its claim (a draft counts): an extension needs visible work, not a promise.
- **Gone quiet.** A turn's last activity is the newest of its accepted time and the last update already stored for its linked pull request - no new GitHub call (D14). At 7 days of no activity the pod sees it; at 14 days the nightly run returns it to the queue exactly like a lapse, so a long project cannot quietly block a repository.

## D24 — Credits (owner, 2026-12-11; near-future)
A points balance for work done for other people in a pod. The idea follows the Overflow project (MIT); no code is taken from it.
- **Per pod.** A member has one balance in each pod. Balances do not transfer between pods.
- **Earn-only.** A balance starts at zero and never goes below it. There is no debt and nothing is "spent" between members.
- **What earns:** a pull request merged into a pod repo the member does not own. The points come from the task: a label on the public issue that the pod maps to 1-10 points, or a value the repo owner sets on the task in the pod. Review rounds are subtracted, to a floor of zero. A completed rotation turn (D23) earns the same way.
- **What never earns:** work in the member's own repo; a pull request the member merged themselves; a run of near-identical pull requests beyond the first (D22).
- **Done when.** A pod task can carry one line saying what finishes it, written by the repo owner before the task is claimed.
- **Traceable.** Every credit records the pull request, the merge commit, the points and the review rounds, so any balance can be recomputed from GitHub's public record. The pod owner has an audit view; members see their own entries.
- **No new GitHub access.** Labels and merges are read from public data. The platform still asks GitHub for no permissions (D14) and installs no webhooks.

## D25 — Inference access by credits (owner, 2026-12-11; near-future; its own repository)
Credits (D24) set a member's priority on idle time on the group's own machines. This is a separate small project that plugs into the platform; it is not part of this repository, because it runs on members' hardware and has different security needs.
- **This repository's part is one thing:** a read-only way for that service to fetch a pod's balances with a `read` personal token.
- **Rules the add-on keeps:** a machine's owner always comes first on their own machine; only idle time is shared; priority is an ordering, not a purchase, so a low balance waits longer but is never locked out; group-owned hardware only. Sharing paid subscriptions or provider API keys between people is out.
- **To settle before it is built:** privacy of prompts on someone else's machine (no logging by default); how point farming is caught; what happens to access when a member leaves a pod; which gateway hands out and meters keys.

## D26 — The pod's Discord channel (owner, 2026-12-15)
*"Today only individuals get alerts, so the group never sees things together. A pod owner would add one Discord webhook, and the pod's channel would get the nightly rotation offers, pod review requests, finished reviews and Monday's leaderboard result."*

- **One webhook per pod, owner only.** The owner adds it on the pod's Members tab, sees which kinds of post it sends (four switches, all on by default: rotation offers, review requests, finished reviews, the weekly result), can send a test post and can remove it. Members see whether the pod has a channel and which kinds it posts, never the webhook. Validation and sealing are the member webhook's: Discord's own prefix only, sealed with `TOKEN_KEY` and the pod's id as additional data, never returned or logged.
- **What is posted.** One short post per event, linking back to the app: tonight's rotation offers in one post; a pod review asked for; a pod review finished; the weekly result after the week freezes, top three with scores and how many members scored, nobody else named. D22 holds: a member who does not share is never named and never counted, and a post about their own request or turn is not sent at all.
- **The night only queues; the ten-minute tick delivers.** A pod with no channel costs the night nothing. Failure rules: 429 waits for `Retry-After`; 5xx/network retries up to five attempts; 401/404 marks the channel broken, alerts the owner and stops posting until it is set up again; posts over 24 hours old are dropped as stale.

## D27 — The tour, the sidebar and How it works (owner, 2026-12-15)
Deploy held until the tour is fixed. *"also we may be to expand the tour out to cover more detail.
additional on the sidebar I dont like the light, theme and tour buttons, I do wish to however
retain the light/dark toggle, and the "how it works" which should both be placed near the bottom
of the side panel. Finally the how it works screen needs re-doing I dont like the current version.
its alot of scrolling, and empty space."* On the topic card: *"Im happy with option A. but I dont
like the main card/component talking through the topic ... it looks or reads a bit 'meh', either
not clear enough or not well explained, too brief."* A1 (Explainer) signed off.

- **The tour.** The spotlight follows its element for as long as a step is open - moved, grown or
  redrawn - with a deterministic browser proof first. The single 18-step tour becomes four short
  themed tours (Getting started, Your pod, Turns and points, Alerts and agents), started from a
  picker on How it works, from Settings, and offered on the first visit to Overview (Getting
  started). Each remembers that it was finished; the picker marks finished tours. The old tour
  rules (focus trap, Esc, Back/Next/Skip, progress, box never over its target, reduced motion)
  hold for every tour.
- **The sidebar.** The Light, Themes and Tour buttons leave the top of the side panel (themes
  stay in Settings). How it works and a light/dark switch (`role="switch"`, `aria-checked`, says
  "Dark" or "Light") sit at the bottom; on a phone they sit together after the page links. The
  sliding marker never sits on a list gap when the current page is in the footer; the footer item
  marks itself.
- **How it works, rebuilt as A1.** A tour picker, then a grouped searchable topic index beside a
  one-topic card (lead, Key numbers, How it works steps, one worked Example with the result line
  emphasised, Good to know, Questions people ask); deep link, Previous / Next through all 15
  topics, "Go to <page> →"; every number still from `HOW_FACTS`.

## D28 — Pod Sparks: the pod's Sparks, shared by merit tier (owner, 2026-12-16; PROPOSED until the cross-review). Amends D24 and D25
**Status: proposal.** The owner's answers below are recorded. A cross-review against another
agent's findings comes next, and the final version follows it; nothing in D28 is built before then.
The review response and the add-on's plan, threat model and draft README are in `docs/pod-sparks/`.

The owner chose Option 1, "Merit tiers", from the third proposal (after two rounds of member
feedback and an independent review that returned CHANGES REQUIRED with three blocking findings).
The owner's answers to the review's open decisions, in their words: *"1. per-pod setings we need to
come up with a default and allow the defaults to be set as config by pod owner. 2. bans as proposed -
1.5x with reprooduction receipts. 3. think carefully on this and put a placeholder based off best
judgemen 4. no abilierated models should be included for the relevant tier only. 5. nothing gets
deffered, no technical debt, 7. yes, but allow it to be configurable 8. this has already been
approved so we can mention/quote in the read me. 9. agree"*. D24 and D25 are not edited; this records
what changed around them. The exact rules, numbers and tests are in `docs/tech-spec.md`, "Pod Sparks
(D28)".

**What changes in D24, D25 and D18a**
- **D25, "this repository's part is one thing"** is replaced. OSSLedger now holds the credits and
  tiers, the directory of hosts, the usage ledger, the access tickets, consents and blocks, bookings
  and compute grants, disputes and the pod's Sparks settings. The add-on keeps its own repository, as
  D25 says (owner, 2026-12-11: *"small repo that plugs in"*): the door on each host and the router on
  each member's machine. The add-on's repository is in the ForkinNomadz organisation under
  AGPL-3.0-or-later (owner, 2026-12-17), following D17's direction. The balances route stays as it is.
- **D25, "a low balance waits longer but is never locked out"** holds for every shared model: every
  offer serves every tier, with a guaranteed share for the lowest. It is replaced for one class of
  model only: **abliterated models are served to Core members only** (owner answer 4).
- **D25's other rules hold:** a machine's owner always comes first, and that includes a fixed window;
  only time the owner is not using is shared; priority is an order, never a purchase; group-owned
  hardware only; no sharing of paid subscriptions or provider keys.
- **D25's four open points are settled:** prompt privacy (below); point farming (the caps, marks and
  disputes below); leaving a pod (access ends within one ticket lifetime, at most 15 minutes, and at
  once on any door that has polled since); keys (OSSLedger signs short-lived tickets, hosts check them
  without calling back, and a member's personal token never leaves their machine).
- **D24, "traceable ... from GitHub's public record"** is restated: **every credit has a stored
  evidence record.** Credits that come from GitHub are still recomputed from GitHub; hosting, check
  and mentoring credits are recomputed from their own evidence rows.
- **D24, "what earns"** is extended: a band marked after merge on a pull request that had no price
  (only for pull requests merged after the pod switched Pod Sparks on), hosting, reproduction checks
  and mentoring.
- **D24, "a recompute never lowers an entry"** holds, with one recorded exception: the outcome of a
  dispute (a re-mark or a void), decided by a resolver who is not a party to it.
- **D18a, "agents can do everything a member can"** holds, with a carve-out: consent, blocks, marks,
  confirming a mentoring session, approving a booking, putting hardware behind a task, resolving a
  dispute and changing pod settings are done by a person in a session. Every other Pod Sparks action
  and read has an agent tool.
- **D9:** a third Cron Trigger (hourly) is used, three of the five.

**The rules**
- **Standing and tiers.** A member's standing is what they earned in the pod in the last 30 days,
  after caps. Floor is every member who shares with the pod; Active and Core need the pod's
  thresholds; Core also needs at least half its threshold from contribution rather than hosting, so
  hosting alone reaches Active but never Core. Tiers are worked out daily and a member keeps the
  highest tier they held in the grace period. Credits are never spent: standing sets an order and a
  model class, and using the pool lowers nothing.
- **Per-pod settings, set by the pod's owner, with defaults:** Active 10, Core 30, weekly cap 15,
  worked out daily, 7-day grace (owner answers 1 and 7). Every change is recorded and shown to the
  pod's members with the old and new value; the grace period means no change drops anyone at once.
- **The weekly cap (owner answer 3: a placeholder on best judgement).** 15 points a week from
  everything except hosting, which keeps its own cap of 5. 15 is the largest single contribution the
  standard allows (band 10 with a reproduction receipt), so the cap never cuts one piece of work; it
  only limits stacking. Active is reachable in one good week, Core needs two. The cap applies to
  standing only: the balance keeps every point. To be looked at again with real numbers at week two
  of the pilot.
- **Marking (owner answer 2).** The bands as proposed: 0 nothing, 1 small, 2-3 standard, 4-6
  substantial, 7-10 major. A pull request with a reproduction receipt (someone other than the author
  re-ran its evidence and recorded what they ran and what came out) counts 1.5 times towards standing,
  rounded down; whatever model the author used. A band of 7 or more marked after merge needs a second
  marker. A pod review of a pull request marked 0 does not count towards standing.
- **Anti-farming.** Reviews, checks, mentoring and the receipt bonus from any one other member count at
  most 9 points in 30 days; mentoring counts for at most a third of a member's contribution standing;
  only work merged into someone else's repository earns, and an organisation-owned repository has a
  named owner of record.
- **Hosts.** Each host sets their windows (local time and time zone) or only-when-idle, the models
  (each with its licence), the members they will not serve, and a kill switch. A verified hour is an
  hour in which the host's offer was live and at least one other sharing member's router confirmed it,
  from both sides; counted per host, not per Spark. 1 point per 10 verified hours, at most 5 a week. No
  credential a host holds can write a credit.
- **Abliterated models (owner answer 4).** Core only, only from hosts who list them, only with the
  member's consent to a prompt log kept on the host's machine for at most 30 days and never sent to
  OSSLedger. They weigh double in a member's recent use, and an hour serving them counts double
  towards the host's 10 hours.
- **Whole-Spark booking and compute-priced tasks (owner answer 5: nothing deferred).** A member books
  one or two Sparks for a batch run, a model swap or a fine-tune from the host's own recipe, at most 8
  hours, inside the host's windows, approved by the host. A host may put Spark hours behind a pod task
  before it is claimed; when the work earns, the contributor receives a grant of that host's time,
  valid for 60 days, which books without asking again. A grant is the host's hardware, not credits.
  An emergency stop gives back the unused time and earns no hosting credit.
- **Privacy.** A notice before the first request and whenever it changes. Prompts and answers go
  straight from the member's router to the host and never to OSSLedger, which stores counts only. A
  host can read and alter what passes through its door, and the notice says so. Hosts see a
  pseudonym, not a login. Answers from another member's Spark are untrusted: the router strips tools
  for any host the member has not marked trusted. Usage rows are kept 30 days, then monthly totals; a
  pod owner sees totals only. Using or hosting requires sharing with the pod (D22).
- **Disputes.** A member may dispute their own entries, and the pod owner any entry, within 7 days.
  The resolver is the pod owner, or, when the owner is a party, the longest-standing sharing member who
  is not. Outcomes: keep, re-mark, void, each with a reason.
- **The operator page (owner answer 9).** One owner-only page for OSSLedger and Pod Sparks together.
  The instance layer shows counts and health, never a member's figures in a pod the viewer is not in;
  the pod layer gives a pod owner their pod's controls. No tier override, no action on oneself, and
  every action is logged where the pod's owner can see it. Corrections only add, or void with a reason.
- **Governance.** Pod settings are the pod owner's, recorded and shown. There is no hosts' council.
- **Confirmed by the owner on 2026-12-17:** abliterated models are included for Core only; the
  interface's asset budget will be raised before the interface lane; the add-on repository's home
  and licence as above; the next check is a cross-review against another agent's findings, not a
  second independent review.
- **The pilot.** One month: Loctus's 2 Sparks 07:00-14:00 UK, one only-when-idle host, at least one
  member with no Sparks, the notice and opt-outs first. It stops on any privacy incident, a dispute
  open longer than 7 days, or a host pulling out.

## Build order (binding)
contributor standard (folder in this repo) → platform core v1 (ledger + metrics) → multi-user auth → group spaces/leaderboards → shared tasks + MCP → Discord alerts + lessons-upstream loop → Hermes Desktop plugin. Each phase is test-gated and stops for owner review before the next. Bundle content work may be opened to the group as soon as the bundle skeleton is accepted (it does not depend on the platform).

Near-future, in this order once the phases above have landed: repo rotation (D23, with shared tasks), credits (D24), then inference access (D25, in its own repository), now Pod Sparks as D28 records it: OSSLedger's side in this repository, the door and the router in the add-on's own.
