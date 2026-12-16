---
name: oss-evidence-review
description: Use when reviewing someone else's pull request, or when checking findings that arrived from elsewhere - a bot review, an audit, an advisory. Fixes the commit under review, verifies each finding from a real entry point, and gives every finding exactly one proof level.
---

# Evidence-based review

## When to use

- You are asked to review a pull request: a maintainer's, a pod member's before it goes upstream, or
  your own before you hand it to a human.
- Findings arrive from somewhere else and you have to decide whether they are real: a bot review, an
  audit report, a security advisory, a colleague's list, a comment from the thread.
- A second round: fixes were pushed and you have to say what closed and what did not.

Not this skill: hardening your own branch before you open it (that is
[oss-pr-preflight](../oss-pr-preflight/SKILL.md)), and answering review comments on your own change
(that is [oss-rework-runbook](../oss-rework-runbook/SKILL.md)). Those two carry their own steps; this
skill does not repeat them.

## Method

The one rule everything else follows: **what was not checked is reported as not checked, never as
clean**, and a verdict reaches exactly as far as the evidence under it.

### 1. Fix the revision, and say which one at the top

Everything is reviewed against exactly one revision. A review that does not name it cannot be
re-checked later, and cannot be told apart from a review of last Tuesday's push.

```bash
gh pr view <n> --json headRefOid,baseRefName,mergeable,mergeStateStatus,reviewDecision,body,files,commits
git fetch origin <base-branch>
git merge-base origin/<base-branch> <head-sha>     # what the change is measured against
```

- The first line of the review is the head sha and the base sha, with the commit and file counts.
- Every finding's location is `path:line @ short-sha`, so a reader who is on a later push knows
  whether the finding still applies.
- Check whether the description still matches this head: figures, file names, "verified" claims. A
  description written for an earlier commit is itself a finding, and the cheapest one for the author
  to fix.
- For findings that came from elsewhere: work out which revision the reporter was reading (they say
  it, or it follows from their line numbers). Check their lines against that revision and the effect
  against the current one. On a shallow clone, fetch the tags first, or "affected versions" stays a
  guess.

### 2. Cheap checks first, and record what they covered

These are small and they are the last thing to fit when time or budget runs out — which is exactly
how a review ends up with "duplicate search: not run" and a long read nobody asked for. Run them
before the deep reading.

```bash
gh search prs --repo <owner/repo> "<symbol>" --state all --limit 20     # the same work, elsewhere
gh search prs --repo <owner/repo> "<symptom or error text>" --state all
gh pr list --repo <owner/repo> --state all --search "<touched path>"    # overlapping branches
gh api repos/<owner>/<repo>/pulls/<n>/reviews --paginate                # what reviewers said
gh api repos/<owner>/<repo>/pulls/<n>/comments --paginate               # inline threads
gh api repos/<owner>/<repo>/issues/<n>/comments --paginate              # bot summaries live here
gh pr checks <n> --json name,bucket,link                                # CI on THIS head, read twice
```

- Write down the search terms and the states you searched. "Nothing found" without the terms is an
  assertion; with them it is a check somebody else can repeat.
- Read the existing reviews before forming your own, and carry their findings under "already
  reported" with their status on this head: fixed, open, or disputed by the author. Do not re-filter
  what a human already filtered.
- Check whether your own points are new by searching the review texts for the symbol.
- Read CI twice, and only on this head. A green check from two pushes ago is not a check on this one.

### 3. Read for candidates, not for findings

Nine passes over the diff. Each produces **candidates**: a line, a claimed mechanism, and the entry
point that reaches it.

1. **Core correctness** — does the change do what the description says, including the edges and the
   error paths? Do the error paths fail closed?
2. **Consumers** — every caller of the changed signature, return shape, stored key or wire field.
   The bug is usually one caller away from the change.
3. **Trust boundaries** — permissions, path containment, outbound requests, secrets in logs or
   process arguments, anything that fails open.
4. **Cost** — what the change adds per request in reads, writes, network or tokens; who pays for it,
   how often, and whether the figure was measured or assumed.
5. **Regression** — the same input on base and on head. Declared behaviour changes are listed
   separately; they are not regressions.
6. **Tests** — does the test create the condition in which the bug would occur? Is the fixture built
   through the real write path or hand-seeded? Does a test fail without the fix?
7. **Claims against reality** — every number, every "verified", every "no new keys" in the
   description, checked against the diff and CI.
8. **Merge shape** — migrations (a shipped one is never edited), commit hygiene, conflicts with the
   base, docs or changelog the repository asks for.
9. **Scope** — does it solve the problem completely, and does it contain anything that was not asked
   for? Both directions are findings: a fix that stops at 80 per cent and leaves the rest "for later",
   and a change of four hundred lines where forty would have closed the issue.

A candidate's line number is reliable. Its explanation is not — that is what step 4 is for.

### 4. Verify each candidate before it is a finding

For every candidate, in this order:

1. **Reach it from a real entry point.** Read the path from a request, a CLI call, a UI event or a
   scheduled job all the way to the line. "Right defect, wrong door" is the most common error in a
   review written from an audit: the line is real, the trigger the reporter names never gets there,
   and a different trigger does. Report both doors when they differ.
2. **Probe base against head** where a probe is possible: the same test, script or input on both
   revisions. A difference is the finding; no difference removes the regression half of the claim.
3. **Give it exactly one proof level:**

   | Level | What it means | Where it may appear |
   |---|---|---|
   | `executed` | a test, probe or reproduction ran; the output is in the review | findings |
   | `read` | the path was read from entry point to effect, not run | findings |
   | `hypothesis` | an interpretation without a complete path (a bot's guess, a hunch, a pattern match) | **not verified only** |

4. **Severity may not exceed proof.** A hypothesis is never a blocker, however plausible the
   mechanism sounds. One missing reading — does the handler fire at all when the value is unchanged?
   — routinely removes the point everybody was most worried about.
5. **Causal and design explanations carry the same burden.** "That is intentional" and "that race was
   fixed" need a comment, a test, a commit message or the author saying so. Otherwise they are
   hypotheses too.
6. **Outcome per candidate:** confirmed · confirmed with correction (which part holds, which does not)
   · not reproducible (with what you tried) · refuted (with the counter-evidence). Everything refuted
   goes on the negative list with its reason.

### 5. Order, grade, report

- Severity comes from effect × proven reachability × frequency. A security finding also gets a
  weakness class and, where it is a real vulnerability, a vector — not an adjective.
- Order findings by urgency, one line of why: "first before second because the first touches the
  operator's credentials".
- **Declared behaviour changes** get their own block. Confirm them, do not grade them.
- **Checked and found in order** — the negative list — is part of the review. It is the coverage
  evidence, it tells the author what not to worry about, and it saves the next reviewer the same work.
- **Not run / not verified** is explicit and concrete: which suite, which path, which question for the
  author. A gate that could not run is named as not run and it lowers the verdict; it is never turned
  into a paragraph that reads as if it happened.
- Words like verified, clean and closed are used exactly as far as the evidence reaches. A probe that
  covered one code path does not make the feature clean.

### 6. Second round: judge the fixes, not the change again

When fixes arrive, review them against the findings:

- per original finding: **closed** · **partly closed** · **open** · **new** · **regressed**;
- per fix, a failing-before proof: the test fails without the fix (stash the source, run, restore,
  run) or the probe output from before and after. A fix with no failing-before is a claim;
- anything the fix broke is a new finding, with the same proof rules;
- a new head sha means a new scope line at the top, and the findings that touched changed files get
  re-checked against it.

### 7. Draft it for the user, post nothing on your own

A review is outward-facing the moment it is posted, and it is read by people whose time you do not
own. Write the review in full, show it to your user, and post, comment or send only with their
approval — unless they explicitly asked you to post it in this task. The same holds for replying to a
reporter or to a bot: draft first.

Use [templates/review.md](templates/review.md) for the body.

## Stop conditions

- **Stop** if the head moved while you were reviewing: re-fix the revision, re-check the findings in
  the files that changed, and report both heads.
- **Stop** if you cannot fix the revision at all (no sha, no access, a private repository you were not
  given): say which checks could not run and why, and do not return a verdict above what you saw.
- **Stop** if a finding is still a hypothesis: it goes under not verified, not into the findings.
- **Stop** if the review would need powers beyond reading: pushing, merging, closing, labelling or
  requesting changes is the maintainer's job, and this skill writes reports, not actions.
- **Stop** if the same check fails twice in the same way: change the approach rather than repeating
  the call, and say in the review which approaches you tried.

## Completion

```text
Revision: <head sha> against <base sha>; <n> commits; <n> files
Cheap checks: duplicate search <terms and states> -> <nearest hit or none>; existing reviews <n>; CI on this head <state>
Candidates: <n> -> findings <n> (executed <n>, read <n>), not verified <n>, refuted <n>
Findings: <one line each, with proof level and location>
Checked and held: <n> items
Not run / not verified: <list, or "none">
Second round: closed <n>, partly <n>, open <n>, new <n>, regressed <n>
Verdict: <one line>
Drafted for: <user approval pending | posted at the user's request>
```

## Worked example

A one-commit change to a cache's eviction path, reviewed by someone who did not write it. The head is
fixed at the first line, and the description's claim — "eviction is now O(1)" — is checked against the
diff: the new index is built on every write, so the claim holds for eviction and not for writes, which
are the hot path. That is a candidate, not a finding.

The cheap checks first: a duplicate search on the index name finds a closed pull request from four
months ago that was rejected for the same reason (the write cost), and the search terms go in the
review. CI is green on this head, read twice. The description still matches the head.

Reading for candidates turns up two more: a caller that still sorts the evicted list (dead work, but
harmless), and a test that seeds the index by hand rather than through the write path, so it cannot
see the cost. Verification decides their fate: the write-path cost is measured — a probe on base and
head, output pasted — so it is a finding at `executed`; the caller is traced from the request handler
to the sort and back, so it is a finding at `read`, and it is a note rather than a blocker; the test
is read end to end, and the fixture does bypass the write path, which is confirmed `read` and stated
as a weakness in the evidence rather than a defect.

One candidate dies here: the reviewer's own hunch that the index leaks entries when an entity is
deleted. Tracing the delete path shows it goes through the same write function, so the index is
rebuilt — refuted, and it lands on the negative list with the line that shows it. The verdict says
what the review covered: three findings, two probes run, the migration path read but not run.

## Provenance

The method, and the three-tier proof discipline behind it, come from a review skill written by
GottZ, who offered it for this Standard. It is carried across in new English wording for this Standard rather than translated: the numbering,
the internal labels, the vendor-specific framing and the German-language rules are not part of this
text. Credit is recorded in `NOTICE.md`.
