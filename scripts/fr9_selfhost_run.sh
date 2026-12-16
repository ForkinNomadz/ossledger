#!/usr/bin/env bash
# FR9: follow the README from an empty directory, and record what happens.
#
#   bash scripts/fr9_selfhost_run.sh [<dir>]
#
# The point is not that the commands work on this machine after two years of local state: it
# is that a person who has only the repository can follow the README and end up with the app
# running and answering. So this script does exactly the README's steps, in order, and prints
# each one's result. Anything that fails is a README bug, not a test bug.
set -uo pipefail

CLONE="${1:-$(mktemp -d "${TMPDIR:-/tmp}/ossledger-fr9-XXXXXX")}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${FR9_PORT:-8795}"
FAILURES=0

step() { printf '\n== %s\n' "$*"; }
check() {
  local name="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    printf 'PASS  %s  (%s)\n' "$name" "$actual"
  else
    printf 'FAIL  %s  (expected %s, got %s)\n' "$name" "$expected" "$actual"
    FAILURES=$((FAILURES + 1))
  fi
}

step "1. Get the code and install (README step 1)"
mkdir -p "$CLONE"
git -C "$REPO" archive HEAD | tar -x -C "$CLONE"
cd "$CLONE" || exit 1
printf 'clone: %s\n' "$CLONE"
npm install --no-audit --no-fund >/tmp/fr9-install.log 2>&1 && echo "npm install: ok" || { echo "npm install: FAILED"; tail -5 /tmp/fr9-install.log; FAILURES=$((FAILURES + 1)); }

step "2-3. Settings file and encryption key (README steps 2 and 3)"
cp .dev.vars.example .dev.vars
KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")
python3 - "$KEY" <<'PY'
import sys
path = 'dev.vars'.join(['.', '']) if False else '.dev.vars'
text = open(path).read().replace('TOKEN_KEY_1=', 'TOKEN_KEY_1=' + sys.argv[1], 1)
open(path, 'w').write(text)
PY
check "the key is 32 bytes of base64" "44" "$(printf '%s' "$KEY" | wc -c)"

step "4. Create the local database (README step 4)"
npx wrangler d1 execute ossledger --local --file schema.sql >/tmp/fr9-schema.log 2>&1 \
  && echo "schema applied" || { echo "schema FAILED"; tail -5 /tmp/fr9-schema.log; FAILURES=$((FAILURES + 1)); }

step "6. Run it (README step 6)"
npm run dev -- --port "$PORT" >/tmp/fr9-dev.log 2>&1 &
DEV_PID=$!
for _ in $(seq 1 60); do
  if curl -s -m 2 -o /dev/null "http://127.0.0.1:${PORT}/health"; then break; fi
  sleep 1
done
tail -1 /tmp/fr9-dev.log

step "7. Check it (README step 7)"
check "GET /health" "200" "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/health")"
check "GET / (the shell)" "200" "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/")"
check "GET /api/v1/me with no session" "401" "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/api/v1/me")"
check "GET /api/v1/me with the development seam" "200" "$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'x-ossledger-dev-github-id: 1001' -H 'x-ossledger-dev-login: fixture-dev' "http://127.0.0.1:${PORT}/api/v1/me")"
check "the shell is the interface module, not a dead page" "1" "$(curl -s -m 5 "http://127.0.0.1:${PORT}/" | grep -c 'app/main.js')"
SIGNIN=$(curl -s -m 5 -o /dev/null -w '%{redirect_url}' "http://127.0.0.1:${PORT}/oauth/github/start")
check "sign-in with no OAuth app explains itself" "1" "$(printf '%s' "$SIGNIN" | grep -c 'signin_error=not_configured')"

step "npm test"
npm test >/tmp/fr9-test.log 2>&1 && echo "npm test: ok" || { echo "npm test: FAILED"; tail -10 /tmp/fr9-test.log; FAILURES=$((FAILURES + 1)); }
grep -E '^# (tests|pass|fail)|tests [0-9]+' /tmp/fr9-test.log | tail -3

step "bash scripts/gate.sh"
bash scripts/gate.sh >/tmp/fr9-gate.log 2>&1
GATE_STATUS=$?
sed -n '/GATE SUMMARY/,$p' /tmp/fr9-gate.log | tail -12
check "gate exit" "0" "$GATE_STATUS"

step "8. Nothing can be deployed from here, and the local key stays local"
check ".dev.vars is git-ignored" "1" "$(grep -c '^\.dev\.vars$' "$CLONE/.gitignore")"
check "the run only ever started a local server" "1" "$(grep -c 'Ready on http://localhost' /tmp/fr9-dev.log)"

kill "$DEV_PID" 2>/dev/null
wait "$DEV_PID" 2>/dev/null

printf '\nFR9: %s\n' "$([ "$FAILURES" -eq 0 ] && echo PASS || echo "FAIL ($FAILURES)")"
exit "$([ "$FAILURES" -eq 0 ] && echo 0 || echo 1)"
