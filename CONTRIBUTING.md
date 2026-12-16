# Contributing to OSSLedger

How to run the project, test a change and propose it. This file is for people working on
OSSLedger itself. If you want to use the bundled skills to contribute to another open-source
project, read `contributor-standard/README.md` instead.

## What is in the repository

| Path | What it is |
|---|---|
| `src/`, `schema.sql` | the Cloudflare Worker and its database schema |
| `public/` | the interface the Worker serves |
| `desktop/` | the desktop plugin, built by `scripts/build_plugin.mjs` |
| `contributor-standard/` | the OSS Contributor Standard: a persona and thirteen skills, MIT-licensed |
| `scripts/` | the gates, the browser runs and the planted-failure proofs |
| `tests/` | the node tests (`tests/node/`) and the python tests (`tests/python/`) |
| `docs/` | architecture, product requirements, the technical specification, decisions and the build plan |

## Before you change anything

- `docs/decisions.md` is binding. A change that contradicts a decision is not a cleanup; it
  needs the decision changed first, by the owner.
- `docs/tech-spec.md` holds the rules each route and each test is held to, including the list of
  routes with their scope.

## Running it locally

You need Node 26 or newer. To run the full gate, install Python 3.14 as well. Local development
needs no Cloudflare account and no database server.

    npm ci
    cp .dev.vars.example .dev.vars

Put a fresh encryption key in `.dev.vars` as `TOKEN_KEY_1` (the command to generate one is in
`README.md`, under "Run it locally"), then create the local database and start the Worker:

    npx wrangler d1 execute ossledger --local --file schema.sql
    npm run dev

The Worker answers on `http://127.0.0.1:8790` (the port is set in `wrangler.toml`). Without an OAuth app in `.dev.vars` the sign-in
page explains what is missing.

## Testing a change

One command runs every check the repository treats as a gate:

    bash scripts/gate.sh

It prints a verdict per gate and exits non-zero if any failed: the secret scan, the two
typechecks (Worker and interface), the node and python tests, a check that no test was skipped
without a listed reason, the Standard's own scans, and the cross-reference check between the
documents and the code. Run it before you propose a change and paste its summary into your
proposal.

Browser runs open a real browser against a real local Worker. They are slower and not part of
the gate; run the one that covers the area you changed. Every `scripts/*_e2e.mjs` is one, for
example:

    node scripts/m2u_e2e.mjs      # the dashboard, the account, pods, find work
    node scripts/laneb_e2e.mjs    # alerts and their settings
    node scripts/feathow_e2e.mjs  # the tours, the sidebar and How it works

Each needs Chrome and ends with `All browser checks passed`, or lists what failed. The screenshots
and transcripts they write go to `docs/evidence/`, which is gitignored.

## Rules a change is held to

- **A failing test first.** For a fix, add or change a test that fails before the fix and passes
  after. A fix without one is not accepted.
- **A rule gets a planted failure.** Each rule in `docs/tech-spec.md` has a proof that a test
  catches a deliberate defect. If you add a rule, add a plant to the planted-failure script that
  covers its area (`scripts/*_planted_failures.mjs`) and check it is caught.
- **Never weaken a test to make it pass.** If a test is wrong, say why in its own commit.
- **Nothing secret, nothing personal.** No token, key, account name or personal path in code,
  documents or evidence. The gate scans for them. Project-specific terms to check for can be
  listed, one per line, in `scripts/private-terms.txt` (gitignored) or in `OSSLEDGER_PRIVATE_TERMS`.
- **One behaviour per commit.** The commit message says what changed and why.

## Proposing a change

1. Fork the repository and make a branch for one change.
2. Make the change with its tests, and run the gate.
3. If the change alters behaviour that the specification describes, update `docs/tech-spec.md`
   in the same change. If it alters a decision, open an issue first instead.
4. Open a pull request that says: what the change does, the gate summary, and anything you could
   not test and why.

An issue is welcome before a large change, so the approach can be agreed while it is still cheap
to change.

## Reporting a security problem

Do not open a public issue with the detail of a security problem. See [SECURITY.md](SECURITY.md)
for how to report it privately.

## Licence

Contributions are under the repository's licences: AGPL-3.0-or-later for the platform, MIT for
`contributor-standard/` and for `desktop/`. By proposing a change you agree your contribution is
offered under those terms.
