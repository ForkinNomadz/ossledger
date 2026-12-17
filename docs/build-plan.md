# Build plan and status — OSSLedger + OSS Contributor Bundle

Built in phases. Each phase had its own acceptance tests, and the gate (`scripts/gate.sh`) had to
pass before the next one started. Everything through M8 is built and tested. M9, Pod Sparks (D28),
is a proposal and not started: OSSLedger's side is built here, the door and the router in the add-on's
own repository.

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

### M9 — Pod Sparks (D28; was "Inference access", D25)
- Depends on: M8. D28 settles D25's four open points, so the add-on may start once lane 0 is signed off.
- What it is, the rules and every acceptance row: `docs/decisions.md` D28 and `docs/tech-spec.md`,
  "Pod Sparks (D28)" (PS-1 to PS-24, A39 to A62). The balances route (A29, A30) is unchanged; a
  member who does not share is still not in its answer, and the add-on must read that absence as not
  eligible, never as a zero balance (tech-spec, "Balances route (M9, D25)").
- The add-on's repository carries its own plan, threat model and tests (D25), written in lane 0 and
  checked against the contract in this repository.

**Lanes.** Lane 0 freezes the contract; then two workers can run side by side, one on this
repository and one on the add-on's. Lanes A and E edit the same files (`schema.sql`,
`src/routes.ts`, the deletion list, the tech-spec), so they are one worker's, in order. A build round
is one worker session ending at the gate.

| Lane | What | Depends on | Rounds |
|---|---|---|---|
| 0 | The contract: D28, the tech-spec section, the add-on's plan, threat model and test plan (`docs/pod-sparks/`); the owner's answers (recorded), a cross-review against another agent's findings, then the final version | — | 0-1 (written; cross-review next) |
| A1 | Credits and standing: settings, merge marks, receipts, mentoring, owner of record, issue repeats, disputes and overrides, standing, tiers, the new balance sources | 0 | 3-4 |
| A2 | Access and ledger: router and door tokens, tickets and keys, offers, heartbeat, revocations, usage, reconciliation, verified hours, retention, the hourly run and its budget | A1 | 3-4 |
| A3 | Bookings, compute-priced tasks and grants, the operator page's routes, the agent tools | A2 | 2-3 |
| E0 | Mock-ups of every new screen for the owner's sign-off | 0 | 1 |
| E | The interface, after the owner raises the asset budget | A3, E0 | 3-4 |
| C | Add-on: the door (ticket checks, order and concurrency, owner-first idle detection, kill switch, request filter, probes, reports, abliterated log, booking enforcement) | 0 | 3-4 |
| D | Add-on: the router (tickets, failover, reports, probes, tool stripping, the local log, the notice gate) | 0 | 2-3 |
| H | Add-on: the booking runner (batch, swap, the fine-tune sandbox) | C | 2-3 |
| F | Privacy notice text, install guides, the pilot runbook, the test plan | 0 | 1-2 |
| G | Pilot set-up and the real-machine test, then the month | A, C, D, E, F, H | 1-2 |

**Sizing.** One worker: 21 to 30 rounds after lane 0's cross-review. Two workers: this repository's worker
runs A1, A2, A3 then E (11 to 15 rounds; E0's mock-ups are drawn alongside by the designer) while the
add-on's runs C, D, H and F (8 to 12), then both meet for G: about 12 to 17 rounds of wall time after
lane 0. These replace the earlier "7-9 / 10-14" figures, which did not add up and left booking,
compute-priced tasks and the operator page out.

## Later features

Built after the phases above, each with its acceptance rows in `docs/tech-spec.md` written before
the code: the peer review screen and nested menu (D21, D22); the Credits and Rotation screens (D24,
D23a); the page audit fixes; the pod Discord channel (D26); the extended MCP tools (D18a); the
themed tours, the sidebar and the How it works reader (D27); the Activity, Metrics and Leaderboard
tabs.
