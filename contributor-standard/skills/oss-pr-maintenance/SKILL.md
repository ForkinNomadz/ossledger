---
name: oss-pr-maintenance
description: Use while a pull request is open and something moved. Handles a base branch that advanced, CI that went red, a reviewer who went quiet, conflicts, and the correct way to resubmit after a close.
---

# Pull request maintenance

## When to use

The pull request exists and the world changed: the base moved, a check turned red, a reviewer asked for
changes, a month passed, or the pull request was closed.

Every situation here has a cheap correct action and an expensive wrong one. The wrong ones all have the
same shape: doing something to the pull request that the reviewer did not ask for, without saying so.

## Method

### 1. Establish the real state before touching anything

```bash
gh pr view <number> --json state,headRefOid,baseRefName,mergeable,mergeStateStatus,reviewDecision,updatedAt
gh pr checks <number>
git fetch origin <base-branch>; git log --oneline -3 origin/<base-branch>
```

Write down the head sha and the base sha. Anything you do next is judged against them. Then classify:
base moved, check red, review asks, stale, or closed.

### 2. Base moved, no review yet: rebase

```bash
git switch <branch>; git rebase origin/<base-branch>
git push --force-with-lease origin <branch>
```

Rebase while nobody has reviewed. It keeps the diff clean and the history linear.

### 3. Base moved, review already on it: merge, or ask

If reviewers have commented, a rebase moves every line their comments point at. Merge instead:

```bash
git fetch origin <base-branch>
git merge origin/<base-branch>      # a merge commit in the PR is fine in most repositories
```

and say in a comment why you merged rather than rebased. If the repository's guide forbids merge commits,
ask in the thread before rewriting; that is a decision about their history, not yours.

### 4. A check went red

Do not push a speculative fix. Go to `oss-ci-failure-triage` and answer the question it asks: your
change, a stale test, or the project's own flake. Then come back here with the answer and the evidence.
Two lines in the thread ("this fails on the base too, see <link>" or "fixed in <sha>, it was mine") save
a reviewer a whole investigation.

### 5. Conflicts

```bash
git merge origin/<base-branch>    # or rebase, per step 2 or 3
git status --short
```

Resolve only the files your change owns. If a conflict is in a file you never touched, the resolution is
somebody else's decision: look at what landed upstream and take theirs, then check your change still
does what it claimed. Re-run your test after any conflict resolution. A conflict resolution that skips
the test is a silent regression.

### 6. Stale, no response

Two weeks of silence is normal on a volunteer project. One polite comment after that, with the state of
the world in one line, is correct:

```bash
gh pr comment <number> --body "Rebased onto <base> at <sha>, checks green, still applies cleanly. Happy to adjust the approach if you would prefer a different one."
```

Then wait. Do not ping weekly, do not tag a maintainer, do not open a duplicate to "get attention".
After a month of silence on a project that is otherwise active, the honest reading is that the change is
not wanted; ask directly in the thread and accept the answer.

### 7. Closed unmerged: resubmit properly or stop

Read the close comment first. Most closes are one of: superseded by another change, already fixed, wrong
approach, or out of scope.

- **Already fixed or superseded**: nothing to do. Say thank you if there was a human on the other end.
- **Wrong approach**: only reopen the conversation if you have a materially different approach, as a new
  pull request that references the old one, with one line explaining the difference.
- **Out of scope**: leave it. A rejected pull request argued twice is a relationship cost with no upside.

If you do resubmit, never reuse the old branch name, never force-push the old branch, and open a fresh
branch from the current base:

```bash
git switch -c <type>/<issue>-v2 origin/<base-branch>
# cherry-pick or re-apply the change, then the witness test again
```

The old pull request stays closed. Reference it in the new body: `Supersedes #<old>`, and say what
changed in one sentence.

## Stop conditions

- **Stop** if the fix for a red check would change production behaviour to make a test pass. That is not
  maintenance, it is hiding a problem (T1).
- **Stop** if a conflict touches code whose correct behaviour you cannot establish from the tests.
- **Stop** if the repository's rules on history (rebase versus merge, sign-off) are unclear: ask in the
  thread rather than guessing twice.
- **Stop** if the close comment says the change is out of scope and nothing has changed since.

## Completion

```text
PR <number>: <state>; head was <sha>, now <sha>; base <sha>
Situation: <base moved | check red | review asks | stale | closed>
Action: <rebase | merge | fix | comment | resubmit | nothing>, and why
Evidence: <checks after the action>; witness re-run <yes/no>
Thread: <what you told the reviewer, in one line>
```

## Worked example

A small fix sits for five weeks. The base moved to a new logging API, so the branch conflicts in one
file the change owns and one it does not. The owned file is resolved by hand; the other takes upstream
wholesale and the change is re-checked against it, because the fix depended on the old call shape. The
witness test still fails before and passes after, the thread gets one line saying what was rebased and
why the merge commit exists, and the pull request is mergeable again without the reviewer doing any
archaeology.

## Provenance

Written for this Standard from methods the author applies privately in open-source work. No upstream
text is reproduced.
