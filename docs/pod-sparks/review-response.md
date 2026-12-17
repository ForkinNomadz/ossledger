# Pod Sparks Option 1: review response

16-17 December 2026. Status: proposal. What changed for each finding of the independent review of
Option 1 (verdict CHANGES REQUIRED: 3 P0, 15 P1, 11 P2), and where it now lives. A cross-review
against another agent's findings comes next; the final version follows it.

Where the changes are:
- [`../decisions.md`](../decisions.md) D28; [`../tech-spec.md`](../tech-spec.md), "Pod Sparks (D28)"
  (routes, A39-A62, PS-1-PS-24); [`../build-plan.md`](../build-plan.md), M9;
  [`../architecture.md`](../architecture.md); the repository README.
- This folder: [`add-on-spec.md`](add-on-spec.md) (the add-on's plan and tests),
  [`threat-model.md`](threat-model.md), [`add-on-readme.md`](add-on-readme.md) (its draft README).
- The proposal page (v4) is a review copy kept outside the repository.

## Owner decisions (section 8 of the handoff)

| # | Owner's answer | Recorded as |
|---|---|---|
| 1 | Per-pod settings with defaults the pod owner can change | settings table: Active 10, Core 30, ranges, owner-only, every change recorded and shown, a preview from real numbers |
| 2 | Bands as proposed; 1.5x with reproduction receipts | bands unchanged; a passing receipt by someone other than the author gives half again, rounded down, whatever model was used |
| 3 | Weekly cap: a placeholder on best judgement | 15 a week from everything but hosting (hosting keeps 5). 15 is the largest single contribution (band 10 with a receipt), so one piece of work is never cut; Active in one good week, Core needs two; applies to standing only, never the balance; a pod setting (15-60); revisit at pilot week two |
| 4 | Abliterated models for the relevant tier only | Core only, plus host listing with a licence, member consent and the host-local 30-day log |
| 5 | Nothing deferred, no technical debt | whole-Spark booking and compute-priced tasks fully specified (lanes A3 and H); the operator page too |
| 7 | Daily with a grace period, configurable | `cadence` daily or weekly, `grace_days` 0-14, default daily and 7 |
| 8 | Already approved; quote it in the README | OSSLedger README and the add-on README quote the owner's "small repo that plugs in" (D25) and the D28 answers |
| 9 | Agree: one operator page | two layers (instance, pod), one new action (suspend a pod), no tier override, no action on oneself, everything logged |

## Findings

| Finding | Resolution | Where |
|---|---|---|
| P0-1 contradicts D24 and D25 | D28 names every clause it changes: D25's "one thing", "never locked out" (now only abliterated is tier-gated), its four open points; D24's traceability (restated as "every credit has a stored evidence record"), "what earns" and the one dispute exception to "never lowers"; D18a's carve-out; D9's third trigger | decisions D28 |
| P0-2 member keys | short signed tickets (Ed25519, 15 minutes), checked by the door offline; separate router and door tokens that reach four routes only; personal tokens never leave the member's machine; revocations in every heartbeat | tech-spec "Access"; A39, A41, A55 |
| P0-3 hosts mint credit | no credential a host holds writes credit; a verified hour needs a matched row from another member's router and 45 minutes of heartbeats; per host; routers probe so availability counts | tech-spec "Usage reports and verified hours"; A39, A40 |
| P1-1 starvation | weighted round robin 4:2:1 over waiting tiers; Floor at least 1 in 7; every offer serves every tier | tech-spec "What the door must do"; DOOR-2 |
| P1-2 "spend" words | no quota, no refund of credits: abliterated weighs double in recent use; a stop returns grant minutes (the host's hardware, not credits) | decisions D28; tech-spec "Bookings" |
| P1-3 farming | band 0 earns nothing; reviews of band-0 pod work count nothing to standing; pair cap 9; mentoring at most a third; weekly cap over everything but hosting; a second marker at 7 or more. **Changed from the review:** the pair cap covers reviews, checks, mentoring and the receipt bonus only, not marked work: in a pod where one member owns most repositories, a cap on marks would have stopped everyone reaching Core | tech-spec "Standing and tiers"; A45-A49 |
| P1-4 frontier claims | the multiplier needs a reproduction receipt, whatever model was used; rounding fixed (half, rounded down); a failing check still earns the checker | tech-spec "Reproduction receipts"; A48 |
| P1-5 existing credit tests | the existing ledger keeps its rules; the multiplier and caps are read-time standing rules; merge marks only raise; schema adds tables only | tech-spec; gate passes unchanged (848/848) |
| P1-6 ownership | **Narrowed from the review:** an organisation-owned repository gets an owner of record whose work there is own-repo; collaborators are not made "owners" for credits (that would have zeroed legitimate work in a tight pod); the rotation keeps its wider rule, and the spec says why | tech-spec "Owner of record" |
| P1-7 budgets | batched reports every 10 minutes into hourly rows; an hourly third trigger held to 50 queries with a CPU measurement; per-call query caps; `last_used_at` written at most hourly; a new upgrade condition on rows written | tech-spec "Budgets"; A61 |
| P1-8 failover counting | one row per attempt under its own host; order-independent digests; the lower count when sides disagree; one-sided rows earn no hosting credit | tech-spec; A43, A44 |
| P1-9 hosts control answers | the router strips tools for any host not explicitly trusted (enforceable, unlike "ask the agent to approve"); request allow-list, caps, no remote URLs; model server on loopback | add-on-spec 2.4, 3.6; RT-4, DOOR-8, DOOR-9 |
| P1-10 usage privacy | owner sees totals; hosts see their totals by model and day; using or hosting needs sharing; 30 days of hourly rows then monthly totals; deletion list; verified hours carry no member | tech-spec "Consent", "Deletion"; A56, A62 |
| P1-11 tier schedule | daily (or weekly), with grace; snapshots stored for grace, standing computed | tech-spec steps 7-8; A52 |
| P1-12 disputes | a process: who may open, 7-day window, resolver never a party, keep / re-mark / void, overdue flag | tech-spec "Disputes"; A54 |
| P1-13 asset budget | the owner confirmed (17 Dec) it will be raised; the interface lane cannot start until then (the tree is at 703.8 of 704 KiB) | tech-spec "The interface"; build-plan lane E |
| P1-14 threat model | written | [`threat-model.md`](threat-model.md) |
| P1-15 operator view | instance counts only outside the viewer's pods; no override; no action on oneself; corrections only through disputes; logged and shown | tech-spec "The operator page"; A59 |
| P2-1 sizing | recomputed with everything in scope: 21-30 rounds with one worker; about 12-17 of wall time with two | build-plan M9 |
| P2-2 lane collisions | A1-A3 and E are one worker's, in order; F after lane 0; H after C | build-plan M9 |
| P2-3 time zones | windows as local times with an IANA zone | tech-spec "Hosts and offers"; DOOR-6 |
| P2-4 abliterated by tier | **owner overruled:** Core only (answer 4); the consent, host listing and licence safeguards stay | decisions D28 |
| P2-5 overclaims | "hosting alone reaches Active, never Core" is now enforced; the balance and standing are named as two numbers; "a task paid in Spark time" is now a real grant | proposal v4; tech-spec |
| P2-6 agent tools | tools for reads, bookings, receipts, mentoring logs and disputes; consent, blocks, marks, confirmations, approvals, settings stay human | tech-spec "Agents"; PS-19 |
| P2-7 governance | no hosts' council; pod settings are the owner's, recorded and shown | decisions D28 |
| P2-8 issue repeats | the claim's issue or a closing keyword; a bare mention does not count | tech-spec "Issue repeats" |
| P2-9 retroactive marks | marks, issue repeats and owner of record apply from `started_at` only | tech-spec "Switching it on"; A47 |
| P2-10 hardening | router on loopback; per-door caps; idle from model-server and GPU signals | add-on-spec 2.6, 3.1 |
| P2-11 scores | re-scored on the proposal page: easy 4 to 3, cheap to build 3 to 2; Option 1 still first | proposal v4 |
| Missed: thresholds from real data | the settings preview; the pilot checklist requires at least two members at Active | tech-spec; add-on-spec 8 |
| Missed: stop rules | privacy incident, dispute over 7 days, a host pulling out | decisions D28; add-on-spec 8 |
| Missed: model substitution | tokenizer-fingerprint probes; the same-family limit stated | add-on-spec 2.9; threat-model T4 |

## Design choices made while writing (for the owner to see)

- **One door per Spark machine.** An offer lists its Sparks, each with its own door; concurrency caps
  are per door. Simpler and safer than one door reaching other machines' model servers.
- **The balance includes the new sources** (hosting, checks, mentoring, merge marks) with no multiplier
  or cap; standing adds the multiplier and caps. One ledger, two views, both explained.
- **Receipts earn the checker 1 point even when the check fails**, so honest failing checks are not
  punished.
- **Pseudonyms for hosts.** Hosts see a per-host pseudonym, not a login.

## Owner answers on 17 December 2026

1. The asset budget will be raised before the interface lane.
2. Abliterated models: included, Core only (answer 4 read correctly).
3. The add-on's repository is in the ForkinNomadz organisation under AGPL-3.0-or-later.
4. No second independent review: a cross-review against another agent's findings comes next, and the
   final version follows it.
