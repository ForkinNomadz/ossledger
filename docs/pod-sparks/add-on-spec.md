# Pod Sparks add-on: plan and specification

Status: proposal (lane 0), 16-17 December 2026. Not built; nothing here is live. A cross-review
against another agent's findings comes before the final version.
Contract it builds to: [`../decisions.md`](../decisions.md) D28 and [`../tech-spec.md`](../tech-spec.md),
"Pod Sparks (D28)". Where this file and that contract disagree, the contract wins and this file is
fixed.

D25 requires the add-on to have its own plan, threat model and tests before it starts. This file is
the plan and the test list; [`threat-model.md`](threat-model.md) is the threat model. When the add-on's
repository is created (ForkinNomadz, AGPL-3.0-or-later) they move into it as `docs/spec.md` and
`docs/threat-model.md`.

---

## 1. What it is

Three programs, one package:

| Program | Runs on | Does |
|---|---|---|
| **Door** (`pod-sparks-door`) | each lent Spark, one door per Spark machine | checks tickets, queues fairly by tier, puts the machine's owner first, filters requests, answers probes, reports counts, enforces bookings, keeps the abliterated prompt log |
| **Router** (`pod-sparks-router`) | each member's own machine | a local OpenAI-compatible endpoint for the member's agent: gets tickets, picks a host, fails over, falls back to the member's own model or cloud, strips tools for untrusted hosts, reports counts, probes |
| **Booking runner** (inside the door) | the booked Spark | batch and swap bookings, and fine-tunes from the host's own recipe in a sandbox |

Language and runtime: TypeScript on Node 26, the same toolchain as OSSLedger, so ticket and digest
code can be checked against OSSLedger's own. The DGX Spark is ARM64 Linux; members' machines may be
Linux, macOS or Windows, which Node covers.

**One door per Spark.** An offer in OSSLedger lists its Sparks, each with its own door address. A door
fronts the model server on its own machine only; the model server listens on 127.0.0.1 and nowhere
else. Concurrency caps (`cc`) are enforced per door.

---

## 2. The door

### 2.1 Network
- Listens on the machine's Tailscale address only (default port 8471). Refuses to start if asked to
  listen on any other interface.
- The model server must listen on 127.0.0.1. At start-up the door checks the model server's port is
  not reachable on the Tailscale address and refuses to start if it is.

### 2.2 Configuration (`door.toml`)
OSSLedger URL; offer id and this Spark's index; model server URL (loopback only); the models it serves
(name in the directory, local model id, licence, abliterated or not) and the swap list; context and
output caps; the most shared requests at once (never above the offer's); idle detection thresholds;
the abliterated log directory and retention (at most 30 days); booking runner settings; the kill-switch
file. The door token is read from a credential file with mode 0600, written by
`pod-sparks-door login` from standard input, and never from the config file.

### 2.3 Tickets
Verify exactly as the contract says: Ed25519 signature against a published key (keys arrive in every
heartbeat answer, and from `GET /api/v1/sparks/keys` at start-up), `aud` equals this door's offer,
`pod` matches, `exp` in the future, `iat` not more than a minute in the future, `jti` not seen within
its lifetime (in-memory cache, cleared after 15 minutes). The pseudonym `sub` is the member's identity
at this door; the door never learns a login.

### 2.4 Requests it accepts
- Endpoints: `POST /v1/chat/completions`, `POST /v1/completions`, `GET /v1/models`, and the ticketed
  `POST /sparks/probe`. Anything else is 404.
- Fields: `model`, `messages` (or `prompt`), `max_tokens` / `max_completion_tokens` (clamped to the
  door's cap), `temperature`, `top_p`, `stop`, `stream`, `seed`, `presence_penalty`,
  `frequency_penalty`, `response_format`, `tools`, `tool_choice`. Any other field is 400. `n` above 1 is
  400. Message content is text, or inline images up to 5 MB in total for a model that takes images;
  a remote URL anywhere in content is 400, so the door never fetches anything on a member's behalf.
- A request whose estimated context exceeds the cap is 413.

### 2.5 Order and concurrency
- Three queues, one per tier, each ordered by the ticket's `use` then arrival.
- Weighted round robin over the queues that are not empty: Core 4, Active 2, Floor 1. Whenever Floor
  requests wait, Floor gets at least 1 of every 7 grants. No slot is held idle for a tier.
- A member's requests in flight never exceed `cc` at this door; the door's in flight never exceed its
  shared maximum.
- At most 8 queued requests per member (then 429 with `Retry-After`); a request queued for 120 seconds
  is answered 503 `queue_timeout` so the router can try elsewhere.

### 2.6 The owner comes first
- **Owner load** is model-server work the door did not send (the model server's own count of running
  requests, from llama.cpp `/slots` or `/metrics`, or vLLM `/metrics`, minus the door's in flight), or
  GPU use (from `nvidia-smi`) above 30% beyond what the door's own requests explain.
- **Idle** is no owner load and GPU use under 10% with the door idle, held for 5 minutes. An `idle`
  offer accepts only while idle.
- **When the owner's load appears**, in either mode, the door stops admitting within 30 seconds, gives
  requests in flight up to 120 seconds, then cancels them with 503 `owner_returned`, and sends a
  heartbeat at once saying it is not accepting.
- Thresholds are configurable per door; the defaults above are what the tests pin.

### 2.7 Kill switch
`pod-sparks-door stop` (or the kill-switch file) refuses every new request and cancels every request in
flight at once, and reports not accepting. A pool or offer pause set in OSSLedger arrives in the next
heartbeat answer (every 2 minutes) and has the same effect.

### 2.8 Heartbeat
Every 2 minutes, and at once when its accepting state changes: offer id, Spark index, accepting,
version, loaded models, queue depth (a number, no member data). The answer carries the pool and offer
pause state, the pseudonyms to refuse from now, the public keys, and the next 24 hours of approved
bookings for this Spark.

### 2.9 Probes
`POST /sparks/probe` with a ticket and a challenge string. The door tokenises the challenge with the
model server's tokenizer (no generation, so a probe costs almost nothing) and answers with the served
model list, the token count and the first and last token ids, and the probe id. The router compares the
answer with the known tokenizer fingerprint for the model's family. This catches a host serving a
different family from the one it lists; it cannot catch a smaller quantisation of the same family,
and the notice says so.

### 2.10 Reports
Every 10 minutes and at shutdown, `POST /api/v1/sparks/usage` with the door token: one row per hour,
pseudonym and model, with attempts, completed requests, tokens in and out, abliterated, the request
digest, probes answered and the probe digest, exactly as the contract defines the digest. If OSSLedger
cannot be reached, rows are kept locally for up to 48 hours and then dropped with a local warning.

### 2.11 What the door keeps
- For every model that is not abliterated: no prompt, no answer, anywhere. Logs carry the request id,
  pseudonym, model, token counts, status and timings only. Debug logging cannot be switched on for
  bodies.
- For abliterated models: a prompt log (prompt, answer, pseudonym, time), one file per day, mode 0600,
  in the configured directory, deleted after at most 30 days by a daily sweep, never sent anywhere. The
  door refuses to serve an abliterated model if the directory is unset or unwritable, and serves it
  only to tickets with `abl`.

### 2.12 Bookings
From the heartbeat answer the door knows the bookings for its Spark. At a booking's start it stops
admitting shared requests, lets those in flight finish (at most 120 seconds), then accepts only tickets
whose `bk` is that booking, with the booker's concurrency raised to the door's shared maximum. At the
end, or on a stop, it returns to shared service and reports. `swap` and `finetune` hand over to the
booking runner (section 4).

### 2.13 Answers it gives
401 bad ticket; 403 not allowed (model, abliterated, tier); 409 not accepting (owner, window, pause);
413 too large; 429 member queue full, with `Retry-After`; 503 `owner_returned`, `queue_timeout` or
`stopped`. Each body is a plain sentence and a fixed code, never a stack trace.

---

## 3. The router

### 3.1 Network
Listens on 127.0.0.1 only (default port 8472). Endpoints: `POST /v1/chat/completions`,
`POST /v1/completions`, `GET /v1/models` (the pod's live models plus the member's fallbacks).

### 3.2 Configuration
OSSLedger URL; the router token (credential file, mode 0600, written by `pod-sparks-router login` from
standard input); fallbacks (the member's own model server URL; a cloud provider using the member's own
key from the environment, never shared); the hosts the member trusts with tools (by login); optional
preferred hosts; timeouts.

### 3.3 Tickets
Fetched on the first request and cached; refreshed after 10 minutes, or once on a 401. If OSSLedger
answers that the notice has not been accepted, the router answers the agent with 409 and a plain
sentence with the link to accept it, and sends nothing to any host.

### 3.4 Choosing a host
Offers that list the requested model and are live, ordered by the member's preferences, then recent
errors and latency, then at random; inside an offer, its doors in turn.

### 3.5 Failing over
- Connection failure, a connect timeout (3 seconds), no first byte in 30 seconds, 409, 429 or 503: try the
  next door or offer, as a new attempt with the same request id.
- 400, 401, 403 or 413: no retry; the error goes back to the agent.
- At most 3 pod attempts, then the member's own model, then the member's cloud provider, then an error.
- Streaming: failover only before the first byte. After that an error is passed through, never retried,
  so no answer is duplicated.

### 3.6 Untrusted answers
For a host not in the member's trusted list, the router removes `tools`, `tool_choice` and `functions`
from the request, and drops any tool call that still comes back, answering text only with the header
`X-Pod-Sparks-Tools: stripped`. Every answer carries `X-Pod-Sparks-Host` (the host's login) and
`X-Pod-Sparks-Model`.

### 3.7 Reports and probes
One row per attempt, under the host the attempt went to, with the same fields and digests as the door.
Every 15 minutes while running, one probe to a random live door. Rows are kept locally for up to 48
hours when OSSLedger cannot be reached.

### 3.8 What the router keeps
A local "who served me" log on the member's machine (time, host login, model, tokens, outcome), no
content, kept 30 days. The router sends OSSLedger counts and digests only, never content.

---

## 4. The booking runner

- **Batch.** Exclusive inference on one of the offer's models for the booking's tickets.
- **Swap.** The door loads a model from the host's swap list with the host's own configured command,
  serves it to the booking's tickets, and restores the default model at the end. Loading time counts
  inside the booking.
- **Fine-tune.** Only the host's recipe: a fixed command template with a small set of parameters the
  host allows (base model from the allow-list, epochs, learning rate within a range, maximum steps).
  The booker uploads a dataset straight to the door (`POST /sparks/booking/<id>/dataset`, booking
  ticket, at most 2 GB, JSONL or Parquet only). The job runs in a rootless container with no network,
  the base model mounted read-only, and only the booked Spark's GPU. It is stopped hard at the
  booking's end. The output adapter is downloadable by the booker
  (`GET /sparks/booking/<id>/output`, booking ticket) for 7 days and then deleted with the dataset.
  The host can see the dataset; the notice says so.
- **Emergency stop.** The host's stop kills the container or ends exclusive service at once and
  reports the stop to OSSLedger, which returns the unused minutes to the grant.

---

## 5. Install and joining the network

- **Network.** Each host shares its Spark machines with the pod's members over Tailscale, with an
  access rule that allows members to reach the door's port on those machines and nothing else. When a
  member leaves, OSSLedger alerts the host to remove the share; the door refuses that member within one
  heartbeat regardless.
- **Door.** Installed as a user service, configured with `door.toml`, logged in with
  `pod-sparks-door login`.
- **Router.** Installed to start with the session, logged in with `pod-sparks-router login`.
- **Hermes Agent.** A custom provider pointing at `http://127.0.0.1:8472/v1` with no key. Any client
  that speaks the OpenAI chat API works the same way.

---

## 6. Tests

Each row is a named test in the add-on repository. A fake model server stands in for llama.cpp and
vLLM; a local OSSLedger Worker (`npm run dev` in OSSLedger) stands in for the instance.

| Id | Must be true |
|---|---|
| DOOR-1 | A bad signature, wrong `aud`, wrong `pod`, expired, `iat` in the future, a replayed `jti` or an unknown `kid`: 401, and the model server is never called |
| DOOR-2 | With all three tiers waiting all the time, 10,000 simulated grants follow 4:2:1 and Floor never waits more than 6 grants |
| DOOR-3 | A member's in flight never exceeds `cc`; the door's never exceeds its maximum; the ninth queued request is 429; a request queued 120 seconds is 503 |
| DOOR-4 | Abliterated: refused without `abl`; not served with no log directory; the sweep deletes files older than 30 days; a network capture shows the log is never sent |
| DOOR-5 | Simulated owner load: admission stops within 30 seconds, requests in flight are cancelled at 120 seconds with `owner_returned`, and a heartbeat goes out at once |
| DOOR-6 | Windows in Europe/London and America/Denver across both spring and autumn clock changes open and close at the right local times |
| DOOR-7 | The kill switch refuses and cancels at once; a pool pause in a heartbeat answer does the same |
| DOOR-8 | An unknown field, `n` above 1 or a remote URL in content is 400; an oversized context is 413; output is clamped to the cap |
| DOOR-9 | The model server's port cannot be reached on the Tailscale address (tested from a second network namespace); the door refuses to start if it can |
| DOOR-10 | A sentinel prompt sent through the door appears in no log file and no report for a model that is not abliterated |
| DOOR-11 | Reports carry the contract's fields only; digests match the router's for the same requests; a replayed batch changes nothing at the dev Worker |
| DOOR-12 | A probe tokenises without generating, answers the fingerprint, and costs no queue slot |
| DOOR-13 | A pseudonym listed in a heartbeat answer is refused from the next request |
| DOOR-14 | A booking drains shared requests within 120 seconds, then admits only its own tickets, and returns to shared service at the end |
| RT-1 | The router listens on 127.0.0.1 only |
| RT-2 | Failover on connection failure, timeouts, 409, 429 and 503; none on 400, 401, 403 and 413; none after the first streamed byte |
| RT-3 | After 3 pod attempts, the member's own model, then the member's cloud provider |
| RT-4 | Tools stripped for an untrusted host, kept for a trusted one; the headers always present |
| RT-5 | One report row per attempt under its own host; probes every 15 minutes |
| RT-6 | A notice not accepted: 409 to the agent with the link, and nothing sent to a host |
| RT-7 | A sentinel prompt never appears in anything sent to OSSLedger (outbound bodies captured) |
| RT-8 | Tickets cached, refreshed at 10 minutes and once on a 401 |
| BK-1 | Batch, swap and fine-tune run, stop at the end, and restore shared service; the fine-tune container cannot reach the network; dataset type and size limits hold; outputs are deleted after 7 days |
| BK-2 | An emergency stop ends the job at once and the dev Worker shows the unused minutes back on the grant |
| E2E-1 | Fake model server, door, router and dev Worker: one request end to end, both reports, and the hourly run writes the verified hour |
| E2E-2 | Failover across two fake doors gives two attempt rows, one per host |
| E2E-3 | A member who leaves the pod is refused within one heartbeat |
| E2E-4 | A booking paid with a grant, end to end |

---

## 7. Lanes

The add-on's lanes are C (door), D (router), H (booking runner, after C) and F (privacy notice text,
install guides, pilot runbook, test plan). Sizing and order are in OSSLedger `docs/build-plan.md`,
M9. Lane C starts with the fit and licence review of the `ctx` pieces (fair-share queue, per-member
keys, limits, metering).

---

## 8. The pilot

- **Before it starts:** the pod's owner switches Pod Sparks on, opens the settings preview with the
  pod's real numbers, and sets thresholds so that at least two pilot members are Active; the notice is
  accepted by everyone taking part; hosts share their machines and install doors; members install
  routers.
- **Shape:** one month; Loctus's 2 Sparks 07:00-14:00 UK (Europe/London) in a window offer; one
  only-when-idle host; at least one member with no Sparks.
- **Stops at once on:** any privacy incident; a dispute open longer than 7 days; a host pulling out.
- **Success:** hours served across at least 4 members including one with no Sparks; zero privacy
  incidents; no dispute left open; hosts choose to continue.
- **Week two:** the weekly cap and thresholds are looked at again with real numbers (D28).

---

## 9. Licence and reuse

AGPL-3.0-or-later, in the ForkinNomadz organisation (owner, 17 December 2026), following the owner's
licence direction for OSSLedger (D17: *"open source, but not simply MIT — changes should come back
upstream"*). Pieces of `ctx` (MPL-2.0) may be included file by
file: MPL-2.0 section 3.3 allows a larger work under the AGPL as long as a file is not marked
"Incompatible With Secondary Licenses"; those files keep their MPL header and are listed in a NOTICE
file. Model licences are the host's to declare on each offer; an unknown licence is refused.
