# Security policy

## Reporting a vulnerability

Please report security problems privately: use the repository's **Security → Report a
vulnerability** form (GitHub private vulnerability reporting). Do not open a public issue for a
vulnerability.

Include what you found, how to reproduce it, and what an attacker could do. We aim to acknowledge a
report within a few days and to agree a disclosure date with you before anything is published.

## Scope

In scope: the Worker and its routes (`src/`), the interface (`public/`), the MCP endpoint, the
desktop plugin (`desktop/`), the schema and the scripts that run with credentials.

Out of scope: findings that need a compromised device, browser extension or GitHub account; missing
best-practice headers with no demonstrated impact; the demo fixtures and synthetic data.

## Design that bounds the risk

- Sign-in requests **no GitHub scopes**. A member's stored token can read public data only and cannot
  write to GitHub.
- The only GitHub write path is `upstream-writer`: one instance-level credential limited to an
  allow-list of repositories, used only after an approval record exists for that draft.
- Stored GitHub tokens and Discord webhook URLs are encrypted at rest (AES-256-GCM, key from a
  Workers secret) and are never returned by any route or written to logs.
- Every route is scoped server-side to its owner (or to a pod the member is in and shares with).
- Personal API tokens (used by MCP clients and the desktop plugin) are stored hashed, are
  read-only or read-write, and can be revoked at once.
- The interface loads nothing from another origin. Deleting an account removes its rows.
