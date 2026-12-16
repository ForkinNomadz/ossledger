# Review reply

One reply per thread, addressed to the point. The goal is that the reviewer can close the thread
without re-reading the code. Delete the hint lines.

## When the comment is right

Three parts, in this order. The reviewer should be able to close the thread without opening the code.

> **Reviewer:** <their point, in one line - quoting it saves them scrolling>

**What was wrong.** <One or two sentences: the mechanism the reviewer found, or the behaviour they
objected to. Say it plainly; if they were right, this part is where you say so.>

**What I did.** Fixed in <commit sha or "the latest push">: <what changed, in one line>. <Where: file
and function.>

**Checks.** <The failing-before and the passing-after, or the base comparison.>

```text
# without the fix: fails
<command>
<the failure, trimmed to the assertion>

# with the fix: passes
<command>
<the pass>
```

If the check was already failing before your change, the failing-before does not exist. Run the same
check on the merge base without your commits and paste both lists instead:

```text
# merge base, without this change
<command>
<the failure list>

# this branch
<command>
<the same failure list, identical apart from the fix>
```

Ready for another look.

## When the comment is a question

> **Reviewer:** <the question>

<the answer, first sentence, no preamble. Then the evidence: file, line, test, or the doc that
settles it.>

## When the comment is wrong, or already fixed

> **Reviewer:** <their point>

I think this one is already handled by <commit sha>: <what that commit does>. Here is the current
code path, so you can check me:

```text
<file:line, and the two or three lines that show the behaviour>
```

If I have misread your point, tell me what you would expect to see instead and I will take another
look.

## When you disagree on design

> **Reviewer:** <their proposal>

Two options, and why I picked the second:

- <their proposal>: <its cost - what it makes harder, what it breaks, what it adds>
- <what is in the diff>: <why it is cheaper, with the constraint that decided it>

I am happy to change it if <the condition that would change my mind>. Otherwise I would like to keep
this one and record the trade-off in the code comment.

## Rules that apply to every reply

- Answer the request, not the tone. No opening apology, no "great catch".
- Every fix gets a failing-before or a base comparison. A fix reported without one is a claim, and the
  next round will ask for it.
- Never mark a thread resolved before its request is addressed.
- Never argue the reviewer's competence; argue the code, the evidence, or the requirement.
- If a round asks for more than the issue's scope, say which part you are doing now and offer the rest
  as a follow-up, in the reply, so the thread has a record.
- Nothing is posted on the user's behalf without approval.
