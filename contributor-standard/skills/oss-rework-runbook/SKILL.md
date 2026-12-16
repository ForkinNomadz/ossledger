---
name: "oss-rework-runbook"
description: "Turn a reviewed or rejected contribution into a bounded rework the reviewer can accept."
license: "MIT"
---
# OSS Rework Runbook

Most contributions are not rejected once; they are asked for changes, twice, by a reviewer with
limited time. Rework is the skill that decides whether the second round is cheaper than starting
again, and it works entirely offline: nothing here needs an account, a service or a network call.
The target repository's review conventions come first; this runbook organises the work.

## When to use

- A pull request has review comments or changes requested.
- A check failed after opening, or the base branch moved underneath the branch.
- A maintainer closed the change, and the lesson is worth keeping.
- Two rounds have happened and the third looks like it will repeat the second.

## Method

1. **Read everything before editing.** Every comment, every review state, every check, and the whole
   diff as it stands now. Sort the comments into four piles: actionable defects, questions,
   preferences, and items the latest commits already fixed. A reply to an already-fixed comment costs
   the reviewer a round; check the current diff before answering.
2. **Verify each finding against the current code** before changing anything. A reviewer can be
   working from an older commit, or can be wrong. Reproduce the defect; if it does not reproduce, say
   so with the evidence rather than changing the code to satisfy a mistaken comment.
3. **Classify the round: correction or redesign.** If the reviewer is asking for the same thing twice,
   the first fix was cosmetic. Name what you now understand, fix the cause, and say which previous
   commit missed it.
4. **Make the smallest coherent correction, with regression coverage.** Then re-run everything CI runs
   (L1) and re-read the entire diff, not just the new hunk: a fix for round one must not break round
   two, and reviewers notice when it does.
5. **Answer every thread with the actual outcome**, in three parts, using
   [templates/review-reply](../oss-contribution-workflow/templates/review-reply.md):

   - **what was wrong** - the reviewer's point restated in one line, so they do not have to scroll;
   - **what I did** - the change and where, or why it did not change and what would change your mind;
   - **checks** - the result, and the failing-before that makes it a result: the test or probe that
     fails without this fix, with its output, then the same one passing with it.

   Where the check was already failing before your change, the failing-before is not available, and
   the honest substitute is a comparison against the base: run the same check on the merge base without
   your commits and paste both failure lists. "N failures, identical with and without this change" tells
   the reviewer what they actually need to know. A "fixed" with no failing-before and no baseline is an
   assertion, and the next round will ask for it.

   Do not mark a thread resolved before its request is addressed. Answer the point, never the tone.
6. **Keep the round bounded.** Timebox one round to the comments raised, not to the whole improvement
   plan you can see. Everything else becomes a follow-up issue or a separate pull request, named as
   such in the reply, so the thread has a record of what was deferred and why.
7. **Rebase rather than merge** when the base has moved, if the repository prefers a linear history,
   and re-run the checks afterwards. A green run before the rebase proves nothing about the tree after
   it.
8. **Record the lesson offline.** Write it where the operator keeps notes: the repository, what the
   reviewer objected to, what the fix was, and what to do at the start of the next contribution so the
   round is not paid twice. A lesson that stays in one head is a lesson the next contributor pays for
   again. This is a local note - a file, a journal, a commit message - and it needs no service.

   If the operator uses a lessons ledger (for example the optional companion in the OSSLedger
   project), the same note can be filed there later; the runbook does not depend on it, and nothing in
   this skill requires an account.

## Deciding whether to continue

Rework is worth another round when: the reviewer's objection is about this change, the fix is
mechanical, and the maintainer is still engaged. It is not worth another round when: the objection is
to the premise (the feature is unwanted), two rounds produced no new information, or the ask has grown
beyond the issue. In those cases, say so plainly, offer the alternative, and let the user decide
whether to close.

## Stop conditions

- The change requested is outside the issue's scope, or the reviewer and the maintainer disagree: ask
  once, in the thread, quoting both.
- The base has moved and the conflict cannot be resolved without a rewrite the user has not agreed to.
- A fix would need credentials, permissions or data the user has not authorised.
- Two consecutive rounds produced no new information: escalate to the user rather than opening a third
  silent round.
- A reviewer asks for a secret or private data in the diff: that is the S1/S2 floor, so stop and ask.

## Completion

Return the round summary (per point: what was wrong, what you did, the checks with the failing-before
or the base comparison), the checks re-run with their results, the
threads answered and the threads deliberately left open with the reason, the lesson recorded in the
operator's own notes, and the rules behind the round in the hand-back shape the workflow skill
defines: the rules the target repository states, each with its sentence quoted from that guide, then
one line - all other rules: bundle defaults. Pushing, replying
or resolving needs the user's approval. Tool access and action permissions come from the host and the
user, never from this skill.

## Provenance

Original composition. The maintainer-feedback loop described here is written from practice, not copied
from a published guide. The three-part reply shape (what was wrong / what I did / checks) was added in
M1d so the response path carries the same proof discipline as `oss-evidence-review`: a fix is reported
with the result that shows it was needed.
