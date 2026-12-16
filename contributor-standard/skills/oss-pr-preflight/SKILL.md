---
name: oss-pr-preflight
description: Use in the hour before opening a pull request. Runs the duplicate search, checks the base is current, confirms the evidence and the honest description, and stops a pull request that would waste a maintainer's time.
---

# Pull request preflight

## When to use

You believe the change is finished. Before you press the button that tells another human to spend their
evening reading it. Every check here has caught a real, avoidable mistake; none of them takes long.

If preflight fails, you fix it and run it again. A new commit means a fresh run: evidence bound to an
earlier head is not evidence about this one.

## Method

### 1. Search again, today

The single most common wasted pull request is the one somebody else already opened. Search with several
phrasings, open and closed, issues and pull requests:

```bash
gh search prs --repo <owner/repo> "<the symbol>" --state all --limit 20
gh search issues --repo <owner/repo> "<the symptom in the reporter's words>" --state all --limit 20
gh pr list --repo <owner/repo> --state all --search "<the file you touched>"
```

Use four to six phrasings: the function or class name, the error text, the file path, the behaviour as a
If a pull request already exists, work out whether it addresses the same problem or a
neighbouring one, and record that judgement in your body. Same problem: stop.

### 2. Confirm the base is current

```bash
git fetch origin <base-branch>
git log --oneline HEAD..origin/<base-branch> | head    # what landed since you branched
git diff --stat origin/<base-branch>...HEAD            # what you are actually proposing
```

If the base moved, either rebase onto it now or say in the body which commit you tested against. Never
let a reviewer discover the drift for you. Your branch must also be the only change in the diff: if
`git diff --stat` shows files you did not intend, they are unrelated changes (F1).

### 3. Prove the change with a witness

The evidence that survives review is a pair, not a green run:

```bash
# with the fix stashed: the new test must fail
git stash push -- <the source file>
<run the single new test>
git stash pop
# then it must pass
<run the single new test>
```

Put both outcomes in the body, with the command. "Tests pass" without a before is not evidence of a fix
(T1). If the suite is red for unrelated reasons, run the same tests on the base commit without your
change and report the identical failure list: "N pre-existing failures, the same with and without this
change" is a strong, honest sentence.

### 4. Read your own diff as a hostile stranger

```bash
git diff origin/<base-branch>...HEAD
```

Look for four things, in this order: anything that does not belong to the one sentence (F1); a test that
asserts on a mock rather than the real path; a comment that explains the change to you rather than to a
reader; a name you would have to justify (C2: follow the repository's language and spelling, not your own
house style).

Then the secret scan, on the staged diff, with your own eyes:

```bash
git diff --cached | grep -nEi "api[_-]?key|token|secret|password|BEGIN [A-Z ]*PRIVATE KEY" || echo "clean"
```

A credential in the diff is not a style problem. Remove it, rotate it if it was real, and never mention
its value in the pull request (S1).

### 4a. Name every consumer of what you changed

For every changed function, flag, stored key or wire field, list the callers and the readers of that
state and write them into the body. This is the most common review finding, and it is the one you can
still fix for free:

```bash
git diff origin/<base-branch>...HEAD --name-only
gh search code --repo <owner/repo> "<changed symbol>" --limit 50
rg -n "<changed symbol>" --type-not md          # including the paths that read the state, not just call it
```

One test per class of consumer. A caller you cannot name is a caller you have not looked for.

### 4b. The completeness-and-nothing-more test

Two wrong directions, and the change has to be right in both. Walk the diff hunk by hunk and give
each hunk an owner: the finding, the requirement, the test, or nothing. A hunk with no owner is scope
you did not need.

| Hunk | Owner | Could a smaller change have carried it? |
|---|---|---|
| `<file:lines>` | `<finding / requirement / test>` | `<yes, and why it did not / no>` |
| `<file:lines>` | — | **remove** |

Then the question in words, because the table is only a tool: **would a smaller change have solved the
whole problem?** If yes, the smaller change is the right one. And the other way round: **does this
solve the class of problem, or only the reported case?** A fix that covers the reported input and
leaves its siblings broken is too small, and a reviewer will find the siblings.

### 4c. Map every claim in the description to a line or a test

Read the body you are about to submit as a list of assertions. For each one — a number, a "verified",
a "no new keys", a "fixes the crash" — point at the diff line or the test that makes it true, or cut
it. Anything that takes effect later than the description implies says so ("takes effect on the next
start", not "immediately").

### 4d. A fresh read by someone who did not write it

Before opening, the diff gets read once by someone who has not spent the day inside your intention:
a colleague, a second agent, or — with none available — you, reading only the diff, cold, from the
base commit up, without consulting your own notes. Ask for the three things a reviewer would give:
the caller you missed, the claim that does not hold, the hunk that does not belong.

### 5. Fill the template, do not replace it

Open the repository's `.github/PULL_REQUEST_TEMPLATE.md` (or the template the guide points at) and answer
its sections in order. Delete nothing it asks for. Then write the body in three parts:

- **What and why**, in two sentences: the behaviour before, the behaviour after.
- **Evidence**: the failed-then-passed pair, the exact command.
- **Scope**: what you deliberately did not change, and why (this prevents a reviewer asking for it).

Link the issue the way the repository asks (`Closes #123` where it uses keywords). If you did not open an
issue, say why in one line.

### 6. Confirm the branch is the one you think it is

```bash
git rev-parse --abbrev-ref HEAD
git log --oneline origin/<base-branch>..HEAD
gh pr list --repo <owner/repo> --state open --head <your-branch>
```

One branch, one change, no existing open pull request on that branch. If a pull request already exists
for the branch, you are updating it, not opening one: go to `oss-pr-maintenance` instead.

### 7. After every push, re-read the description

A push changes the head, and the description was written for the old one. Numbers, file names, "N
tests pass", the sha you quote — all of it goes stale silently, and the finding "your description no
longer matches your head" is the one a reviewer can make in ten seconds. Re-read it on every push;
this is not a step you did once.

## Stop conditions

- **Stop** if the duplicate search finds an open pull request that covers the same case, or a merged
  commit that already fixed it.
- **Stop** if the witness is missing: no failing-before pair means you are proposing an untested change
  (T1).
- **Stop** if the diff contains a credential, a private URL, or somebody else's data (S1, S2).
- **Stop** if the change needs more than one sentence to describe (F1). Split it.

## Completion

```text
Duplicate search: <phrasings used>; nearest hit <link or "none">
Base: <sha> as of <date>; drift <n commits or "none">
Witness: <failed command and output> then <passed command and output>
Diff: <files and line counts>; unrelated changes <none>
Consumers: <list, or "none beyond the changed file">
Hunks: <n> hunks, <n> with an owner, <n> removed as scope
Claims: <n> claims in the body, each mapped to a line or a test
Fresh read: <who or what read the diff cold>; findings it produced <n>
Body: template sections answered <yes>; issue linked <link or why not>
Branch: <name>; existing open PR on it <none>
Decision: open / send back to <skill>
```

## Worked example

A one-line null check, ready to open. The duplicate search finds a pull request from eleven days ago
touching the same function: it guards a different caller, and its body says so. Ours covers the path the
issue described, so the body states the difference in one sentence and links the other pull request.
The base has moved two commits; one is a signature change in a neighbouring module, so the branch is
rebased before opening rather than after a red CI run. Same change, twenty minutes later, and the
reviewer sees a pull request that already knew about the other one.

## Provenance

Written for this Standard from methods the author applies privately in open-source work. No upstream
text is reproduced. The consumer sweep, the completeness-and-nothing-more test and the cold read were
added in M1d as the pre-submission half of evidence-based review (see `oss-evidence-review`); the
reviewing half is there and is deliberately not repeated here.
