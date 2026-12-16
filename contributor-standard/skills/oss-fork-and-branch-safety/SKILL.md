---
name: oss-fork-and-branch-safety
description: Use when working from a fork or managing PR branches. Covers the two silent disasters (deleting a branch that closes your PR, and looking up PRs by branch name alone), identity attribution, and keeping a fork current.
---

# Fork and branch safety

## When to use

Any time a pull request lives on a fork: before you delete a branch, before you reuse a branch name,
before you force-push, and whenever a script looks up pull requests by branch name.

Two operations here fail silently and expensively. Neither gives you a warning.

## Method

### 1. Never delete a fork branch that still has a pull request

Deleting the branch **on the fork** closes the pull request on the upstream repository: no prompt, no
comment, no undo. The pull request shows as closed and a maintainer sees an abandoned contribution.

Before deleting anything, look the branch up properly:

```bash
gh api --method GET repos/<upstream-owner>/<upstream-repo>/pulls \
  -f state=all -f 'head=<your-login>:<branch-name>' -f per_page=100 \
  --jq '.[] | select(.head.repo.owner.login=="<your-login>" and .head.ref=="<branch-name>") | {number, state, title}'
```

Only trust a hit when the returned head owner and head ref match your branch exactly. A search by branch
name alone also returns branches of the same name from other forks, which is how people delete the wrong
thing. Then:

- open pull request on that branch: **do not delete**;
- closed or merged pull request: safe to delete;
- no pull request: safe to delete on the fork, and say so in your summary.

Deleting only the **local** branch is different and much safer: the pull request lives on the fork's ref,
so local tidying does not touch it. Do that first when you only want a clean workspace.

### 2. One branch, one pull request, and never reuse the name

```bash
git switch -c <type>/<issue-number>-<short-slug> origin/<base-branch>
```

Reuse a branch name and the push reopens nobody's pull request but does overwrite your own history, and
a branch whose pull request was closed can be resurrected by accident. After a pull request is closed
unmerged, start a new branch with a new name and link the old pull request in the new body.

If a pull request is open, the branch is frozen in one respect: do not rewrite its history while a
reviewer is reading it. Add commits. If you must rebase, say so in a comment first, because the review
comments are anchored to line numbers that a rewrite moves.

### 3. Keep the identity honest (C3)

Check what your commits will say before you publish them:

```bash
git config user.name; git config user.email
git log --format='%an <%ae>' origin/<base-branch>..HEAD | sort -u
```

If the repository wants a specific author identity (a `Signed-off-by` line, a `noreply` address for CI
attribution, a DCO sign-off), it says so in its guide. Follow it exactly; never invent an identity that
is not yours, and never sign off on somebody else's behalf.

### 4. Keep the fork current without breaking your pull request

```bash
git remote add upstream https://github.com/<upstream-owner>/<upstream-repo>.git 2>/dev/null || true
git fetch upstream <base-branch>
git switch <your-branch>
git rebase upstream/<base-branch>        # only while the PR has no open review, or after saying so
git push --force-with-lease origin <your-branch>
```

`--force-with-lease` refuses if somebody else pushed to your branch. Plain `--force` does not, which is
why it never appears in this Standard. If the rebase produces conflicts in files you did not touch, stop
and read `oss-pr-maintenance` before resolving them.

### 5. Recover a pull request you closed by accident

```bash
gh pr view <number> --json closedAt,headRefName        # find the closure commit
git switch -c <new-branch-name> <the-sha-you-pushed>
git push origin <new-branch-name>
gh pr reopen <number>                                  # works only if the branch exists again
```

If the number cannot be reopened, open a new pull request from the new branch, say plainly that an
earlier attempt was closed by deleting its branch, and link it. Maintainers respond well to the honest
version and badly to a silent duplicate.

## Stop conditions

- **Stop** any branch deletion when the owner check above is inconclusive or the API call fails.
- **Stop** before force-pushing to a branch with an open pull request that has review comments on it.
- **Stop** if your commit identity is not yours, or you cannot sign off as the repository requires (C3).
- **Stop** if the rebase needs a decision about conflicting behaviour, which belongs in the pull request
  thread, not in a silent resolution.

## Completion

```text
Branches: <created> <deleted> <kept, and why>
PR state per branch: <number, state, exact head owner and ref>
Identity: <name and email on the commits>; sign-off <yes/no per the repo's rule>
Fork sync: <upstream base sha>; rebased <yes/no>; force-push <lease-protected>
Recovery needed: <none | the steps above>
```

## Worked example

Tidying a messy fork, a script deletes eleven merged branches and one that looks stale. The open
pull request on that last branch closes immediately. The recovery is quick, because the head commit is
still reachable: recreate the branch at that exact sha, push, reopen the number, and post one line saying
what happened. Two minutes of recovery against a maintainer who now wonders what else you delete in a
hurry. The pre-delete check in step 1 took four seconds and would have refused.

## Provenance

Written for this Standard from methods the author applies privately in open-source work. No upstream
text is reproduced.
