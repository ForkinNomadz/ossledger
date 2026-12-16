---
name: oss-scouting-and-fit
description: Use when choosing a repository or an issue to contribute to. Tests whether the project merges outsider work, finds work that is genuinely open, and says when not to open a pull request at all.
---

# Scouting and fit

## When to use

Before you spend an evening on a project. Also when you have three projects in mind and need to pick
one, or when you have found a bug and want to know whether it is worth a pull request.

This skill is about the decision, not the work: which project, which issue, and whether to open
anything at all. Once the answer is yes, go to `oss-issue-craft` for the issue, then
`oss-contribution-workflow` for the change.

## Method

### 1. Does this project merge work from people it does not employ?

Read the evidence, not the README. Three cheap checks, five minutes total:

```bash
# how alive is it?
gh repo view <owner/repo> --json pushedAt,pullRequests,stargazerCount
gh pr list --repo <owner/repo> --state merged --limit 30 --json author,mergedAt,number

# do outsiders get merged, or only closed?
gh pr list --repo <owner/repo> --state closed --limit 50 --json author,mergedAt,number,closedAt

# what happens to a first-time contributor?
gh pr list --repo <owner/repo> --search "is:pr author:@me" --state all
```

Then answer three questions in writing:

- **Recency.** When was the last merge from an author outside the maintainer group? A project that has
  not merged outside work in three months is not a contribution target, whatever its issue labels say.
- **Ratio.** Of the last fifty closed pull requests, how many were merged rather than closed unmerged? A
  high closed-to-merged ratio usually means the project prefers its own work, not that contributors are
  bad.
- **Response.** How long between an outsider's pull request and a human comment? Two weeks of silence on
  a small fix tells you what your own pull request will get.

### 2. Find work that is actually open

An open issue is not an open invitation. For each candidate:

```bash
# is someone already on it?
gh issue view <number> --repo <owner/repo> --comments
gh pr list --repo <owner/repo> --state all --search "<the symbol or file the fix touches>"
gh search prs --repo <owner/repo> "closes #<number>" --state all
```

Then check the three ways an issue is already taken, in order of how often they catch you out:

1. **An open pull request that references it.** `gh pr list --search "<number>" --state open` and read
   the bodies. A pull request that fixes it and does not say so still fixes it.
2. **A recently merged change that already did it.** Search the code, not just the issue list: `git log
   -S "<symbol>" --since=90.days` on a fresh clone answers this in seconds.
3. **The maintainer is doing it.** Their own branch, a draft pull request, or a comment saying "I'll take
   this". Look at the last few commits and the open pull requests by the maintainer before you start.

### 3. Judge fit honestly

Score the candidate on four lines and stop if any of them is bad:

- **Can you reproduce it in under an hour?** If not, it is a research project, not a contribution.
- **Can you describe the change in one sentence?** If it needs "and", it is two pull requests (F1), and
  the maintainer will treat the pair as scope creep.
- **Does the fix need a design decision only the maintainer can make?** Then the deliverable is an issue
  with a proposal, not a pull request.
- **Will you still answer review in a week?** An abandoned pull request costs the maintainer more than
  no pull request.

### 4. Decide the entry point

| The situation | What to open |
|---|---|
| Typo, comment, one-line obvious fix | A pull request, no issue |
| A bug you reproduced | An issue with the reproduction, then a pull request that closes it |
| A bug with several possible fixes | An issue proposing the fix you would make |
| A feature, or anything crossing a module boundary | An issue, and wait for a maintainer to agree |
| The project has no CONTRIBUTING and no recent outside merges | Nothing. Watch it, or fork it privately |

## Stop conditions

- **Stop and pick another project** when the last three outside pull requests went unanswered, or when
  every merged pull request in the last quarter is by the same two people.
- **Stop and write an issue instead** when the change needs a schema, API or behaviour decision, or when
  you cannot reproduce the bug yourself.
- **Stop entirely** when the fix needs a secret, a credential, or data you do not have the right to
  share. That is S1 and S2 (see `references/contributor.md` in `oss-contribution-workflow`), and no
  maintainer's guide can lower it.

## Completion

Return a short scouting note, not an essay:

```text
Project: <owner/repo>
Liveness: last outside merge <date>; merged <n> of the last 50 closed PRs; median first response <days>
Candidate: <issue number or the bug in one line>
Taken already: <what you checked, and what you found>
Entry point: <issue first | pull request straight away | nothing>
One-sentence change: <the sentence>
Next: <the skill to open>
```

## Worked example

A project looks perfect: 4,000 stars, a "good first issue" label, a friendly README. The last outside
merge was seven months ago, and 41 of the last 50 closed pull requests were closed unmerged, most with no
comment. Two of the five "good first issue" items have open pull requests attached that nobody has
reviewed. The honest scouting note says: not a contribution target right now, and the evening is better
spent on the smaller project that merged four outside fixes last month.

## Provenance

Written for this Standard from methods the author applies privately in open-source work. No upstream
text is reproduced. The three reference guides listed in `NOTICE.md` inform the habits and are linked,
not quoted.
