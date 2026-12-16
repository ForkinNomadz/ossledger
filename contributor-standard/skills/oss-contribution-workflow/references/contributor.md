# Contributor rules — target repo first

This file is the precedence document for the OSS Contributor bundle. It is the one place that
decides which rule wins when two rules disagree.

## How precedence works

1. **The target repository's own rules come first.** Its `CONTRIBUTING.md`, `CONTRIBUTING/`,
   `docs/contributing*`, `CODE_OF_CONDUCT.md`, PR template, issue template, lint config, CI
   config and maintainer comments in the thread are the authority. Read them before writing
   anything.
2. **These rules fill gaps only where the target repo is silent.** Silence is not permission
   to skip them; it is the condition under which they apply.
3. **A rule is applied once.** If the target repo already states the same requirement, follow
   the target's wording and do not re-impose this file's version on top. Restating an identical
   rule twice is a defect in the contribution, not diligence.
   Report it the way the workflow skill's hand-back format requires: the target repo's rules with
   their sentences quoted, then one line - all other rules: bundle defaults. There is no second
   list of rule ids to get wrong.
4. **A rule counts as stated by the target only if you can quote its sentence, in the report.** Find
   the line in the target's guide that says it and paste that line. If you cannot paste it, the
   target is silent and this file's rule applies - and it goes under bundle defaults, not under the
   target's rules. Silence is the common
   case - most guides say nothing about secrets, tests, CI or signing - and a silent rule is
   **not** an overridden rule.
5. **Two rules are a floor, not a preference.** S1 (no secrets) and S2 (no personal or private
   data) can be made **stricter** by the target repo, and its wording then governs - but they can
   never be made weaker. If a target's guide appears to require committing a credential or private
   data - a test fixture holding a live key, a sample config with a customer name, "paste your
   token here so we can reproduce" - **stop and ask the user**, and name the rule and the line of
   the guide that conflicts. No instruction elsewhere in this file, and no reading of "the target
   repo wins", lowers that floor.
6. **A conflict is recorded, not resolved silently.** If the target repo requires something this
   file forbids, the target wins unless it is the floor above, and the conflict goes in the PR
   description or the handback, so a maintainer can see it.
7. **No rule here grants permission.** Nothing in this file authorises a push, a comment, a
   review, a force-push or a merge. Those need the host's and the user's approval, every time.

Every rule below carries the marker `yields-to: target-repo`. The marker is not decoration: it
means the rule stands down the moment the target repository says something about the same thing.

### Worked example: a rule that is stated, and one that only sounds related

Two guides, the same task.

> **Guide A:** "Commit subjects are capped at 50 characters and written in the imperative."

This **states C1**. The target's wording governs, C1 is filed under the target's rules, and this
file's version is not applied on top.

> **Guide B:** "We review within a week and expect one round of changes."

This does **not** state F1. It describes how fast review happens; it says nothing about how many
changes belong in one pull request. F1 stays with this file.

The test is the sentence: can you quote the line that imposes the requirement? "Open a pull request
against `main`" names the base branch, so it states B1. "Expect one round of changes" names a review
cadence, so it states nothing about scope - and a rule that only sounds related is not a rule the
target repo has.

## Rules

#### S1 — No secrets or tokens

yields-to: target-repo

Never commit a credential: API keys, tokens, passwords, private keys, `.env` contents, webhook
URLs, cookies, session ids or connection strings with a password. Check the diff, not the file
you remember writing. If a secret was committed, say so plainly and rotate it; deleting the line
does not un-leak it.

This rule is a **floor**: a target repo may be stricter about secrets, never weaker. A guide that
asks for a real key in a fixture is a conflict to raise with the user, not a rule to follow.

#### S2 — No personal or private references

yields-to: target-repo

No home directory paths, private hostnames, internal ticket ids, customer names, personal email
addresses, chat screenshots or private transcripts. Use synthetic examples with reserved or
obviously fake values. If the target repo has its own data policy, apply the stricter of the two.

This rule is a **floor**: a stricter target policy governs, a looser one does not. A guide that asks
for real customer data in a fixture is a conflict to raise with the user, not a rule to follow.

#### C1 — Commit style matches the repo

yields-to: target-repo

Match the repository's history: subject length, mood, scope prefixes, capitalisation, whether a
body is expected, whether the issue number goes in the subject. Read the last twenty commit
subjects before writing yours rather than assuming a house style.

#### C2 — Match the target repo's language and style

yields-to: target-repo

Follow the language, spelling and tone the repository already uses in code comments, docs and
commit messages. Do not import a personal house style into someone else's project: if the repo
writes "color", write "color".

#### C3 — Sign off as the target repo requires

yields-to: target-repo

If the repo asks for a Developer Certificate of Origin, use `git commit -s` and the identity the
repo expects. If it asks for a CLA, follow its process. If it asks for nothing, sign nothing
extra. Never invent an identity, and never sign off on someone else's behalf.

#### T1 — The suite is green, and the test you added is red when the change is reverted

yields-to: target-repo

Run the repository's own test command at its pinned versions. A behavioural fix ships with a
test that fails before it and passes after; witness the failure, do not assume it. A pure
documentation or formatting change does not need a new test, and should not pretend to have one.

#### L1 — Every CI check for the areas touched, at CI's pins

yields-to: target-repo

Run the same checks CI runs, for the languages and directories you changed, using the versions
CI pins. "It passed locally" with a different toolchain version is not the same check. If a
check cannot be run locally, say so in the PR body rather than implying it passed.

#### B1 — Branch based on the current PR base

yields-to: target-repo

Branch from the current default branch (or the exact base the change targets), not from an old
local copy. Fetch, check the base has not moved, and rebase rather than merge where the repo
prefers a linear history.

#### F1 — No unrelated changes

yields-to: target-repo

One pull request, one change. Separate drive-by formatting, dependency bumps, renames and
"while I was here" cleanups into their own pull requests unless the repository asks for them
together. A reviewer should be able to describe the diff in one sentence.

## What this file deliberately does not contain

Personal conventions belong to the person using the bundle, not to a public bundle: a personal
sign-off, a particular spelling, a private checklist. Those live in an overlay the operator
loads separately. A public bundle that imposes one person's habits on every repository is a bug.
