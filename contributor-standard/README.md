# OSS Contributor Standard

One agent profile for contributing to someone else's repository: read that repo's rules first, scope to
one sentence, prove the change with a test that failed before it, answer review with the actual fix.

**Status: early draft, not benchmarked.** Nothing here claims a measured improvement over a plain
agent. It is a collection of methods that have worked in practice, written down so another person can
run them. Treat every claim in it as advice, not evidence.

## What is in it

One persona (`oss-contributor`) and thirteen member skills, in the order you meet them:

| # | Skill | What it is for |
|---|---|---|
| 1 | `oss-contribution-workflow` | **Start here.** The nine gates, the hand-back format, and a route table to every other member |
| 2 | `oss-scouting-and-fit` | Choosing a repository and an issue worth doing; when not to open a PR |
| 3 | `oss-issue-craft` | Writing an issue a maintainer will act on, and searching before you file |
| 4 | `oss-pr-preflight` | The last hour before you open: duplicates, base, links, evidence, honest description |
| 5 | `oss-fork-and-branch-safety` | Fork hygiene, one branch per PR, keeping a fork in sync |
| 6 | `test-driven-development` | The RED-first discipline behind gate T1 |
| 7 | `hermaguard-candidate` | An adversarial read-only pass over your own diff before a reviewer does it |
| 8 | `simplify-swarm` | Cutting what the change added but does not need |
| 9 | `github-pr-review-response` | Answering review comments in the thread |
| 10 | `oss-rework-runbook` | Working through review comments without losing the thread |
| 11 | `oss-evidence-review` | Reviewing someone else's pull request, or checking a finding that arrived from elsewhere (a bot, an audit): each finding gets exactly one proof level |
| 12 | `oss-pr-maintenance` | Looking after an open PR: base moved, CI red, went stale, closed and resubmitted |
| 13 | `oss-ci-failure-triage` | A red check: your change, a stale test, or the project's own flake |

`skills/oss-contribution-workflow/references/contributor.md` is the precedence document: nine rule ids
(S1, S2, C1, C2, C3, T1, L1, B1, F1), each saying what the target repository may change and what it may
not.

## How to load it

Any harness that reads markdown skills can use this folder. Nothing needs installing and nothing calls
home.

1. Copy the folder into your agent's skill directory, keeping the layout:
   `persona/` beside `skills/`, with every `skills/<name>/` directory intact.
2. Load `persona/PERSONA.md` into the profile, then `skills/oss-contribution-workflow/SKILL.md` before
   any other member. The persona tells the agent to do that; the route table inside tells it which
   member to open next.
3. If your harness uses a manifest, `bundle.json` lists the members in procedure order and
   `persona/persona.json` carries the composition rules.

Verify it is self-contained: copy the folder somewhere else and check that no link resolves outside it.

## Why the target repo wins

The first rule of the Standard is that the repository you are contributing to has the final say. Its
`CONTRIBUTING.md`, its templates, its commit convention and its CI pins govern. The Standard fills gaps
where the target repo is silent, and it has one floor:

- **S1, no secrets**, and **S2, no private data**, cannot be weakened by any target repository. A guide
  that asks you to commit a live key or real customer rows is a conflict to raise with the user, not a
  rule to follow.

Everything else is negotiable, and the hand-back format makes you show your working: each rule you
credit to the target must be quoted from its own guide, and everything else is reported as a bundle
default.

## What is deliberately left out

- **Maintainer-side work.** Triaging and reviewing other people's pull requests is a different job with
  different powers. Nothing here is for that.
- **Scheduled or operator-specific automation.** No cron jobs, no private pipelines, no personal
  conventions. Every skill is written for a stranger contributing to a repo they do not own.
- **Any permission to act.** No skill grants the right to push, comment, request review or merge. The
  agent proposes; the human approves.

## Licence

MIT, see `LICENSE` in this folder. You can copy these skills into your own agent setup, modify them and
ship them, keeping the copyright notice.

The rest of this repository — the platform — is AGPL-3.0-or-later, see the root `LICENSE`. That is a
deliberate split: the Standard is meant to spread, the platform is meant to stay open.

## Contents map

```text
README.md       this file
LICENSE         MIT
NOTICE.md       author credit, the origin of every copied member, and the reference guides
bundle.json     members in procedure order, persona, status: draft
persona/        PERSONA.md and persona.json
skills/         one directory per member: SKILL.md, plus references/ and templates/ where used
```
