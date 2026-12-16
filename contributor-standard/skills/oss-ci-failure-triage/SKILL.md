---
name: oss-ci-failure-triage
description: Use when a check on your pull request is red. Decides whether it is your change, a stale test, or the project's own flake, proves the answer, and says what to write in the thread.
---

# CI failure triage

## When to use

A check went red on a pull request, or on the base branch while your pull request was open. Also when a
test that passed locally fails in CI, or one that failed locally passes in CI.

The deliverable is not a green check. It is a correct claim about whose problem it is, with evidence.

## Method

### 1. Read the failure, not the summary

```bash
gh pr checks <number>                       # which checks, which state
gh run list --branch <branch> --limit 5
gh run view <run-id> --log-failed | head -60
```

Copy the first error and the file and line it names. A red X with no reading is how people end up
"fixing" an unrelated test. Note the exact job name and runner image too, because a failure that only
appears on one runner is usually environmental, not logical.

### 2. Reproduce on your tree before forming a theory

```bash
git fetch origin <base-branch>
<the project's test command for that single file or test>
```

Three outcomes:

- **Fails locally too**: it is real, and yours to understand. Go to step 3.
- **Passes locally**: the difference is environmental (interpreter version, missing service, ordering,
  parallelism). Compare against what the CI job actually runs, then go to step 4.
- **Cannot run locally**: say so, and use CI as the loop, but keep each run to one change so you learn
  something from each.

### 3. Ask whether the base is red too

This is the single most valuable check, and it takes two minutes:

```bash
git stash push -u                       # set your change aside
<the same test command on the base commit>
git stash pop
```

If it fails identically without your change, the failure is pre-existing. Do not fix it inside your pull
request (F1); report it, with the command and the identical output, and let the maintainer decide.

If it passes without your change and fails with it, the failure is yours. Then the question is where: the
test may be right and your code wrong, or the test may be stale and your code right. That decision is the
heart of this skill.

### 4. Separate the four usual causes

| Symptom | Usual cause | What proves it |
|---|---|---|
| Passes alone, fails in the suite | Order dependence or shared state | Run the file alone, then run the whole suite with `-p no:randomly` or the project's equivalent, and diff |
| Fails only on CI | Environment: version, service, filesystem, timezone | Compare the CI job's setup steps with yours; run the same container or version locally |
| Fails with a different error each run | Flake in the project's own machinery, or a timing assumption | Run it ten times; check whether the project's issue list already reports it |
| Fails on a line you did not touch, only with your change | A genuine coupling your change broke | Find the shared state or contract between the two places |

### 5. Decide, and prove the decision

- **Your code is wrong**: fix the code, keep the test as it is. The test caught something; that is the
  system working.
- **The test is stale**: the test asserts on an implementation detail your change legitimately moved.
  Fix the test, and say in the pull request why the old assertion no longer describes the contract.
  A test rewritten to match new behaviour must still fail if the behaviour regresses: prove that by
  breaking the behaviour once and watching it fail.
- **The project's flake**: do not touch it in your pull request. Comment with the evidence (ten runs,
  the same failure, the existing issue link if there is one) and re-run the job.

The hard line: never change production behaviour to make a test pass, and never delete or skip a test to
get green. If a test blocks you and you believe it is wrong, escalate in the thread with the evidence
(T1, L1).

### 6. Say something useful in the thread

```text
`<check name>` failed on <sha>. It is not this change: the same failure appears on <base sha> with the
change stashed. Command and output: <two lines or a link>.

Local run of the same test on CI's interpreter version passes, so it looks environmental. Re-running.
```

or

```text
`<check name>` failed on <sha> and it was mine: <the cause in one line>. Fixed in <sha>, the test that
caught it is unchanged.
```

That is the whole etiquette. A reviewer should be able to read your two lines and know whether to worry.

## Stop conditions

- **Stop** before touching a failing test until you have run it on the base without your change.
- **Stop** if the honest fix is a production change that your pull request was not about: that is a
  second pull request, or an issue.
- **Stop** if the check is red because the project's CI is broken for everyone. Report, do not work
  around it, and do not merge around it.
- **Stop** if you are about to re-run the same job a third time hoping for a different result.

## Completion

```text
Check: <name> on <sha>
Reproduced locally: <yes, command and first error | no, and why>
Base comparison: <fails identically | passes without the change>  (command shown)
Cause: <my change | stale test | project flake | environment>
Action: <fix code | fix test with the failing proof | report and re-run>
Thread: <the two lines you posted>
Checks after: <state>
```

## Worked example

A pull request changes a date formatter. The type-check job goes red on a test file the change never
touched. Running the file alone passes; running the whole suite fails. The cause is a fixture that
freezes time in a module-level variable, which the change's import order now loads earlier. The test is
stale, not wrong about the behaviour: it is rewritten to freeze time per test rather than at import, and
proven by moving the formatter back to the old behaviour once and watching the rewritten test fail. The
thread says: it was ours, here is the cause, the assertion about behaviour is unchanged, the fixture is
what moved.

## Provenance

Written for this Standard from methods the author applies privately in open-source work. No upstream
text is reproduced.
