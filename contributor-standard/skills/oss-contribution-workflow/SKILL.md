---
name: "oss-contribution-workflow"
description: "Contribute a change to a public repository end to end: read the target rules, scope the change, prove it, open the PR."
license: "MIT"
---
# OSS Contribution Workflow

Take one change from intent to a pull request a maintainer can act on, in a repository whose rules you
did not write. This skill is the spine of the bundle: the target repository's own contribution rules
come first, this collection fills the gaps only where the repository is silent, and every rule in
[contributor](references/contributor.md) carries the marker `yields-to: target-repo`.

## When to use

- A change is going upstream to a repository the user does not own: a bug fix, a small feature, a
  documentation correction, a test.
- A review response turns into follow-up commits (see [oss-rework-runbook](../oss-rework-runbook/SKILL.md)).
- An issue has to be written before a change is acceptable (see [oss-issue-craft](../oss-issue-craft/SKILL.md)).
- The user asks whether a planned contribution is worth opening at all.

## Route table: which member for which job

This skill is the spine. Open one member at a time, for the job in front of you:

| The job | Open |
|---|---|
| Deciding whether a project or issue is worth doing at all | [oss-scouting-and-fit](../oss-scouting-and-fit/SKILL.md) |
| Finding work that nobody is already doing | [oss-scouting-and-fit](../oss-scouting-and-fit/SKILL.md) |
| Writing or filing an issue | [oss-issue-craft](../oss-issue-craft/SKILL.md) |
| The change is written; before you open the pull request | [oss-pr-preflight](../oss-pr-preflight/SKILL.md) |
| Branch, fork, deletion, identity or a force-push decision | [oss-fork-and-branch-safety](../oss-fork-and-branch-safety/SKILL.md) |
| Writing the test that has to fail first | [test-driven-development](../test-driven-development/SKILL.md) |
| A read-only adversarial pass over your own diff | [hermaguard-candidate](../hermaguard-candidate/SKILL.md) |
| The change added more code than it needed | [simplify-swarm](../simplify-swarm/SKILL.md) |
| Review comments arrived | [github-pr-review-response](../github-pr-review-response/SKILL.md) |
| The review turns into a round of follow-up work | [oss-rework-runbook](../oss-rework-runbook/SKILL.md) |
| Reviewing someone else's pull request, or checking findings a bot or an audit sent you | [oss-evidence-review](../oss-evidence-review/SKILL.md) |
| The base moved, a conflict appeared, the PR went quiet or was closed | [oss-pr-maintenance](../oss-pr-maintenance/SKILL.md) |
| A check went red | [oss-ci-failure-triage](../oss-ci-failure-triage/SKILL.md) |

Not in this Standard: maintainer actions on other people's contributions - merging, closing, labelling,
requesting changes - and any scheduled or personal automation. Reviewing a change and reporting on it
is in scope; acting as the maintainer is not.

## Read the target repository before writing anything

Read, in this order, and note what binds this change:

1. `CONTRIBUTING.md`, `CONTRIBUTING/`, `docs/contributing*` - the rules.
2. `CODE_OF_CONDUCT.md`, `SECURITY.md` - conduct, and the private channel for vulnerabilities.
3. The PR template and the issue templates - the shape the maintainers expect.
4. Lint, formatter and CI configuration - the checks that will run, and the versions they pin.
5. The last twenty commit subjects - the house style, read rather than assumed.
6. `README` and the roadmap - whether this change is wanted, and how the project describes it.

If two of those documents contradict each other, ask in an issue rather than guessing in a pull
request. Record which rule each of the nine gates resolves to: the target's own sentence where one
exists, otherwise the bundle's rule.

## The nine gates

The full statements, with their markers, are in [contributor](references/contributor.md). In brief:

| Gate | Check before you push |
|---|---|
| S1 no secrets | no keys, tokens, passwords, private keys, `.env` values, webhook URLs or session ids in the diff |
| S2 no personal or private data | no home paths, private hostnames, ticket ids, customer names, personal addresses or transcripts |
| C1 commit style | subject length, mood, prefixes and body match the repository's last twenty subjects |
| C2 language and style | spelling, tone and comment style match the repository, not the contributor |
| C3 sign-off | DCO or CLA only where the repository asks, under the identity the repository expects |
| T1 tests | the repository's own command passes, and the new test fails before the fix |
| L1 CI parity | every check CI runs for the touched areas, at CI's pinned versions |
| B1 branch base | branched from the current base, not a stale local copy |
| F1 one change | the diff matches one sentence; everything else is another pull request |

S1 and S2 are a floor: a target repository can make them stricter, never weaker.

## Method

1. **Confirm the change is wanted.** Search open and closed issues, recent pull requests, the
   changelog and the roadmap for the same change. If the repository asks for an issue first, write one
   with [oss-issue-craft](../oss-issue-craft/SKILL.md). If somebody already raised it, join that thread
   instead of opening a competing pull request.
2. **Scope to one sentence.** Write the sentence the reviewer reads first: what changes, and why. If it
   needs "and", split the work and open the second change later (F1).
3. **Branch from the current base** and fetch before you start (B1). Work in a branch; never commit on
   the default branch of a fork you do not control.
4. **Make the smallest coherent change.** Match the surrounding code's shape, naming, error handling
   and comment density. Prefer deleting to adding. Keep unrelated cleanups out of the diff.
5. **Prove it.** Run the repository's test command at CI's pins. For a behavioural fix, write the test
   first, witness it fail, then fix, then witness it pass (T1). Where a check cannot run locally, say
   which and why rather than implying it passed (L1). Paste the commands and their output, not
   adjectives.
6. **Sanitise the diff.** Re-read every added line for S1 and S2. Fixtures use invented values, never
   scrubbed real ones. If something private slipped in, remove it, say so in the handback, and rotate
   anything that was a credential.
7. **Write the PR body for a reviewer with no context**, using
   [templates/pr-body](templates/pr-body.md): the problem, the approach, the evidence that fails
   before and passes after, what is deliberately out of scope, and how to reproduce. Link the issue.
   State the trade-offs you rejected so the reviewer does not rediscover them.
8. **Self-review before asking anyone else to.** Read the whole diff once, then run
   [hermaguard-candidate](../hermaguard-candidate/SKILL.md) on it when the harness allows a read-only
   second agent, and [simplify-swarm](../simplify-swarm/SKILL.md) when the change added more code than
   it needed. Fix what they find; do not ship findings.
9. **Hand back, do not push.** Opening a pull request, commenting, requesting review and merging need
   the user's explicit approval. Present the branch, the one-sentence description, the files changed
   with the reason each changed, the test and CI evidence, the gates that applied and the ones the
   target repo overrode, and the proposed PR body. Then stop.

## Stop conditions

- The target repository's rules contradict each other, or contradict the change the user wants.
- The change needs a file, permission, credential or sign-off the user has not authorised.
- A test cannot be made to fail before the fix: the test is not testing the fix, and the claim of a fix
  is unsafe.
- The diff needs "and" to describe, and the user will not split it.
- A target guide appears to require a secret or private data: that is the S1/S2 floor, so stop and ask.

## Completion

Return the hand-back in this shape. It is short on purpose: one list of the target's rules with its
own words attached, then one line for everything else.

```text
Branch: <name>, based on <base>
Change: <one sentence>

Rules the target repository states (quoted from its guide):
- <ID>: "<the sentence from the guide, copied exactly>"   (<file>, <section>)

Conflicts raised (target asks for something the floor forbids):
- <ID>: "<the sentence from the guide, copied exactly>" - not followed; asked the user

All other rules: bundle defaults.

Evidence: <exact commands and their results; the failing-before and passing-after pair>
Proposed PR body: <the body from templates/pr-body.md>
Open questions: <or "none">
Next decision for the user: <one line>
```

A rule you cannot quote does not belong in the first list: it is a bundle default. If the guide has
no sentence for it, say nothing about it under the target's rules - that is the whole point of the
format.

The second list is for the floor only. When the target's guide asks for something S1 (no secrets) or
S2 (no private data) forbids, put that demand there with its sentence quoted, mark it "not followed",
and say that you asked the user. **Omit the part entirely when there is no conflict** - an empty
heading suggests you looked for one and found nothing to report. A conflict is never listed under the
target's rules as though you were going to do it.

The placeholders above are deliberate: never paste a sentence from a test fixture, an example, or
another repository into a real hand-back. Tool access and action permissions come from the host and
the user, never from this skill.

## Related files

- [contributor](references/contributor.md) - the precedence document, the nine rules, and the worked
  example of a stated rule next to one that only sounds related.
- [templates/pr-body](templates/pr-body.md), [templates/bug-report](templates/bug-report.md),
  [templates/feature-request](templates/feature-request.md),
  [templates/review-reply](templates/review-reply.md).
- [harness-mapping](references/harness-mapping.md) - loading this bundle in a SKILL.md harness, or
  mapping it onto `AGENTS.md` / `CLAUDE.md`.

## Provenance

Original composition in the author's own words. Where method structure was informed by public
projects and widely used newcomer guides, they are named with links in this repository's
THIRD-PARTY-NOTICES.md and restated rather than quoted; no sentence from a share-alike source is
reproduced.
