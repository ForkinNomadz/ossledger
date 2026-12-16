-- OSSLedger D1 schema - full data model (M2).
--
-- Source of truth: docs/tech-spec.md, "Data model (D1)". Every key, unique
-- constraint, CHECK and index listed there is carried here; where this file and
-- the tech-spec disagree, the tech-spec wins and this file is a bug.
--
-- Tables for later phases (spaces, claims, lessons, alerts, M4b repo/task tables)
-- are created now on purpose: the schema is reviewed once, while the routes that
-- write to them arrive in later phases.
--
-- Every statement is idempotent (IF NOT EXISTS), so applying this file to a fresh
-- local database and re-applying it to an existing one both succeed.
--
-- Local apply: npx wrangler d1 execute ossledger --local --file schema.sql
--
-- One deliberate addition to the spec's field list is marked below (`review_state`
-- on pr_events), with the reason and the rejected alternative.

-- ---------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  github_id   TEXT NOT NULL UNIQUE,
  login       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash     TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS api_tokens (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  token_hash    TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  permission    TEXT NOT NULL CHECK (permission IN ('read', 'write')),
  created_at    TEXT NOT NULL,
  last_used_at  TEXT,
  revoked_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS tokens (
  user_id           TEXT PRIMARY KEY REFERENCES users(id),
  ciphertext        BLOB NOT NULL,
  iv                BLOB NOT NULL,
  key_id            TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('valid', 'invalid')),
  last_verified_at  TEXT,
  created_at        TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Ledger
-- ---------------------------------------------------------------------------

-- Keyed on GitHub's numeric repo id, not on owner/name, so a rename or a transfer
-- updates one row instead of creating a second repo with a second set of PRs.
CREATE TABLE IF NOT EXISTS repos (
  id                TEXT PRIMARY KEY,
  owner             TEXT NOT NULL,
  name              TEXT NOT NULL,
  primary_language  TEXT,
  updated_at        TEXT,
  -- M4b: a pod may only track public repositories, so the flag has to be stored. Default 0
  -- keeps every existing row (all public by construction) valid.
  is_private        INTEGER NOT NULL DEFAULT 0 CHECK (is_private IN (0, 1))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_repos_full_name ON repos(owner, name);

CREATE TABLE IF NOT EXISTS pull_requests (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id),
  repo_id               TEXT NOT NULL REFERENCES repos(id),
  number                INTEGER NOT NULL,
  title                 TEXT NOT NULL,
  state                 TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
  is_draft              INTEGER NOT NULL DEFAULT 0 CHECK (is_draft IN (0, 1)),
  confirmed             INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),
  self_merged_own_repo  INTEGER NOT NULL DEFAULT 0 CHECK (self_merged_own_repo IN (0, 1)),
  reached_review        INTEGER NOT NULL DEFAULT 0 CHECK (reached_review IN (0, 1)),
  opened_at             TEXT NOT NULL,
  closed_at             TEXT,
  merged_at             TEXT,
  base_branch           TEXT,
  pr_url                TEXT NOT NULL,
  final_synced_at       TEXT,
  -- Whose move it is (owner-approved, final M2 round). Stored rather than derived on
  -- read so a dashboard cannot disagree with itself between two requests, and so the
  -- "since" timestamp survives the sync that recomputes it.
  mergeable_state       TEXT NOT NULL DEFAULT 'unknown' CHECK (mergeable_state IN ('clean', 'dirty', 'unknown')),
  review_decision       TEXT NOT NULL DEFAULT 'none' CHECK (review_decision IN ('approved', 'changes_requested', 'none')),
  -- Populated when check runs are synced (M5); 'unknown' means the reason cannot fire yet.
  ci_state              TEXT NOT NULL DEFAULT 'unknown' CHECK (ci_state IN ('passing', 'failing', 'unknown')),
  -- M5: when the check-runs call was last made for this pull request. The spec allows one
  -- such call per open pull request per day, so the sweep needs to know when the last one
  -- was; without it a nightly run would re-check every open row every night (the free tier's
  -- 10-call budget buys nothing at that rate). The head sha the call is made against is NOT
  -- stored: it is the newest `committed` event's id in pr_events, which the timeline already
  -- keeps, so there is no second copy of the same fact to drift.
  ci_checked_at         TEXT,
  move_state            TEXT CHECK (move_state IN ('your_move', 'their_move', 'own_repo')),
  move_reason           TEXT,
  move_since            TEXT,
  -- M4b: the first line of the pull request's own description, so a claim can be linked to the
  -- issue it names ("closes #12") without a second GitHub call per claim.
  body_excerpt          TEXT,
  -- M8: the commit GitHub merged it as. Recorded on a credit entry when it is known, so a balance
  -- can be checked against GitHub's own record without a second lookup; null when the sync did not
  -- see it.
  merged_commit         TEXT,
  UNIQUE (repo_id, number)
);

CREATE INDEX IF NOT EXISTS idx_pull_requests_user_state ON pull_requests(user_id, state);
-- The metrics window selects PRs by when they FINISHED (merged_at, else closed_at), so
-- the finish time is what needs an index. An expression index keeps the stored row
-- free of a derived column that could drift from the two timestamps it comes from;
-- m2-q2.test.ts asserts EXPLAIN QUERY PLAN uses it rather than scanning.
CREATE INDEX IF NOT EXISTS idx_pull_requests_user_finished
  ON pull_requests(user_id, COALESCE(merged_at, closed_at));
CREATE INDEX IF NOT EXISTS idx_pull_requests_user_repo ON pull_requests(user_id, repo_id);
CREATE INDEX IF NOT EXISTS idx_pull_requests_detail_queue
  ON pull_requests(user_id, final_synced_at, state);
-- GET /prlist's "whose move" view reads open PRs by move state.
CREATE INDEX IF NOT EXISTS idx_pull_requests_user_move
  ON pull_requests(user_id, state, move_state);

CREATE TABLE IF NOT EXISTS review_rounds (
  pr_id         TEXT NOT NULL REFERENCES pull_requests(id),
  round_no      INTEGER NOT NULL,
  requested_at  TEXT NOT NULL,
  PRIMARY KEY (pr_id, round_no)
);

-- Only the fields the metric rules need: no raw payload is stored.
-- `review_state` (approved | changes_requested | commented | dismissed) is the one
-- addition to the spec's field list: a review round is a "changes requested" pass,
-- and after the page that carried the review is gone there is nowhere else to
-- recompute rounds from. The rejected alternative - folding the state into `type` -
-- loses that.
CREATE TABLE IF NOT EXISTS pr_events (
  github_event_id    TEXT PRIMARY KEY,
  pr_id              TEXT NOT NULL REFERENCES pull_requests(id),
  type               TEXT NOT NULL,
  actor_login        TEXT NOT NULL DEFAULT '',
  actor_is_bot       INTEGER NOT NULL DEFAULT 0 CHECK (actor_is_bot IN (0, 1)),
  actor_association  TEXT,
  at                 TEXT NOT NULL,
  review_state       TEXT CHECK (review_state IN ('approved', 'changes_requested', 'commented', 'dismissed'))
);

CREATE INDEX IF NOT EXISTS idx_pr_events_pr ON pr_events(pr_id, at);

-- D22: one member's own view of a pull request - hidden from their lists because they
-- snoozed it, or marked as handled. Deliberately not columns on pull_requests: that
-- table is the shared ledger of what GitHub says, and this is a private per-member
-- choice that another member must never see or change (the scope rule on the three
-- routes that write it).
--
-- `seen_event_at` is the newest pr_events.at at the moment it was hidden. A handled
-- pull request comes back by itself as soon as a newer event exists, so the answer
-- does not depend on a job having run: it is a comparison, not a timer. A snooze ends
-- at `snooze_until`, which is also a comparison. Rows are never deleted by a read.
CREATE TABLE IF NOT EXISTS member_pr_state (
  user_id        TEXT NOT NULL REFERENCES users(id),
  pr_id          TEXT NOT NULL REFERENCES pull_requests(id),
  mode           TEXT NOT NULL CHECK (mode IN ('snoozed', 'handled')),
  hidden_at      TEXT NOT NULL,
  snooze_until   TEXT,
  seen_event_at  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, pr_id),
  CHECK ((mode = 'snoozed') = (snooze_until IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_member_pr_state_user ON member_pr_state(user_id, mode, snooze_until);

-- M3: the member's own settings that are not about a pull request. Theme and mode moved off
-- the device when accounts arrived (D21); the follow-up reminder and the alert opt-in join it
-- in M5. A separate table rather than columns on `users`, because this is a choice about how
-- the product looks, not who someone is.
CREATE TABLE IF NOT EXISTS member_settings (
  user_id     TEXT PRIMARY KEY REFERENCES users(id),
  variant     TEXT NOT NULL CHECK (variant IN ('riso', 'ember', 'tide')),
  mode        TEXT NOT NULL CHECK (mode IN ('dark', 'light')),
  updated_at  TEXT NOT NULL,
  -- M5, D22: how many days a pull request may wait on a maintainer before the drawer offers
  -- a drafted follow-up. 14 is the owner's default; a member may raise or lower it. It lives
  -- here rather than in `alert_prefs` because it is a preference about wording and patience,
  -- not about where an alert is delivered, and because this table's own comment said the
  -- follow-up reminder would join it in M5.
  followup_days INTEGER NOT NULL DEFAULT 14 CHECK (followup_days BETWEEN 1 AND 90)
);

CREATE TABLE IF NOT EXISTS issues_authored (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  repo_id    TEXT NOT NULL REFERENCES repos(id),
  number     INTEGER NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  url        TEXT NOT NULL,
  -- When the member opened the issue, from GitHub's search result. Nullable on purpose: a row
  -- written before the discovery step existed has no date and counts in every window.
  created_at TEXT,
  UNIQUE (repo_id, number)
);

CREATE INDEX IF NOT EXISTS idx_issues_authored_user ON issues_authored(user_id, state);

-- ---------------------------------------------------------------------------
-- Alerts (M5)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS alerts (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id),
  type                  TEXT NOT NULL,
  pr_id                 TEXT REFERENCES pull_requests(id),
  dedup_key             TEXT NOT NULL UNIQUE,
  message               TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  seen_at               TEXT,
  delivery_status       TEXT NOT NULL DEFAULT 'not_requested'
                          CHECK (delivery_status IN ('not_requested', 'sent', 'failed')),
  delivery_error        TEXT,
  delivered_discord_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_alerts_user_seen ON alerts(user_id, seen_at);

CREATE TABLE IF NOT EXISTS alert_prefs (
  user_id             TEXT PRIMARY KEY REFERENCES users(id),
  discord_opt_in      INTEGER NOT NULL DEFAULT 0 CHECK (discord_opt_in IN (0, 1)),
  webhook_ciphertext  BLOB,
  webhook_iv          BLOB,
  key_id              TEXT
);

-- ---------------------------------------------------------------------------
-- Group spaces (M4) and shared tasks (M4b)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS spaces (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  owner_id           TEXT NOT NULL REFERENCES users(id),
  invite_code        TEXT NOT NULL UNIQUE,
  invite_rotated_at  TEXT,
  created_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS space_members (
  space_id   TEXT NOT NULL REFERENCES spaces(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at  TEXT NOT NULL,
  PRIMARY KEY (space_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_space_members_user ON space_members(user_id);

CREATE TABLE IF NOT EXISTS sharing_prefs (
  user_id        TEXT NOT NULL REFERENCES users(id),
  space_id       TEXT NOT NULL REFERENCES spaces(id),
  share_activity INTEGER NOT NULL DEFAULT 0 CHECK (share_activity IN (0, 1)),
  PRIMARY KEY (user_id, space_id)
);

-- M4: invite-code attempts, so a code cannot be guessed by brute force. Five an hour per
-- member (tech-spec "Spaces"); rows older than an hour are pruned on each attempt, and the
-- member's own row goes with their account (A15).
CREATE TABLE IF NOT EXISTS join_attempts (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  attempted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_join_attempts_user ON join_attempts(user_id, attempted_at);

-- M4c (D23): repo rotation. A member opts in per pod, and each pod repo takes turns so no repo
-- is starved and nobody jumps the queue.
--   rotation_members  a member's standing in a pod's rotation: opted in or out, paused, when they
--                     last skipped THIS pod's rotation (a skip is per repo, see rotation_skips),
--                     and their turn count in the current rolling window.
--   rotation_turns    one offered turn: which repo, which member, and the claim it became. A lapsed
--                     turn leaves state 'lapsed' so it is never counted as work, and the repo keeps
--                     its place in the queue. A turn whose claim was merged is 'completed': done,
--                     so it never lapses and both the member and the repo are free again (A3).
--   rotation_skips    who skipped which repo and when, so the repo's owner can be shown a COUNT and
--                     never a name.
CREATE TABLE IF NOT EXISTS rotation_members (
  space_id        TEXT NOT NULL REFERENCES spaces(id),
  user_id         TEXT NOT NULL REFERENCES users(id),
  opted_in        INTEGER NOT NULL DEFAULT 0 CHECK (opted_in IN (0, 1)),
  paused          INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  not_now_count   INTEGER NOT NULL DEFAULT 0,
  window_start    TEXT,
  turns_in_window INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (space_id, user_id)
);

CREATE TABLE IF NOT EXISTS rotation_turns (
  id          TEXT PRIMARY KEY,
  space_id    TEXT NOT NULL REFERENCES spaces(id),
  repo_id     TEXT NOT NULL REFERENCES repos(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  state       TEXT NOT NULL CHECK (state IN ('offered', 'accepted', 'lapsed', 'completed')),
  claim_id    TEXT REFERENCES claims(id),
  offered_at  TEXT NOT NULL,
  deadline_at TEXT NOT NULL
);

-- At most one open turn per repo, and at most one open turn per member: two assignments can
-- never hand the same turn to two people, or give one person two turns at once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_rotation_turn_repo
  ON rotation_turns(space_id, repo_id) WHERE state IN ('offered', 'accepted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_rotation_turn_member
  ON rotation_turns(space_id, user_id) WHERE state IN ('offered', 'accepted');

CREATE TABLE IF NOT EXISTS rotation_skips (
  id        TEXT PRIMARY KEY,
  space_id  TEXT NOT NULL REFERENCES spaces(id),
  repo_id   TEXT NOT NULL REFERENCES repos(id),
  user_id   TEXT NOT NULL REFERENCES users(id),
  at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rotation_skips_repo ON rotation_skips(space_id, repo_id, user_id);

-- M4b: the open-issue refresh records whose GitHub connection was used, so the pod's Repos view
-- can say "refreshed with <login>'s connection" and a member can see their own token being spent.
-- member_id is the member whose token refreshed the pod, not the pod's owner: the two differ when
-- the owner's token is missing or invalid and the longest-standing member's is used instead.
CREATE TABLE IF NOT EXISTS pod_issue_sync (
  space_id    TEXT PRIMARY KEY REFERENCES spaces(id),
  refreshed_at TEXT,
  member_id   TEXT REFERENCES users(id),
  -- 'failed' is a refresh that could not read the open set (AUD-05): it is recorded rather than
  -- reported as 'ok', and the Repos view shows the reason.
  outcome     TEXT NOT NULL DEFAULT 'never' CHECK (outcome IN ('never', 'ok', 'skipped', 'failed')),
  reason      TEXT
);

CREATE TABLE IF NOT EXISTS leaderboard_snapshots (
  space_id     TEXT NOT NULL REFERENCES spaces(id),
  week         TEXT NOT NULL,
  member_id    TEXT NOT NULL REFERENCES users(id),
  score        INTEGER NOT NULL DEFAULT 0,
  computed_at  TEXT NOT NULL,
  frozen       INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
  PRIMARY KEY (space_id, week, member_id)
);

CREATE TABLE IF NOT EXISTS space_repos (
  space_id   TEXT NOT NULL REFERENCES spaces(id),
  repo_id    TEXT NOT NULL REFERENCES repos(id),
  added_by   TEXT NOT NULL REFERENCES users(id),
  added_at   TEXT NOT NULL,
  PRIMARY KEY (space_id, repo_id)
);

CREATE TABLE IF NOT EXISTS open_issues (
  repo_id     TEXT NOT NULL REFERENCES repos(id),
  number      INTEGER NOT NULL,
  title       TEXT NOT NULL,
  labels      TEXT NOT NULL DEFAULT '[]',
  url         TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  -- M8: the points this task is worth (set by the repo owner, 1-10) and the one line that says
  -- what finishes it. A task's points come from here or from a mapped public label; the column is
  -- the owner's override because a maintainer's label is not ours to change.
  points      INTEGER CHECK (points IS NULL OR (points >= 1 AND points <= 10)),
  done_when   TEXT,
  PRIMARY KEY (repo_id, number)
);

-- M8: the credit ledger. One entry per merged pull request, carrying the pull request, the
-- merge commit, the points it earned and the rounds that were subtracted, so any balance can be
-- recomputed from GitHub's public record. `week` is the ISO week the merge landed in, so a balance
-- can be reported per window as well as in total. An entry with `earned = 0` is a decision that was
-- made and shown (own repo, self-merge, a repeat), not a row that quietly did not happen.
CREATE TABLE IF NOT EXISTS credit_entries (
  id            TEXT PRIMARY KEY,
  space_id      TEXT NOT NULL REFERENCES spaces(id),
  user_id       TEXT NOT NULL REFERENCES users(id),
  pr_id         TEXT NOT NULL REFERENCES pull_requests(id),
  merge_commit  TEXT,
  points        INTEGER NOT NULL DEFAULT 0,
  rounds        INTEGER NOT NULL DEFAULT 0,
  earned        INTEGER NOT NULL DEFAULT 0,
  reason        TEXT NOT NULL,
  week          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE (space_id, pr_id)
);

CREATE TABLE IF NOT EXISTS claims (
  id              TEXT PRIMARY KEY,
  space_id        TEXT NOT NULL REFERENCES spaces(id),
  repo_id         TEXT NOT NULL REFERENCES repos(id),
  issue_number    INTEGER NOT NULL,
  user_id         TEXT NOT NULL REFERENCES users(id),
  state           TEXT NOT NULL CHECK (state IN ('claimed', 'pr_opened', 'changes_requested', 'merged', 'dropped')),
  pr_id           TEXT REFERENCES pull_requests(id),
  claimed_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- At most one live claim per space + repo + issue; finished claims stay as history.
CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_live
  ON claims(space_id, repo_id, issue_number)
  WHERE state NOT IN ('merged', 'dropped');

CREATE INDEX IF NOT EXISTS idx_claims_user ON claims(user_id, state);

-- ---------------------------------------------------------------------------
-- Lessons (M6)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS lessons (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id),
  repo_ref_anonymised   TEXT NOT NULL,
  lesson_text           TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  opt_in                INTEGER NOT NULL DEFAULT 0 CHECK (opt_in IN (0, 1)),
  target                TEXT NOT NULL CHECK (target IN ('bundle', 'app')),
  draft_body            TEXT,
  approved_at           TEXT,
  approved_by           TEXT REFERENCES users(id),
  publish_status        TEXT NOT NULL DEFAULT 'none'
                          CHECK (publish_status IN ('none', 'opened', 'manual', 'failed')),
  upstream_pr_url       TEXT
);

CREATE INDEX IF NOT EXISTS idx_lessons_user ON lessons(user_id, created_at);

-- ---------------------------------------------------------------------------
-- Sync state
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sync_cursors (
  user_id     TEXT NOT NULL REFERENCES users(id),
  phase       TEXT NOT NULL CHECK (phase IN ('discover', 'detail', 'issues')),
  cursor      TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, phase)
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id            TEXT PRIMARY KEY,
  user_id       TEXT,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  status        TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed')),
  github_calls  INTEGER NOT NULL DEFAULT 0,
  -- GitHub's own rateLimit.cost for the GraphQL calls this run made, beside the call
  -- count: a GraphQL call is one call, but it also spends points.
  graphql_cost  INTEGER NOT NULL DEFAULT 0,
  error         TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_finished ON sync_runs(status, finished_at);
CREATE INDEX IF NOT EXISTS idx_sync_runs_user ON sync_runs(user_id, started_at);

-- --------------------------------------------------------------------------- --
-- Feature lane 2 (FEAT-2): pod review requests (D22) and editable task terms (D24)
-- --------------------------------------------------------------------------- --
-- A separate block, added by feature lane 2. The rules for these three tables are in
-- docs/tech-spec.md, "Feature lane 2 (FEAT-2)".

-- One request by one member (requester_id) for a pod to review one of their own pull requests.
--   state is one of open | taken | done | withdrawn | lapsed:
--     open       asked, waiting for somebody to take it
--     taken      one member (reviewer_id) holds it
--     done       that member marked it done, with a short outcome and an optional link
--     withdrawn  the requester took it back while it was untaken
--     lapsed     seven days passed (lapse_at) and nobody took it
-- `lapse_at` is fixed when the request is made: requested_at plus seven days. An untaken request
-- past that time is shown as lapsed and refused to a taker everywhere, and its stored state is
-- settled to 'lapsed' the next time anything writes to this pull request's requests in the pod.
-- No scheduled job is involved, so the nightly run and the tick gain no query.
-- A finished request (done, withdrawn, lapsed) stays as history; nothing here is deleted by a read.
CREATE TABLE IF NOT EXISTS pod_review_requests (
  id            TEXT PRIMARY KEY,
  space_id      TEXT NOT NULL REFERENCES spaces(id),
  pr_id         TEXT NOT NULL REFERENCES pull_requests(id),
  requester_id  TEXT NOT NULL REFERENCES users(id),
  -- The requester's optional note, plain text. It is shown to the pod as text and never as markup.
  note          TEXT NOT NULL DEFAULT '',
  state         TEXT NOT NULL CHECK (state IN ('open', 'taken', 'done', 'withdrawn', 'lapsed')),
  -- The member who took it. Null until somebody does, and null again once they let go.
  reviewer_id   TEXT REFERENCES users(id),
  requested_at  TEXT NOT NULL,
  lapse_at      TEXT NOT NULL,
  taken_at      TEXT,
  done_at       TEXT,
  -- The reviewer's short outcome and an optional link to where the review was written.
  outcome       TEXT,
  review_url    TEXT,
  closed_at     TEXT
);

-- At most one live request per pull request per pod: two asks for the same pull request in the
-- same pod can never both be waiting, and a request that has lapsed or was withdrawn does not
-- block a new one.
CREATE UNIQUE INDEX IF NOT EXISTS idx_pod_review_requests_live
  ON pod_review_requests(space_id, pr_id) WHERE state IN ('open', 'taken');

CREATE INDEX IF NOT EXISTS idx_pod_review_requests_reviewer ON pod_review_requests(space_id, reviewer_id, state);
CREATE INDEX IF NOT EXISTS idx_pod_review_requests_requester ON pod_review_requests(space_id, requester_id, state);

-- The terms in force when a claim was made (D24): the task's effective points at that moment (0
-- when it had none) and its "done when" line. Written in the same batch as the claim, so a change
-- to the task afterwards cannot reach the claim: the credits recompute reads this row before the
-- task's stored terms. A claim made before this table existed has no row and falls back to the
-- stored terms.
CREATE TABLE IF NOT EXISTS claim_terms (
  claim_id    TEXT PRIMARY KEY REFERENCES claims(id),
  points      INTEGER NOT NULL CHECK (points BETWEEN 0 AND 10),
  done_when   TEXT,
  taken_at    TEXT NOT NULL
);

-- Every change to a task's terms, with who made it, when, and what each value was before and
-- after. It belongs to the repository's task, not to one pod: the same issue in two pods has one
-- set of terms. A change that sets the same values again writes no row.
CREATE TABLE IF NOT EXISTS task_term_changes (
  id                TEXT PRIMARY KEY,
  repo_id           TEXT NOT NULL REFERENCES repos(id),
  issue_number      INTEGER NOT NULL,
  user_id           TEXT NOT NULL REFERENCES users(id),
  points_before     INTEGER,
  points_after      INTEGER,
  done_when_before  TEXT,
  done_when_after   TEXT,
  changed_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_term_changes_task ON task_term_changes(repo_id, issue_number, changed_at);

-- ---------------------------------------------------------------------------
-- Followed repos with label filters (FEAT-1, D22)
-- ---------------------------------------------------------------------------

-- A member follows public repositories of their own choosing, separate from any pod's repo
-- list. This row is the member's own: every route that reads or writes it is scoped to the
-- caller, and no pod surface reads it, so a followed repo is private to whoever followed it.
--
--   labels        the member's own label filter as a JSON array; '[]' means off (the default)
--   status        'active', or 'dropped' when GitHub stopped answering for the repository
--                 (404/403) - the reason and the time are kept so the page can say why, which
--                 is the pod rule of A12 applied to a member's own list
--   refresh_*     resumable paging: one refresh may need more GitHub calls than a tick has, so
--                 it continues from refresh_page on the next tick rather than being thrown away
--   complete_marker  the marker of the last COMPLETE refresh. Every issue row carries the marker
--                 of the refresh that wrote it and the list reads this one, so a half-read
--                 repository keeps showing its previous answer instead of half of a new one
--   outcome       'never' | 'ok' | 'failed'. 'failed' keeps `reason` and is never shown as an
--                 empty issue list (A36); `refreshed_at` is when the last complete one finished
--   open_total    unassigned open issues the last complete refresh saw
--   labels_seen   the labels carried by the repository's open issues at that refresh, which is
--                 what decides whether a chosen label still exists or has been renamed (A34)
CREATE TABLE IF NOT EXISTS followed_repos (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id),
  repo_id        TEXT NOT NULL REFERENCES repos(id),
  labels         TEXT NOT NULL DEFAULT '[]',
  added_at       TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'dropped')),
  drop_reason    TEXT,
  dropped_at     TEXT,
  refresh_marker TEXT,
  refresh_generation INTEGER NOT NULL DEFAULT 0,
  complete_marker TEXT,
  refresh_page   INTEGER NOT NULL DEFAULT 1,
  refreshing     INTEGER NOT NULL DEFAULT 0 CHECK (refreshing IN (0, 1)),
  refreshed_at   TEXT,
  outcome        TEXT NOT NULL DEFAULT 'never' CHECK (outcome IN ('never', 'ok', 'failed')),
  reason         TEXT,
  open_total     INTEGER NOT NULL DEFAULT 0,
  labels_seen    TEXT NOT NULL DEFAULT '[]',
  pending_labels TEXT NOT NULL DEFAULT '[]',
  UNIQUE (user_id, repo_id)
);

CREATE INDEX IF NOT EXISTS idx_followed_repos_user ON followed_repos(user_id, status);
-- The tick's queue: the followed repo that has waited longest (or never been read) goes first.
CREATE INDEX IF NOT EXISTS idx_followed_repos_due ON followed_repos(status, refreshed_at);

-- The open issues nobody is assigned to, as ONE MEMBER'S OWN refresh saw them. Keyed to the
-- follow and not to the repository on purpose: the fetch is the member's own token and their own
-- choice of repo, one member's failed refresh must never read as another member's empty list, and
-- unfollowing takes its rows with it (A37).
--
--   updated_at   the issue's own last activity, from GitHub
--   seen_at      when this instance last read it
--   seen_marker  the refresh that wrote this row, so a complete refresh keeps what it saw and
--                deletes what it did not (a partial refresh deletes nothing)
CREATE TABLE IF NOT EXISTS followed_issues (
  follow_id   TEXT NOT NULL REFERENCES followed_repos(id),
  number      INTEGER NOT NULL,
  title       TEXT NOT NULL,
  labels      TEXT NOT NULL DEFAULT '[]',
  url         TEXT NOT NULL,
  updated_at  TEXT,
  seen_at     TEXT NOT NULL,
  seen_marker TEXT NOT NULL,
  PRIMARY KEY (follow_id, seen_marker, number)
);

-- ---------------------------------------------------------------------------
-- FEAT-CR: long work in the rotation (D23a)
-- ---------------------------------------------------------------------------
-- The deploy re-runs this file against the live D1 every time and it only uses
-- CREATE ... IF NOT EXISTS, so nothing here may be an ALTER or a change to a table that already
-- exists. Both tables below are new and keyed to rows that already exist.

-- A repository's turn length, set by its owner (C4): 1, 2 or 4 weeks. No row means the default of
-- one week, so every repository that already takes turns keeps behaving exactly as it did, and a
-- turn already running reads its own length from `rotation_turns` rather than from this row.
CREATE TABLE IF NOT EXISTS rotation_repo_settings (
  space_id   TEXT NOT NULL REFERENCES spaces(id),
  repo_id    TEXT NOT NULL REFERENCES repos(id),
  turn_days  INTEGER NOT NULL DEFAULT 7 CHECK (turn_days IN (7, 14, 28)),
  set_by     TEXT REFERENCES users(id),
  set_at     TEXT NOT NULL,
  PRIMARY KEY (space_id, repo_id)
);

-- What a turn carries beyond the row in `rotation_turns`: when it was accepted (the first activity
-- there can be), how many extensions it has used and for how long, and whether the pod has already
-- been shown that it has gone quiet, so the flag is written once rather than every night.
--
-- A separate table rather than new columns because `rotation_turns` already holds live rows and the
-- deploy only creates tables; a turn with no row here is one nobody has accepted yet.
CREATE TABLE IF NOT EXISTS rotation_turn_extra (
  turn_id         TEXT PRIMARY KEY REFERENCES rotation_turns(id),
  space_id        TEXT NOT NULL REFERENCES spaces(id),
  accepted_at     TEXT,
  extensions_used INTEGER NOT NULL DEFAULT 0,
  extension_days  INTEGER NOT NULL DEFAULT 0,
  quiet_noticed_at TEXT
);

-- ---------------------------------------------------------------------------
-- FEAT-AML: the Activity, Metrics and Leaderboard tabs
-- ---------------------------------------------------------------------------
-- Indexes only. The deploy re-runs this file against the live D1 with CREATE ... IF NOT EXISTS
-- only, so this lane adds no table and changes none: these are the three indexes the pod
-- timeline's cursor read needs (claims, rotation turns and pod reviews, each ranged by its
-- space and its time). The pull_requests and pr_events halves of the same union already use
-- their own indexes (the member's pull requests by user, pr_events by pull request and time),
-- so no index is added there; EXPLAIN QUERY PLAN in tests/node/feataml-activity.test.ts proves
-- neither table is full-scanned.

CREATE INDEX IF NOT EXISTS idx_claims_space_claimed ON claims(space_id, claimed_at);
CREATE INDEX IF NOT EXISTS idx_rotation_turns_space_offered ON rotation_turns(space_id, offered_at);
CREATE INDEX IF NOT EXISTS idx_pod_review_requests_space_done ON pod_review_requests(space_id, done_at);

-- ---------------------------------------------------------------------------
-- FEAT-PDC: the pod's Discord channel (D26)
-- ---------------------------------------------------------------------------
-- New tables only, keyed to `spaces(id)` so the schema-read deletion plan removes them with the
-- pod. The deploy re-runs this file on every deploy, so nothing here may be an ALTER.

-- One Discord channel per pod: the webhook sealed with TOKEN_KEY and the pod id as additional
-- data, the four switches (all on by default), and whether Discord has said the webhook is gone
-- (`broken`, set on a 401/404; no further posts until the owner sets it up again).
CREATE TABLE IF NOT EXISTS pod_channels (
  space_id            TEXT PRIMARY KEY REFERENCES spaces(id),
  webhook_ciphertext  BLOB NOT NULL,
  webhook_iv          BLOB NOT NULL,
  key_id              TEXT NOT NULL,
  post_rotation       INTEGER NOT NULL DEFAULT 1 CHECK (post_rotation IN (0, 1)),
  post_review_asked   INTEGER NOT NULL DEFAULT 1 CHECK (post_review_asked IN (0, 1)),
  post_review_done    INTEGER NOT NULL DEFAULT 1 CHECK (post_review_done IN (0, 1)),
  post_weekly         INTEGER NOT NULL DEFAULT 1 CHECK (post_weekly IN (0, 1)),
  broken              INTEGER NOT NULL DEFAULT 0 CHECK (broken IN (0, 1)),
  broken_at           TEXT,
  updated_at          TEXT NOT NULL
);

-- One queued (or delivered, failed or stale) post. The event writes the row with
-- INSERT OR IGNORE against its UNIQUE dedup_key; the ten-minute tick delivers it. `not_before`
-- holds a 429's Retry-After. `delivery_error` is a fixed code, never the webhook.
CREATE TABLE IF NOT EXISTS pod_channel_posts (
  id               TEXT PRIMARY KEY,
  space_id         TEXT NOT NULL REFERENCES spaces(id),
  kind             TEXT NOT NULL CHECK (kind IN ('rotation', 'review_asked', 'review_done', 'weekly')),
  dedup_key        TEXT NOT NULL UNIQUE,
  body             TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  delivery_status  TEXT NOT NULL DEFAULT 'queued' CHECK (delivery_status IN ('queued', 'sent', 'failed', 'stale')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  delivered_at     TEXT,
  delivery_error   TEXT,
  not_before       TEXT
);

CREATE INDEX IF NOT EXISTS idx_pod_channel_posts_queue ON pod_channel_posts(delivery_status, created_at);

-- ---------------------------------------------------------------------------
-- FEAT-MCP2: the agent endpoint, extended (D18a)
-- ---------------------------------------------------------------------------
-- The transparency log for "the member answers for the result" (D23): one row per write tool
-- call made through /mcp. Read calls are not logged (they would double the log for no answer
-- the member did not already see). The token and the member are foreign keys, so deleting the
-- account removes its calls with the rest of its rows; revoking a token keeps its log for 30
-- days and the nightly drops it then. space_id is kept as plain text (it is null when the call
-- never reached a pod, and a deleted pod should not erase the record of what was done).

-- A token's call log. It belongs to the token and the member: both foreign keys, so the
-- account deletion plan removes these rows before the token and user rows they point at.
CREATE TABLE IF NOT EXISTS mcp_calls (
  id        TEXT PRIMARY KEY,
  token_id  TEXT NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool      TEXT NOT NULL,
  space_id  TEXT,
  outcome   TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'error')),
  at        TEXT NOT NULL
);

-- The token card reads a member's newest calls per token, and the nightly's 30-day drop reads
-- a token's calls when it is revoked.
CREATE INDEX IF NOT EXISTS idx_mcp_calls_token_at ON mcp_calls(token_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_calls_user_at ON mcp_calls(user_id, at DESC);
