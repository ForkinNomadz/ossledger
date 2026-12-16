# Metrics fixture - the hand-computed values and the working

`fixtures/metrics-fixture.ts` contains one PR per row of the worked-examples table in
`docs/tech-spec.md` ("Metric definitions"), plus the closed -> reopened -> merged case.
The test in `tests/node/m2-metrics.test.ts` imports the fixture through the sync
engine and compares the engine's output with `EXPECTED` in the same file.

This file is the working behind `EXPECTED`, written by hand before the engine was run
against it.

## The rules being applied

- **Window** selects PRs by when they **finished**: `merged_at`, else `closed_at`. A PR
  still open has not finished and is in no window.
- **contribution_count** is the exception: it counts PRs by `opened_at`.
- The **open / closed / merged split** is not windowed at all.
- **Finished** = merged or closed. **Reached review** = a review by someone who is not
  the author and not a bot, or a merge by someone else. **First-time pass** = finished,
  reached review, merged, zero review rounds. **Rate** = first-time passes / finished
  PRs that reached review x 100.

## The PRs

| # | repo | opened | finished | state | reached review | rounds | first-time |
|---|---|---|---|---|---|---|---|
| p1 | acme/rocket#1 | 12-01 | 12-01 19:00 (10 h) | merged | yes (maintainer review) | 0 | yes |
| p2 | acme/rocket#2 | 11-25 | 11-25 20:00 (20 h) | merged | yes | 1 (two CRs, one push) | no |
| p3 | acme/rocket#3 | 11-20 | 11-21 06:00 (30 h) | merged | yes | 2 (CR, push, CR, push) | no |
| p4 | fixture-dev/own-project#1 | 12-05 | 12-05 05:00 (5 h) | merged | no (self-merge) | 0 | no |
| p5 | acme/docs#1 | 09-01 | 09-02 00:00 | closed | yes (reviewed, then closed) | 0 | no (not merged) |
| p6 | acme/rocket#4 | 11-28 | 11-29 16:00 (40 h) | merged | yes (merged by another) | 0 | yes |
| p7 | acme/docs#2 | 11-01 | - | open | - | 0 | - |
| p8 | acme/rocket#5 | 12-02 | 12-04 02:00 (50 h) | merged | yes | 1 (CR, push, approved) | no |

Merge durations in hours: p1 10, p2 20, p3 30, p4 5, p6 40, p8 50.

## Totals, window = all

- contribution_count: **8** (every fixture PR was opened).
- split: open **1** (p7), closed **1** (p5), merged **6** (p1, p2, p3, p4, p6, p8).
- finished: **7** (the six merges plus p5).
- finished that reached review: p1, p2, p3, p5, p6, p8 = **6** - the denominator.
- first-time passes: p1, p6 = **2** -> rate 2 / 6 x 100 = **33.33**.
- review rounds: 0+1+2+0+0+0+0+1 = **4**.
- median time to merge over the six merges: 5, 10, 20, 30, 40, 50 -> (20 + 30) / 2 = **25 h**.

## By repo (window = all)

**acme/rocket** - p1, p2, p3, p6, p8: contribution_count 5, split 0/0/5, finished 5,
reached 5, first-time 2, rate **40**, rounds **4**, merges 10/20/30/40/50 -> median **30**.

**acme/docs** - p5, p7: contribution_count 2, split 1/1/0, finished 1, reached 1,
first-time 0, rate **0**, rounds 0, no merge -> median **null**.

**fixture-dev/own-project** - p4: contribution_count 1, split 0/0/1, finished 1,
reached 0 -> rate **null** (a rate over no reviewed PRs is undefined, not zero),
rounds 0, median **5**.

## By language (window = all)

The repo's GitHub `language` decides the bucket.

- **Rust** (rocket + own-project): contribution_count 6, split 0/0/6, finished 6,
  reached 5, first-time 2, rate **40**, rounds 4, merges 10/20/30/5/40/50 -> median **25**.
- **Markdown** (docs): contribution_count 2, split 1/1/0, finished 1, reached 1,
  first-time 0, rate **0**, rounds 0, median **null**.

## Windows

`NOW` = 2026-12-11T00:00:00Z. A 30-day window cuts at 2026-11-11; a 90-day window at
2026-09-12.

- **30d** - finished inside the window: p1 (12-01), p2 (11-25), p3 (11-21), p4 (12-05),
  p6 (11-29), p8 (12-04) = 6. Opened inside the window: the same six = 6. p5 finished
  09-02 and p7 never finished, so neither is in the rate. The split is not windowed:
  open 1, closed 1, merged 6.
  -> contribution_count 6, finished 6, reached 5, first-time 2, rate **40**, median
  **25**, rounds **4**.
- **90d** - finished inside the window: the same six (p5 finished 09-02, before the
  09-12 cut). Opened inside the window: those six **plus p7** (11-01) = 7.
  -> contribution_count 7, finished 6, reached 5, first-time 2, rate **40**, median
  **25**, rounds **4**.
- **all** -> the totals above.

The 30d and 90d totals now differ only in `contribution_count`. That is the point of
the change: the 90-day window includes an older contribution that has not finished, and
the rate is unaffected because the rate is about what finished. Under the old
opened_at window the two figures moved together, which is what the owner's decision 3e
corrected.

## Why p8 is in the fixture

`closed -> reopened -> merged` (A17). It contributes one row, one round and one merge
(50 h) to every total above; if the reopen created a second row the counts would be
9 contributions and the median would shift, so the totals catch that defect as well as
the dedicated A17 test does.
