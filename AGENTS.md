# Notes for coding agents

A short orientation for any coding agent working in this repository. The rules that bind people
bind agents too.

- **Read first:** [CONTRIBUTING.md](CONTRIBUTING.md), then `docs/decisions.md` (binding decisions)
  and `docs/tech-spec.md` (the rules each route and test is held to).
- **Run the gate before you say you are done:** `bash scripts/gate.sh`. It must exit 0 with no
  unexplained skips. `npm test` and `npm run typecheck` are the fast inner loop.
- **Change behaviour only with a test.** The repo's habit is to add the failing test first, prove
  it fails without the fix, then fix it. Every acceptance row in `docs/tech-spec.md` names the test
  that holds it.
- **Secrets never go in the tree.** `.dev.vars` is local only; `TOKEN_KEY_*`, `OAUTH_CLIENT_SECRET`
  and `UPSTREAM_WRITE_TOKEN` are Workers secrets. `scripts/gate.sh` scans for secrets.
- **Scope rules are server-side and must stay so.** Every route declares its scope; a route that
  returns another member's data fails the scope test.
- **Sign-in asks GitHub for no scopes.** Never add a scope, and never store a token that has one.
- **The interface loads nothing from another origin**, and all user-supplied text is escaped.
- **Pods and sharing are opt-in.** A member who has not opted into sharing with a pod appears in
  that pod's member list and nowhere else.
- **The interface asset budget** (`scripts/asset_budget.mjs`) is 704 KiB. Do not raise it without
  the maintainer's agreement.
- **Docs move with code.** If you change a rule, update `docs/tech-spec.md` (and `docs/decisions.md`
  if a decision is involved); the cross-reference check (G6) fails on dangling citations.
