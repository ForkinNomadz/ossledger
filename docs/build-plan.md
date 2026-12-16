# Build plan and status — OSSLedger + OSS Contributor Bundle

Built in phases. Each phase had its own acceptance tests, and the gate (`scripts/gate.sh`) had to
pass before the next one started. Everything through M8 is built and tested. M9 is designed and waits
on its own repository.

## M0 — Preflight
Worker skeleton with `/health`, the D1 schema applied locally, `scripts/gate.sh` (G1 secret scan,
G3 tests, G6 cross-reference), a read-only CI workflow, and the CPU measurement behind the sync
budget.

## M1 — Contributor Standard
`contributor-standard/`: one persona (`oss-contributor`), thirteen member skills, `contributor.md`
with target-repo-first precedence, the structural lint (G2) and the no-copy check.

## M2 — Platform core
Ledger and metrics: the full schema, contributions, the chunked and resumable GitHub sync (discover
and detail phases, per-run budget), the metrics engine and the pull-request list.

## M2u — Dashboard interface
The real interface: shell and menu, three themes (Riso, Ember, Tide) in dark and light, Overview,
Pull requests (five groups, detail drawer, follow-up draft) and Stats, with Snooze and handled (D22).

## M3 — Multi-user auth
No-scope GitHub OAuth with a state check and scoped-token refusal; sessions; personal API tokens;
encryption; the per-route scope rule; token-failure handling; disconnect and delete-account;
Settings; `/health`.

## M4 — Pods (group spaces) and leaderboards
Spaces, invite codes, sharing preferences, the weekly leaderboard snapshot with frozen weeks, and
the Pods pages: activity, metrics, leaderboard, repos and members.

## M4b — Shared tasks + MCP
Find work across a pod's repositories, claims with their lifecycle rules, followed repositories
with label filters, and the `/mcp` endpoint.

## M5 — Alerts
Alert rules (review, comment, close, stale, claim, CI), dashboard history, opt-in Discord delivery
through a member webhook, and follow-up reminders.

## M6 — Lessons loop
Private lessons ledger, opt-in anonymised drafts, the approval queue, and `upstream-writer` — the
only GitHub write path, with an approval record and an allow-list.

## M7 — Hermes Desktop plugin
`desktop/`: one self-contained `plugin.js` blob; own PRs, pending alerts and the leaderboard
snapshot inside Hermes Desktop, with a read-only personal token.

## M4c — Repo rotation (D23)
Turns offered nightly; the "Who's next" forecast; turn length of 1, 2 or 4 weeks; extensions; skip
and not-now; the starvation guard; the rotation view in Pods, and the same actions over MCP.

## M8 — Credits (D24)
Per-pod, earn-only balances; points from a mapped label or set on the task; review rounds
subtracted; one entry per merged pull request; the statement, the audit view and the week history.

### M9 — Inference access (D25) — built in its own repository
- Depends on: M8.
- In this repository: the read-only balances route for a pod, behind a `read` personal token,
  covered by the scope test.
- A member who does not share with the pod (not opted in, or left) is not in the route's answer: the add-on cannot order them until they opt in, and must treat their absence as not eligible, never as a zero balance. The route's exact wording is in `docs/tech-spec.md`, "Balances route (M9, D25)".
- In the add-on's repository: its own plan, threat model and tests. It is not started until the four
  open points in D25 are settled with the owner.

## Later features

Built after the phases above, each with its acceptance rows in `docs/tech-spec.md` written before
the code: the peer review screen and nested menu (D21, D22); the Credits and Rotation screens (D24,
D23a); the page audit fixes; the pod Discord channel (D26); the extended MCP tools (D18a); the
themed tours, the sidebar and the How it works reader (D27); the Activity, Metrics and Leaderboard
tabs.
