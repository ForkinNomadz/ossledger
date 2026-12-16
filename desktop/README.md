# OSSLedger for Hermes Desktop

A small, read-only panel inside Hermes Desktop: the pull requests that need you, your pending
alerts, and your pod's leaderboard for the current week.

This folder is the whole plugin package. In the OSSLedger repository it is `desktop/`:

| Part | What it is |
|---|---|
| `plugin.yaml` | The package manifest and the three settings it asks Hermes to keep. |
| `desktop/plugin.js` | The panel Hermes Desktop shows (built from `src/plugin.js`). |
| `dashboard/plugin_api.py` | The backend half. It holds your token and makes the calls. |

## What it does

Three reads, one panel, one button:

| Surface | Where it comes from |
|---|---|
| What needs you | `GET /api/v1/prs?group=needs&limit=5` |
| Pending alerts | `GET /api/v1/alerts` |
| Leaderboard | `GET /api/v1/spaces/<pod>/leaderboard` |

It never writes. The backend sends nothing but GET requests, and the build checks that (G5)
rather than asks you to take it on trust. Each section loads on its own: a wrong pod id shows
a sentence in the leaderboard section and leaves the other two alone.

## Setting it up

1. In OSSLedger, open **Settings → Access tokens** and create a token with the **read**
   permission. Copy it; it is shown once.
2. In Hermes Desktop, open this plugin's settings and fill in the platform URL (your
   instance's address), the token, and, if you want the leaderboard, the pod id from the
   pod's page.
3. Turn the plugin on, and allow its backend in Hermes (`plugins.enabled`). It ships off, so
   nothing reads until you say so.

## Where your token lives, in plain words

- **Not in the Hermes settings file.** The platform URL and pod id are ordinary settings. The
  token is saved by Hermes as a credential, in the same place as your other API keys (the
  `.env` credential file, under `OSSLEDGER_API_TOKEN`), never in `config.yaml`.
- **That file is unencrypted on disk.** Anything that can read your Hermes profile files, such
  as a script running as you or another person with access to your account on this machine,
  can read the token. That is true of every key Hermes keeps, and the plugin cannot change it.
- **The panel never sees it.** The token is read by the plugin's backend inside the Hermes
  gateway and used there. The panel in the window asks the backend for the three reads and
  gets back only the platform's answer. The token is not in the window's storage, not on the
  page, and not in anything the backend returns. The build and the tests check that.
- **The backend is a fixed, read-only door.** It can call only the three read routes above
  on the address you gave, only over `https://` (plain `http://` is accepted only for a server
  on your own computer), and it never follows a redirect with the token.
- **It is a read-only token.** It cannot record a contribution, claim a task, approve a
  lesson, change a setting or delete anything, and it is scoped to your own data.
- **Revoke it any time.** In OSSLedger, Settings → Access tokens → revoke. The very next read
  is refused, and the panel says in words that it needs to reconnect: make a new read token
  and enter it in the plugin's settings.

## Licences

This folder is MIT (see `LICENSE`), so it can sit in a plugin catalogue without friction. The
rest of this repository is AGPL-3.0-or-later; the root README says which licence covers what.
