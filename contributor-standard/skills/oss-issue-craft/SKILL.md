---
name: "oss-issue-craft"
description: "Write an issue a maintainer can act on, and know when not to open one."
license: "MIT"
---
# OSS Issue Craft

An issue is a request for someone else's unpaid time. Make it answerable: a maintainer should be able
to reproduce, fix or dismiss it without asking a question. The target repository's own issue
templates, labels and triage conventions come first; use them wherever they exist.

## When to use

- A bug is suspected and the cause is not yet known.
- A feature seems missing, or a behaviour is surprising enough that the documentation is probably
  wrong.
- A change is too large or too opinionated to open as a pull request without agreement first.
- A security problem exists (stop at the security branch below, before writing anything public).

## Method

1. **Search before you write.** Open and closed issues, discussions, pull requests, the changelog and
   the current default branch. If the repository has been asked already, add your evidence to that
   thread instead of filing a duplicate. A duplicate costs a maintainer the same reading time as a
   new report and returns nothing.
2. **Pick the right door.** Most projects separate bug reports, feature requests and usage questions,
   and route security to a private channel. A support question filed as a bug trains maintainers to
   triage noise; a vulnerability filed publicly is a disclosure, not a report.
3. **Use their template.** Fill every field, in their order, with their vocabulary. If there is no
   template, use [templates/bug-report](../oss-contribution-workflow/templates/bug-report.md) or
   [templates/feature-request](../oss-contribution-workflow/templates/feature-request.md).
4. **Reduce the reproduction.** Trim to the smallest case that still shows the problem and say how to
   run it, on what version, in what environment. "It does not work" costs a round; a one-command
   reproduction is usually a fix in the first reply.
5. **Separate observation from diagnosis.** "It returns an empty list when the window is exactly 30
   days" is evidence. "The boundary check is off by one" is a diagnosis and may be wrong. Put the
   observation first, label the suspicion as a suspicion, and let the maintainer disagree with it
   without having to argue with your facts.
6. **Say what outcome you want.** A fix, a workaround, a documentation correction, or agreement to a
   pull request. If you intend to open the pull request yourself, say so and name the scope you plan
   to touch, so the approach is agreed before the work.
7. **Sanitise before posting.** No credentials (S1), no home paths, private hostnames, customer data or
   internal ticket ids (S2). A public issue is public forever, and editing it later does not undo the
   exposure.
8. **Keep it one issue.** Two problems in one report get triaged as one problem; if they need separate
   fixes, they need separate issues. Link them instead of merging them.
9. **Follow the thread.** Answer questions with evidence, accept a "wontfix" that comes with a reason,
   and close the issue yourself once the outcome is delivered or the maintainer has decided.

## The security branch

If the problem could let someone read, change or delete data they should not reach, or run code they
should not run: **stop**. Do not open a public issue, do not paste a proof of concept into a
discussion, and do not post the reproduction. Find `SECURITY.md` or the project's stated private
channel and use it. If there is no channel, tell the user and let them decide how to make contact.

## Stop conditions

- A security vulnerability: use the private channel, never the public tracker.
- The reproduction needs private data and cannot be reduced: say so, and ask whether a private channel
  exists rather than pasting the data.
- The project's guide says this class of issue is not accepted, or the question belongs in a support
  forum.
- The issue would duplicate an open thread: add to the thread instead.

## Completion

Return the issue body ready to paste, the searches and evidence used to build it, the reproduction and
the environment, the rule ids of
[contributor](../oss-contribution-workflow/references/contributor.md) that applied, and whether a
security channel applies. Posting the issue needs the user's approval. Tool access and action
permissions come from the host and the user, never from this skill.

## Provenance

Original composition. The newcomer-facing habits of searching first, using the project's template and
agreeing scope before a large pull request are restated from widely used public guides in original
words; the guides are named with links in THIRD-PARTY-NOTICES.md, and no sentence from them is
reproduced.
