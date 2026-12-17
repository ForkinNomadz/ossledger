# Architecture

OSSLedger is one Cloudflare Worker, one D1 database and one static interface. The Worker is the
only thing that reads or writes the database, and the only thing that talks to GitHub and Discord.
The browser, your own MCP clients and the Hermes Desktop plugin all go through the same Worker API,
so they all get the same permissions as the person they act for.

This page is the tour: the pictures first, then what happens in each flow, then the data and the
limits. The rules each route and each test is held to are in [tech-spec.md](tech-spec.md); the
decisions behind them are in [decisions.md](decisions.md).

## 1. The system at a glance

![OSSLedger system map: the browser, your agent and the desktop plugin call one Worker; the Worker contains the interface, the REST API, the MCP endpoint and two cron jobs; the Worker is the only writer to D1, and talks to GitHub and Discord](assets/system-map.png)

| Piece | What it is |
|---|---|
| **Static interface** | `public/`: the dashboard the Worker serves: pages, themes (Riso, Ember, Tide; dark and light), styles and client modules. No framework, nothing loaded from another origin. |
| **Worker API** | `src/`: 81 routes under `/api/v1/*`. Every route declares its scope, and a server-side rule checks it: your own rows, or a pod's rows when you share with that pod. |
| **MCP endpoint** | `/mcp`: 25 tools for a member's own agent. Every tool calls the same handler as the matching REST route, with the same scope check. |
| **Cron jobs** | A sync tick every 10 minutes and a nightly run at 02:00 UTC. |
| **D1 database** | SQLite: 39 tables (see [the data model](#4-data-model-at-a-glance)). |
| **GitHub** | Public data only: pull requests, reviews, checks, issues. Sign-in uses OAuth with **no scopes**. One approved-lesson write path exists, limited to allow-listed repositories. |
| **Discord** | Optional webhooks: a member's own alerts, and a pod's channel. |
| **Hermes Desktop plugin** | `desktop/`: a read-only panel over three of the same API routes. |

## 2. How data flows

![OSSLedger data flow: GitHub is read by two cron jobs; they read and write the D1 database; every serving surface reads through the API](assets/dataflow.png)

Two scheduled jobs fill the store:

- **Sync tick (every 10 minutes).** One member at a time, the member who has waited longest. It
  discovers new pull requests (and authored issues) through GitHub's search, then reads each one's
  detail: reviews, timeline events, check runs. It resumes from a saved cursor, so a large history
  is imported a piece at a time. It reads at most 10 GitHub calls and makes at most 50 D1 queries
  per run.
- **Nightly run (02:00 UTC).** Claim expiry, stale alerts, rotation lapses and tonight's offers,
  the credit fold, the leaderboard snapshot, and queueing the pod's Discord posts. It stays inside
  50 D1 queries for the whole run.

Everything else is a read (or a small write) through a route: see the flow below.

## 3. What happens when

### Every request

A request is a page load (`GET /` serves the interface), an API call (`/api/v1/...`) or an MCP
call (`POST /mcp`). Whichever it is:

1. It arrives with a credential: a session cookie after GitHub sign-in, or a personal API token
   (`Authorization: Bearer ...`) that was made in Settings.
2. The Worker works out who that is, and what the route's scope allows: the member's own rows, or
   rows of a pod the member is in and shares with.
3. A handler runs the same query for REST and for MCP. It returns JSON.
4. For a write, the handler checks the same scope and (for an API token) that it is `read-write`.

So an agent can never see or do more than its owner, and there is one place where each rule lives.

### Sign in and first import

1. You click **Sign in with GitHub**. The Worker sets a `state` nonce in a cookie and redirects you
   to GitHub, asking for no scopes.
2. GitHub returns you to `/oauth/github/callback`. The Worker checks the state, exchanges the code
   for a token, and refuses any token that comes back with a scope on it.
3. The token is encrypted and stored (AES-256-GCM, key in `TOKEN_KEY_*`). A session row is created
   and you land on the dashboard.
4. Your public pull requests are imported in the background by the sync tick, a chunk at a time,
   for as long as the history takes. The interface shows how far the import has got.
5. Only pull requests the sync has confirmed you authored count towards metrics or scores.

### The ten-minute tick: the sync

- One member: the one whose cursor was saved longest ago and whose token is valid.
- For that member: a GitHub search for their pull requests, then detail calls for each new or
  changed one. A pull request's timeline gives its review rounds, merge, close and reopen events;
  its check runs give its CI state.
- It reads and writes the same tables the dashboard reads: `pull_requests`, `review_rounds`,
  `pr_events`, `issues_authored`, `alerts`, and the per-member sync cursor.
- Alerts are written when a rule matches, with a dedup key so the same event never raises two.
  If the member opted in to Discord, the alert engine also delivers the message and records the
  outcome. It never fails the tick silently.
- It stops cleanly when either budget runs out and the next tick continues from the saved cursor.

### Nightly at 02:00 UTC

In one run, inside 50 D1 queries, including at 20 members across 3 pods:

- **Stale and expiry:** a pull request that has not moved raises a stale alert; a claim with no
  linked pull request after 14 days is released; a claim with a pull request moves to
  `pr_opened`; a merged one completes.
- **Rotation:** turns that lapsed or have gone quiet go back to the queue; then each pod's free
  repositories are offered to the next able member (one turn per free repository, each to a
  different member).
- **Credits:** new merges are folded into `credit_entries`: one entry per merged pull request,
  points from the task's terms minus review rounds, plus completed pod reviews.
- **Leaderboard:** the current ISO week's score is written to `leaderboard_snapshots`; past weeks
  are never rewritten.
- **Pod Discord:** posts are queued (tonight's offers, review requests, finished reviews, the
  weekly result). The ten-minute tick delivers them: 429 waits for `Retry-After`, 5xx retries up to
  five times, 401/404 marks the channel broken and tells the owner.

### Rotation: a turn's life

1. **Offered.** The nightly run (or **Offer now**) offers a free repository to the next member:
   the able member with the fewest turns in the window, tie to whoever waited longest.
2. **Taken, passed or skipped.** *Take* accepts it; *Not now* passes one offer (capped per 28
   days); *Skip* leaves that repository's rotation until you opt back in. A member can also pause
   all offers.
3. **Worked on.** The turn runs for the repository's turn length (1, 2 or 4 weeks, set by its
   owner). The holder can extend by 7 days, at most twice, and only with an open pull request
   linked to the claim. A turn that goes quiet for 14 days is returned to the queue.
4. **Finished.** The turn completes when its linked pull request merges, or when a pod review
   asked through the platform is completed. That is what credits a turn, never a self-report.

**Who's next** runs the same rule forward in time: the next six offers, who gets them and why.

### Peer reviews

- A member asks the pod to review one of their own open pull requests; the request waits 7 days.
- Someone else takes it (the requester cannot) and later marks it done with a line about what
  they said and an optional link. Finishing adds 3 credits and counts as the reviewer's turn for
  that repository.
- A request nobody takes lapses; a taker can let go of it. Nothing is posted to GitHub.

### Credits

- A task's price is 1 to 10 points: set by the repository's owner, or mapped from a label on the
  public issue.
- When the task's pull request merges into a repository the member does not own, the entry is
  `points − review rounds`, floored at 0.
- A completed pod review adds 3 points.
- Work in your own repository, a self-merge, and a near-identical repeat earn nothing, and the
  statement says why. Balances never go below zero and are never spent between members.
- Every entry stores the pull request, the merge commit, the points and the rounds, so the
  statement can show its working. The pod owner can view every entry (`credits?audit=1`); a member
  sees their own entries and the pod's totals.

### Pod Sparks (D28: specified, not built yet)

Members share the pod's idle Sparks, and access comes from recent work, never from spending.

- **Two halves.** OSSLedger holds the rules and the record: standing and tiers, the directory of
  hosts, access tickets, usage counts, bookings, grants and disputes. The add-on, in its own
  repository, runs on members' machines: a **door** beside each host's model server and a **router**
  on each member's machine that their agent talks to.
- **A request.** The router asks OSSLedger for tickets (signed, 15 minutes), picks a live host that
  serves the model, and sends the request straight to that host's door over the pod's private
  network. The door checks the ticket offline and queues fairly by tier. Prompts and answers never
  pass through OSSLedger.
- **Counting.** Both the router and the door report counts every 10 minutes. An hourly run matches
  the two sides, credits verified hosting hours and works out each member's tier once a day.
- **Standing.** The last 30 days of credits after caps: Floor (every sharing member), Active and Core
  by the pod's thresholds. Abliterated models are Core only.

### Alerts and Discord

- A rule match writes an alert row (`alerts`) with a dedup key.
- The member's Alerts page always shows the history: newest first, filter by kind, mark as read.
- If the member opted in (`alert_prefs`), the alert engine POSTs to their Discord webhook (stored
  sealed, the host allow-listed, no redirects followed) and records `sent` or the failure.
- A pod's own channel (`pod_channels`) works the same way but is owned by the pod owner: four
  kinds of post, a test post, and a `broken` state on 401/404.

### Lessons, and the one write to GitHub

1. A member saves a private lesson from one of their own pull requests.
2. Offering it builds a draft with the names, repository and links stripped.
3. The instance owner approves the draft; the approval row is recorded.
4. With a write credential configured, `upstream-writer` is the only code path that ever writes to
   GitHub: it pushes one branch and opens one pull request, only on an allow-listed repository.
   With no credential, the draft is offered for the member to open by hand.
5. Member tokens never write, and no other module makes a GitHub write call.

### Pods and sharing

- A pod (the tables call it `spaces`) has members, an invite code, repositories, and one opt-in
  sharing choice per member.
- **A member who does not share with a pod appears in its member list and nowhere else.** They
  are not named or counted on its activity, metrics, leaderboard, rotation or credits pages.
- The pod owner can rotate the invite code, remove members, add its repositories, set turn
  lengths, and view the credit audit. Sharing is all or nothing per pod; private repositories are
  never included anywhere.

## 4. Data model at a glance

39 tables in `schema.sql`, grouped by what they hold:

| Group | Tables |
|---|---|
| People and access | `users`, `sessions`, `api_tokens`, `tokens`, `member_settings` |
| GitHub data | `repos`, `pull_requests`, `review_rounds`, `pr_events`, `issues_authored`, `followed_repos`, `followed_issues`, `sync_cursors`, `sync_runs` |
| Your own view | `member_pr_state` (snooze / handled), `alerts`, `alert_prefs` |
| Pods and sharing | `spaces`, `space_members`, `sharing_prefs`, `join_attempts`, `space_repos`, `leaderboard_snapshots` |
| Work: claims and issues | `open_issues`, `pod_issue_sync`, `claims`, `claim_terms`, `task_term_changes` |
| Rotation | `rotation_members`, `rotation_turns`, `rotation_turn_extra`, `rotation_skips`, `rotation_repo_settings` |
| Reviews and credits | `pod_review_requests`, `credit_entries` |
| Lessons and the pod channel | `lessons`, `pod_channels`, `pod_channel_posts` |
| Agents | `mcp_calls` (one row per write tool call) |

Every table, column and key is listed under "Data model (D1)" in [tech-spec.md](tech-spec.md).

## 5. Trust boundaries

| Boundary | Enforced by | Tests |
|---|---|---|
| Member A never sees member B's data | A scope rule on every route, checked against the real route table | A1, A4, A13 |
| GitHub tokens and webhook URLs stay confidential | AES-256-GCM at rest; never rendered or logged | A2, A22, A12 |
| Member tokens cannot write to GitHub | No scopes requested; a scoped token is refused at sign-in | A3 |
| GitHub writes only for an approved lesson, only to allow-listed repos | One `upstream-writer` module with an approval record and an allow-list | A7a, A7b, A7c, A8 |
| Discord is opt-in and calls no other host | Opt-in check, webhook host check, no redirects | A6, A12 |
| Pod sharing is opt-in | Sharing preference gates every cross-member read, leaderboards included | A4, A5 |
| Untrusted GitHub text never becomes markup | Output escaping in the interface | A11 |
| Agents are limited to their token's permission | `read` / `read-write` personal tokens, revocable, every write logged | A20 |
| The ledger reflects real authorship | Only sync-confirmed rows count | A18 |
| The public health route leaks nothing | No per-member fields in it | A23 |
| A member can leave completely | Delete-account removes every row | A15 |
| Scheduled work cannot run away | Per-run call and query budgets; the nightly run is tested whole | A16, `tests/node/followup-nightly-budget.test.ts` |
| Pod Sparks: no host can mint credit, and no content reaches OSSLedger | Door and router tokens reach four routes only and write no credit; usage reports accept listed count fields only; hosting needs both sides (D28) | A39, A40, A42 |
| Pod Sparks: access ends when membership does | Short tickets, revocations in every heartbeat answer (D28) | A41, A55 |

## 6. Budgets and limits

- **Sync tick:** at most 10 GitHub calls and 50 D1 queries per run. **Nightly run:** at most 50 D1
  queries for the whole run (it measured 49 at 20 members, 3 pods).
- **Cron triggers:** two of the five the free plan allows today; Pod Sparks (D28) adds an hourly
  third, held to 50 D1 queries for its whole run. Static asset requests are free and never invoke
  the Worker.
- **GitHub search** returns at most 1,000 results per query; a larger account is imported to that
  mark and told so, never silently cut.
- **Interface assets:** 704 KiB total (code, styles, shaders), no single file over 128 KiB; fonts
  have their own 768 KiB budget.
- **Rate limits:** a member's GitHub 401 marks their token invalid and alerts them; a 429 stops the
  chunk and leaves the cursor.

The reasoning behind each number is in [tech-spec.md](tech-spec.md) ("Sync budget", "Metric
definitions") and [decisions.md](decisions.md) (D9).

## 7. Deployment

- **Cloudflare Workers** with static assets (`public/`), **D1** (`ossledger`), **Cron Triggers**.
- Vars: `ENVIRONMENT = "production"`, `OAUTH_CLIENT_ID`, `INSTANCE_URL`, `OWNER_GITHUB_ID`.
- Secrets (set with `wrangler secret put`, never in the repo): `TOKEN_KEY_1` (the encryption key),
  `OAUTH_CLIENT_SECRET`, and optionally `UPSTREAM_WRITE_TOKEN`.
- Schema: `wrangler d1 execute ossledger --remote --file schema.sql`. It only uses `CREATE ... IF
  NOT EXISTS`, so it can be re-applied at every deploy without touching existing rows.
- The committed `wrangler.toml` is production on purpose: `npm run dev` switches development on
  explicitly for local work.

## 8. Where the code lives

| Path | What it holds |
|---|---|
| `src/index.ts` | Worker entry: routes, static assets, the `scheduled` handler |
| `src/routes.ts` | The route table: method, path, scope. The scope test walks it |
| `src/sync.ts`, `src/tick.ts`, `src/nightly.ts` | GitHub sync, the 10-minute tick, the nightly run |
| `src/rotation.ts`, `src/credits.ts`, `src/reviews.ts`, `src/reviews-lifecycle.ts` | Rotation, credit ledger, pod reviews |
| `src/alerts.ts`, `src/pod-channel.ts`, `src/lessons.ts`, `src/upstream.ts` | Alerts, the pod Discord channel, lessons, the single GitHub write path |
| `src/spaces.ts`, `src/tasks.ts`, `src/followed.ts` | Pods, claims, followed repositories |
| `src/metrics.ts`, `src/whose-move.ts`, `src/prlist.ts`, `src/dashboard.ts` | Figures, "whose move", the pull-request list, the overview |
| `src/mcp.ts` | The MCP endpoint and its 25 tools |
| `src/crypto.ts`, `src/auth.ts`, `src/session.ts`, `src/tokens.ts`, `src/oauth.ts` | Encryption, sign-in, sessions, API tokens |
| `public/` | The interface: `app/pages/`, `app.css`, `themes/`, fonts |
| `desktop/` | The Hermes Desktop plugin |
| `contributor-standard/` | The OSS Contributor Standard |
| `schema.sql` | The database |
| `tests/node/`, `tests/python/` | The automated tests |
| `scripts/` | `gate.sh`, the browser runs, the planted-failure proofs |
