# OSSLedger

**Contribute together. See it clearly.**

![OSSLedger poster](docs/assets/poster.png)

OSSLedger is a self-hostable web app for a pod of open-source contributors, and a Standard for
contributing well.

Sign in with GitHub and it reads your public activity: the pull requests that need you, your
stats, and what to pick up next. Join a pod to see each other's work, keep a fair turn on each
repository, review each other's pull requests, and earn credits for work done in other people's
repositories. It runs on Cloudflare's free tier (Workers + D1), and on your own machine with
three commands.

## What is in the box

| | What it is |
|---|---|
| **OSSLedger** (the app) | A Cloudflare Worker serving a static interface and a D1 database: GitHub sync, pull-request triage, pods, metrics, leaderboards, rotation, peer reviews, credits, alerts, and an MCP endpoint for agents. |
| **OSS Contributor Standard** (`contributor-standard/`) | A persona and thirteen skills for a coding agent (MIT). How to pick a task, open a pull request, rework it, and review someone else's. Installed by copying one folder. |

### What you get

| Area | What it does |
|---|---|
| **Overview** | What needs you now, what is waiting on maintainers, and what to pick up next. |
| **Pull requests** | Every open pull request, grouped by whose move it is: Needs you, Waiting on maintainers, In your own repos, Finished, Hidden. Opens a drawer with the timeline, and offers a follow-up draft to copy when a review goes quiet. |
| **Stats** | Merge rate, first-time pass rate, review rounds, median time to merge, languages, twelve weeks of activity. |
| **Find work** | Open unassigned issues from your pod's repositories and repositories you follow, with optional label filters. Claim one for 14 days so nobody duplicates it. |
| **Pods** | A small group with an invite code and opt-in sharing. Tabs: Activity (now, plus a 90-day timeline), Metrics, Leaderboard, Rotation, Reviews, Credits, Members. |
| **Rotation** | The pod's repositories take turns: nightly offers, a "who's next" forecast, 1, 2 or 4-week turns, extensions, skip and not-now, a starvation guard. |
| **Peer reviews** | Ask the pod to review a pull request before it goes upstream; +3 credits for finishing one. |
| **Credits** | Per pod: points for merged work in someone else's repository (a task's price, minus rounds of changes, plus reviews). Statement, week history, audit view. |
| **Leaderboard** | Weekly score for sharing members (+3 merged in someone else's repo, +2 first-time pass, +1 approved lesson), frozen each Sunday; season table. |
| **Alerts** | A review arrived, a check failed, a pull request went stale, a claim is expiring: always in the app, optionally by Discord message. |
| **Lessons** | A private note from your own pull request. Offer it without your name; an approved one joins the Standard. |
| **Agents (MCP)** | 25 tools on `/mcp` so your own agent can read your PRs, alerts, pods, credits and rotation, claim tasks, and handle pod reviews, with a read or read-write token that acts as you. |
| **Pod Discord channel** | One webhook per pod: tonight's rotation offers, review requests, finished reviews, the weekly result. |
| **How it works** | Fifteen topics in plain words, four short guided tours, three themes (Riso, Ember, Tide) in dark and light. |
| **Hermes Desktop plugin** | `desktop/`: a read-only panel showing what needs you, pending alerts, and your pod's leaderboard. |

## How it works

![OSSLedger system map: the browser, your agent and the desktop plugin call one Worker, which is the only writer to the database and the only thing that talks to GitHub and Discord](docs/assets/system-map.png)

The browser, your MCP client and the Hermes Desktop plugin all go through the same Worker API, and
so get the same permissions as you. The Worker is the only writer to the D1 database, and the only
thing that talks to GitHub and Discord.

The full picture, with the data flow, the job schedule and the trust boundaries, is in
[docs/architecture.md](docs/architecture.md).

## Run it locally

Prerequisites: Node 26 or newer, git, and a terminal. No Cloudflare account and no database server
are needed. Python 3.14 is only needed for the full gate.

    git clone https://github.com/ForkinNomadz/ossledger
    cd ossledger
    npm ci

Make the local settings file and generate the key that encrypts stored GitHub tokens:

    cp .dev.vars.example .dev.vars
    node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

Paste the output into `.dev.vars` as `TOKEN_KEY_1=...`. Then create the local database and start
the Worker:

    npx wrangler d1 execute ossledger --local --file schema.sql
    npm run dev

Open http://localhost:8790. `.dev.vars` is gitignored. For real sign-in, create a GitHub OAuth app
(no scopes) and set `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` and `INSTANCE_URL` there; or, to look
around without one, set `DEV_USER_GITHUB_ID` and `DEV_USER_LOGIN`, which only works while
`ENVIRONMENT` is `development` (`npm run dev` sets it).

## Deploy your own

    npx wrangler d1 create ossledger        # put the id in wrangler.toml
    npx wrangler d1 execute ossledger --remote --file schema.sql
    npx wrangler secret put TOKEN_KEY_1     # the same base64 key
    npx wrangler secret put OAUTH_CLIENT_SECRET
    npx wrangler deploy

Set `OAUTH_CLIENT_ID`, `INSTANCE_URL` (your deployed address) and `OWNER_GITHUB_ID` (your GitHub
numeric id) as vars in `wrangler.toml`, and add `https://<your address>/oauth/github/callback` to
the OAuth app. Two cron triggers run: a sync tick every 10 minutes and a nightly run at 02:00 UTC.

## Connect your agent (MCP)

In the app, open **Settings → Access tokens** and create a token (`read` to look, `read-write` to
act). It is shown once. The endpoint is `https://<your address>/mcp`, using Streamable HTTP with
`Authorization: Bearer <token>`.

    # Hermes Agent (config.yaml)
    mcp_servers:
      ossledger:
        url: "https://<your address>/mcp"
        headers:
          Authorization: "Bearer ol_YOUR_TOKEN"

    # Claude Code
    claude mcp add --transport http ossledger https://<your address>/mcp --header "Authorization: Bearer ol_YOUR_TOKEN"

Every tool calls the same handler as the browser and the same scope check, so an agent can never
see or do more than its owner. Every write an agent makes is listed on the token's card in
Settings.

## The OSS Contributor Standard

`contributor-standard/` holds one agent profile, `oss-contributor`: a persona, thirteen skills and
`contributor.md`. Its rule is that the target repository's own CONTRIBUTING.md wins first; the
Standard fills the gaps. Copy the folder into your agent setup to use it; no account or running app
is needed. It is MIT-licensed so the skills can travel on their own.

It is an early draft and not benchmarked: no claim is made about how much it helps.

## Pod Sparks (proposal)

Pod Sparks lets a pod share its members' idle Sparks. Access comes from the work you did for the pod
in the last 30 days, never from spending credits: every member who shares gets a guaranteed share,
Active and Core members get more, and hosts earn credit for verified hours. Prompts go straight from
your machine to the host; OSSLedger only counts.

It has two halves. OSSLedger keeps the rules and the record. The programs that run on members'
machines, a door beside each host's model server and a router beside each member's agent, live in
their own repository, as the owner decided when inference access was first planned: *"small repo
that plugs in"* (11 Dec 2026, D25). The owner chose the design on 16 Dec 2026 and answered the
review's open questions (D28, in [docs/decisions.md](docs/decisions.md)). It stays a proposal until a
cross-review against another agent's findings, then the final version. The full rules are in
[docs/tech-spec.md](docs/tech-spec.md), "Pod Sparks (D28)", the plan in
[docs/build-plan.md](docs/build-plan.md), M9, and the add-on's plan, threat model and the review
response in [docs/pod-sparks/](docs/pod-sparks/).

## Privacy and security

- **Sign-in asks GitHub for no permissions.** Tokens are read-only for public data and cannot write.
- **Public data only.** Private repositories are never read, counted or shown.
- **Your data is yours.** Every route is scoped to its owner by a server-side rule; a pod only sees
  what you choose to share, per pod.
- **Tokens are encrypted at rest** (AES-256-GCM, key in `TOKEN_KEY_*`) and never rendered or logged.
- **One write path to GitHub:** an instance owner can approve a lesson draft, and a separate
  credential on an allow-list opens the pull request. Member tokens never write.
- **Discord is opt-in** and uses webhooks you supply; the URL is stored sealed.
- **Deleting your account** removes your rows, including your tokens and lessons.

Report a vulnerability as described in [SECURITY.md](SECURITY.md).

## Repository layout

    src/                  the Cloudflare Worker: API, sync, metrics, pods, rotation, credits, alerts, MCP
    public/               the interface the Worker serves (pages, themes, styles, client modules)
    contributor-standard/ the OSS Contributor Standard (persona, 13 skills, MIT)
    desktop/              the Hermes Desktop plugin (MIT)
    schema.sql            the D1 schema (39 tables)
    design/               the signed-off interface design reference
    scripts/              the gate, the browser runs and the planted-failure proofs
    tests/                node tests (tests/node) and python tests (tests/python)
    docs/                 architecture, product requirements, technical specification, decisions, build plan
    fixtures/             synthetic GitHub fixtures used by the tests

## Documentation

| Document | What is in it |
|---|---|
| [docs/architecture.md](docs/architecture.md) | System map, data flow, scheduled jobs, data model, trust boundaries |
| [docs/prd.md](docs/prd.md) | Problem, users, requirements, metrics, risks |
| [docs/tech-spec.md](docs/tech-spec.md) | Routes, scope rules, data model, sync budget, metric definitions, tests and gates |
| [docs/decisions.md](docs/decisions.md) | The decision record, D1 onwards |
| [docs/build-plan.md](docs/build-plan.md) | The phases, and what comes next |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to work on this project, test a change and propose it |
| [AGENTS.md](AGENTS.md) | A short note for contributors' coding agents |

## Development

    npm test               # node test runner (real SQL through a D1 shim)
    npm run typecheck      # Worker and interface
    bash scripts/gate.sh   # G1 secret scan, G3 typecheck + tests, G2/G6, staging check

`scripts/gate.sh` is the one check every change passes. Browser runs against a real local Worker
(`node scripts/m2u_e2e.mjs` and others in `scripts/`) and the planted-failure proofs
(`scripts/*_planted_failures.mjs`) are described in [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

- `src/`, `schema.sql`, `public/`, `scripts/` and `design/`: **AGPL-3.0-or-later** (see `LICENSE`).
- `contributor-standard/`: **MIT** (`contributor-standard/LICENSE`).
- `desktop/`: **MIT** (`desktop/LICENSE`).

Third-party work is recorded in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and
`contributor-standard/NOTICE.md`.
