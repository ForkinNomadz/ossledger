# Pod Sparks

**Share the pod's idle Sparks, earned by work.**

> Draft README for the add-on's own repository (ForkinNomadz, AGPL-3.0-or-later). The repository
> does not exist yet; this file moves into it when it is created. Status: proposal, not built; a
> cross-review against another agent's findings comes before the final version.

Pod Sparks lets a pod of open-source contributors share the AI machines its members already own.
Hosts lend their Sparks in windows they choose, or only when idle. Members' agents use them through
a small router on their own machine. Who gets in, and in what order, comes from the work each member
did for the pod in the last 30 days, recorded by [OSSLedger](https://github.com/ForkinNomadz/ossledger).
Credits are never spent.

## Why it is its own repository

When inference access was first planned, the owner decided it would be a *"small repo that plugs in"*
(11 December 2026, recorded as OSSLedger decision D25): it runs on members' own hardware and has
different security needs from the hosted app. The owner chose the design on 16 December 2026, recorded
as OSSLedger decision D28, "Pod Sparks: the pod's Sparks, shared by merit tier", with these answers to
the review's open questions, in the owner's words:

> *"1. per-pod setings we need to come up with a default and allow the defaults to be set as config
> by pod owner. 2. bans as proposed - 1.5x with reprooduction receipts. 3. think carefully on this and
> put a placeholder based off best judgemen 4. no abilierated models should be included for the
> relevant tier only. 5. nothing gets deffered, no technical debt, 7. yes, but allow it to be
> configurable 8. this has already been approved so we can mention/quote in the read me. 9. agree"*

## What is in it

| Program | Runs on | Does |
|---|---|---|
| `pod-sparks-door` | each lent Spark | checks OSSLedger's signed tickets, queues fairly by tier, always puts the machine's owner first, filters requests, answers probes, reports counts |
| `pod-sparks-router` | each member's machine | a local OpenAI-compatible endpoint for your agent; picks a host, fails over, falls back to your own model or cloud, strips tools for hosts you have not trusted |
| booking runner | the booked Spark | whole-Spark bookings: batch runs, model swaps, fine-tunes from the host's own recipe |

OSSLedger keeps the rules and the record: standing and tiers, the directory of hosts, tickets, usage
counts, bookings and disputes. Prompts and answers go straight from your router to the host's door
over the pod's private network and never reach OSSLedger.

## The rules in short

- **Tiers from the last 30 days.** Floor is every member who shares with the pod and always gets a
  share. Active and Core need the pod's thresholds (by default 10 and 30). Core also needs half its
  threshold from contribution, so hosting alone reaches Active, never Core.
- **What earns.** Merged work in someone else's repository, marked on the standard; pod reviews;
  reproduction checks (a passing receipt makes the work count 1.5 times towards your tier); confirmed
  mentoring; hosting, 1 point per 10 verified hours, at most 5 a week.
- **Caps.** At most 15 points a week towards your tier from everything but hosting; at most 9 from
  any one other member through reviews, checks and mentoring.
- **Hosts decide** their windows, models, who they will not serve, and can stop at any time.
- **Abliterated models** are for Core members only, from hosts who list them, with your separate
  consent to a prompt log kept on the host's machine for at most 30 days.
- **Privacy.** A host can read what passes through its door, and the notice says so before your first
  request. Hosts see a pseudonym, not your login. OSSLedger stores counts, never content.

The full rules, numbers and tests are in OSSLedger's `docs/tech-spec.md`, "Pod Sparks (D28)". This
repository's plan is `docs/spec.md` and its threat model `docs/threat-model.md`.

## Licence

AGPL-3.0-or-later, in the ForkinNomadz organisation (owner, 17 December 2026), following the owner's
licence direction for OSSLedger (D17: *"open source, but not
simply MIT — changes should come back upstream"*). Files reused from `ctx` keep their MPL-2.0 header
and are listed in `NOTICE`.
