# Pull request body

Fill this in before you open the pull request. A reviewer should be able to decide whether to read
the diff from this body alone. Delete the hint lines.

## What this changes

<one sentence. If it needs "and", the pull request is two pull requests.>

## Why

<the problem, with a link: the issue, the failing case, the documentation that promises the other
behaviour. "Because it seemed cleaner" is not a why.>

Closes #<issue>

## Evidence: fails before, passes after

The reviewer should not have to take this on trust. For a behavioural fix, paste both halves of the
same test run.

```text
# before the fix - the new test, failing
$ <exact command, at the version CI pins>
<the failing assertion, verbatim>

# after the fix - the same command
$ <exact command, at the version CI pins>
<the passing result>
```

For a documentation or formatting change, say so instead: `<no behavioural change; no test applies>`
and paste the check that does apply (link check, formatter, linter).

## Checks run

| Check | Command | Result |
|---|---|---|
| tests | `<command>` | <pass / fail / not run and why> |
| lint | `<command>` | |
| types | `<command>` | |
| other CI jobs touched | `<command>` | |

Anything that could not be run locally is named here, with the reason. Do not imply a check passed.

## Out of scope

- <what this pull request deliberately does not do, so the review does not grow>
- <the follow-up you intend to open separately>

## Notes for the reviewer

- <where to start reading, if the diff is not obvious>
- <the trade-off you rejected, and why - so it is not rediscovered in review>
- <anything you are unsure about; a question in the body is cheaper than a round of review>

## Sanitised

- [ ] no credentials, tokens or `.env` values in the diff (S1)
- [ ] no private paths, hostnames, ticket ids, customer data or transcripts (S2)
- [ ] fixtures use invented values, not scrubbed real ones
