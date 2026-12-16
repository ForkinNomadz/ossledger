# Review body

Paste-ready shape for a review. Delete the hint lines. Every block exists because a reviewer who
omits it forces the next reader to guess.

---

**Review of `<short-sha>` against `<base-sha>`** — `<n>` commits, `<n>` files.
Executed: `<the probes or tests that ran, in one line>`. Read only: `<what was read, not run>`.

## Summary

<One short paragraph: what the change does, whether it does it, and what stands between it and a
merge. No verdict adjectives that the findings below do not support.>

## Findings

Each finding: proof level, location at the reviewed sha, what happens, how you reached it, who is
affected, and the smallest fix you can see.

### 1. <short title> · `<executed|read>` · `<severity>`

`path/to/file.ts:123` @ `<short-sha>`

- **What happens:** <the mechanism, in two sentences>
- **Reached from:** `<entry point: route, command, event, job>` → `<the path, briefly>`
- **Before → after:** `<base behaviour>` → `<head behaviour>`, `<the probe and its output, or "read only">`
- **Affected:** <who or what: every user, one tenant, one configuration, a subset>
- **Suggested fix:** <the smallest change that closes it>

### 2. …

## Declared behaviour changes

<What the author says changes on purpose. Confirm each one, do not grade it. If the description
declares nothing and something visible did change, that is a finding above.>

## Checked and found in order

The negative list. It is the coverage evidence and it stops the next reviewer repeating the work.

- Duplicate and overlap search — terms `<terms>` over `<states>`: `<nearest hit or none>`; `<what it meant>`
- Existing reviews — `<n>` read; already reported and still open: `<list>`; already fixed on this head: `<list>`
- CI on this head — `<state, read at HH:MM and HH:MM>`
- `<area checked>` — `<what was checked>` — holds
- `<area checked>` — `<what was checked>` — holds

## Not run / not verified

Honest and specific. Each line names what could not be done and what it would take.

- `<suite or probe>` — not run because `<reason>`; it would tell us `<what>`
- `<hypothesis that did not reach a full path>` — not verified; to settle it, `<the check>`

## What would change the verdict

<The one or two facts that would move this from "changes requested" to "approved", or the opposite.
It gives the author a target instead of a mood.>

---

## Rules that apply to every review

- The revision is in the first line, and every location carries the sha it was read at.
- No finding without a proof level; no hypothesis in the findings block; no severity above its proof.
- Nothing is called clean, verified or closed beyond what was actually executed or read.
- The negative list is not optional: a review with no "checked and holding" section cannot be told
  apart from a shallow one.
- Nothing is posted, and no reporter is answered, until the user approves the text.
