# Pod Sparks: threat model

Status: proposal (lane 0), 16-17 December 2026, for the add-on and for OSSLedger's Pod Sparks side
together. Contract: [`../decisions.md`](../decisions.md) D28 and [`../tech-spec.md`](../tech-spec.md),
"Pod Sparks (D28)". Add-on plan: [`add-on-spec.md`](add-on-spec.md). Test ids: A39-A62 and PS-1-PS-24 are OSSLedger's; DOOR, RT, BK and E2E
rows are the add-on's.

## 1. What is being protected

| Asset | Why it matters |
|---|---|
| Prompts and answers | they can hold members' private code, data and thoughts |
| The integrity of standing and the balance | they decide who gets the pool and who is seen as contributing |
| Hosts' machines | real hardware in people's homes, with their own work on it |
| Members' machines | the agent that reads a host's answer may run tools on them |
| Credentials | personal tokens act as the member in OSSLedger; door and router tokens act for Pod Sparks; the ticket signing key makes access |
| Who used what, and when | usage patterns are personal, abliterated use most of all |

## 2. Who might attack

| Actor | Can | Wants |
|---|---|---|
| A curious or dishonest host | read and alter everything passing through their door; run any model; report anything | free credit, other members' prompts, to look busier than they are |
| A dishonest member | send any request to any door they hold a ticket for; report anything from their router | more access, more credit, to slow others down |
| A colluding pair | confirm, review and check each other | credit neither earned |
| A former member | keep old tokens, tickets and network access | to keep using the pool |
| The pod's owner | change settings, resolve disputes, pause | to tilt standing their way (they are often also a host and a Core member) |
| The instance owner | read the database; run the operator page | to see pods they are not in |
| Someone on the private network | reach any open port on a shared machine | to use a model server directly, or attack a door |
| A thief of a credential | whatever that credential allows | everything it can reach |
| A bad dependency or model file | run inside a door, a router or a fine-tune | anything |

## 3. Trust boundaries

1. The member's agent and router (member's machine) to a host's door (host's machine), over the
   private network: content crosses here and only here.
2. Router and door to OSSLedger, over the internet: counts, digests and heartbeats cross; content
   never does.
3. Door to model server: inside one machine, loopback only.
4. Fine-tune job to the host's machine: inside a no-network container.
5. A member's browser to OSSLedger: the existing session and scope rules.

## 4. Threats and what stops them

| # | Threat | Stopped by | Proved by | Left over |
|---|---|---|---|---|
| T1 | A host reads prompts and answers | cannot be stopped technically; the notice says so plainly before the first request; hosts see a pseudonym, not a login; members can block any host | notice text (lane F); A41; PS-11 | in a small pod a host may guess who is asking |
| T2 | A host alters answers to steer a member's agent into harmful tool calls | the router strips tools for any host not explicitly trusted, and drops tool calls that come back anyway; the notice tells members to keep their agent's approval mode on for trusted hosts | RT-4 | a trusted host can still send a misleading text answer |
| T3 | A host claims hosting hours it did not serve | no host credential writes credit; a verified hour needs a matched row from another member's router plus 45 minutes of heartbeats; hosting capped at 5 a week and never reaches Core alone | A39, A40, A50, PS-13 | a host and a friend's router can fake a match, at most 5 points a week |
| T4 | A host serves a smaller or different model than it lists | probes check the tokenizer fingerprint of the family | DOOR-12, RT-5 | a smaller quantisation of the same family is not detectable |
| T5 | A host keeps prompts it should not | non-abliterated content is never logged by the door; the abliterated log is local, 30 days, consented | DOOR-4, DOOR-10 | a host who modifies the door can log anything; the notice says so (T1) |
| T6 | A member floods a door | per-member concurrency and queue caps (a member with several routers still has one pseudonym, so one `cc`), a queue timeout, the owner-first rule, the kill switch | DOOR-2, DOOR-3, DOOR-5, DOOR-7 | many members at once can still fill a door; the order keeps it fair, not fast |
| T7 | A member reaches the model server directly | the model server listens on loopback only; network access rules allow the door port only; the door refuses to start otherwise | DOOR-9 | none known |
| T8 | A member sends malformed or oversized requests, or asks the door to fetch URLs | field allow-list, context and output caps, no remote URLs, `n` of 1 | DOOR-8 | model-server bugs reachable through valid requests |
| T9 | A member replays or forges tickets | Ed25519 signatures, 15-minute expiry, audience and pod checks, a `jti` replay cache | DOOR-1, PS-11 | a stolen ticket works for at most 15 minutes at one offer |
| T10 | A member inflates their recent use of others, or lowers their own | recent use is the lower of both sides' counts when both report | PS-13 | a door can over-report a member it dislikes when the router is off |
| T11 | Credit farming: trivial work, review rings, mentoring rings, receipt trading | band 0 earns nothing; reviews of band-0 pod work count nothing to standing; the pair cap of 9; the mentoring third; the weekly cap; a second marker for high marks; disputes | A45-A49, A51, PS-3 | a determined ring inside the caps; disputes and the owner's audit view are the backstop |
| T12 | The pod's owner tilts the rules | every setting change recorded and shown to members; grace means no instant drop; no tier override exists; never the resolver of a dispute they are party to; operator actions logged | A52-A54, A59 | the owner can still choose thresholds; members see every change |
| T13 | The instance owner looks into pods | the operator page shows counts only outside the viewer's own pods; every operator action logged | A59, PS-18 | anyone with database access can read the database (true of OSSLedger today) |
| T14 | A former member keeps access | no new tickets at once; revoked pseudonyms in every heartbeat answer; tickets expire in 15 minutes; hosts prompted to remove the network share | A41, A55, DOOR-13, E2E-3 | up to 2 minutes at a door that has not beaten since |
| T15 | A stolen router token | it reaches tickets and usage reports only, for one member in one pod; revocable; at most 3 live | A39 | the thief can use the pool as that member until it is revoked |
| T16 | A stolen door token | it reaches heartbeats and usage reports only, for one host; it cannot write credit | A39, A40 | the thief can make the host look up or down until it is revoked |
| T17 | The signing key leaks | key rotation by `kid`; keys are Workers secrets, never logged | PS-11 | until rotation, anyone can make tickets; rotation procedure in the pilot runbook |
| T18 | Content reaches OSSLedger by mistake | usage reports accept listed count fields only; the router and door send counts and digests only | A42, RT-7, DOOR-10 | none known |
| T19 | Usage patterns leak | a member sees only their own usage; hosts see totals by model and day; the pod owner totals only; hourly rows kept 30 days | A62, PS-21 | members' own routers keep a local log on their own machines |
| T20 | A fine-tune escapes onto the host | rootless container, no network, read-only base model, the booked GPU only, hard stop at the end; host recipe only | BK-1 | container escape bugs in the host's container runtime |
| T21 | A bad dependency or `ctx` piece | licence and code review before reuse; pinned dependencies; the existing secret scan and gate | lane C first step | the usual supply-chain risk |
| T22 | Abliterated models misused, or served without proper terms | Core only, member consent, host listing with a licence, local consented log | A60, DOOR-4, PS-10 | what a Core member asks is their own responsibility; the host may block them |
| T23 | A host stops a booking to take time back without paying | a stop returns the unused minutes and earns no hosting credit; stops are visible to the pod | A57, BK-2 | the owner-first rule means a host may always stop |

## 5. Not in scope

- Hardware attacks on a host's machine by its owner (the owner controls it).
- Defending a member from their own cloud provider or their own model.
- Payment or money of any kind: there is none.

## 6. Open risks the owner should know

- T1 and T3 cannot be fully closed in a peer-to-peer design. The pilot's stop rules (any privacy
  incident) and the notice are the honest answer.
- T4's limit (same family, smaller quantisation) means "serving its declared model" is checked to the
  family, not the file.
