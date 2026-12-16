#!/usr/bin/env bash
#
# scripts/gate.sh - the caller for gates G1, G3 and G6 (docs/tech-spec.md,
# "Gates (name the caller and what refuses without it)").
#
# A phase report without this script's output is not accepted, so it runs every
# gate it owns, prints a verdict per gate, and exits non-zero if any of them
# failed. It does not stop at the first failure: a report should show the whole
# picture, not one gate at a time.
#
#   exit 0  every gate passed
#   exit 1  at least one gate failed
#
# Usage: bash scripts/gate.sh

set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

# D20: the Standard lives in this repo, so G2 and the structural lint run by default against it.
# --bundle <dir> overrides the path; there is no longer a host checkout to point at.
BUNDLE_ROOT="contributor-standard"
while [ $# -gt 0 ]; do
  case "$1" in
    --bundle)
      BUNDLE_ROOT="${2:-}"
      if [ -z "$BUNDLE_ROOT" ]; then
        echo "--bundle needs a path to a Standard folder" >&2
        exit 2
      fi
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      echo "usage: bash scripts/gate.sh [--bundle <standard-folder>]" >&2
      exit 2
      ;;
  esac
done

status=0
declare -a summary=()

banner() {
  printf '\n------------------------------------------------------------------------\n%s\n------------------------------------------------------------------------\n' "$1"
}

record() {
  summary+=("$(printf '%-22s %s' "$1" "$2")")
  case "$2" in
    PASS) ;;
    "NOT RUN") ;;  # visible in the summary, but not a failure of this run
    *) status=1 ;;
  esac
}

# ---------------------------------------------------------------------------
banner "G1  secret scan"
if node scripts/secret_scan.mjs; then
  record "G1 secret scan" "PASS"
else
  record "G1 secret scan" "FAIL"
fi

# ---------------------------------------------------------------------------
banner "G3  typecheck - tsc --noEmit (Worker) and tsc -p tsconfig.client.json (interface)"
if npx tsc --noEmit; then
  record "G3 typecheck" "PASS"
else
  record "G3 typecheck" "FAIL"
fi
# The interface is plain ES modules in public/app with JSDoc types; this is the same
# check the Worker gets, applied to them (checkJs), so the browser code is typed too.
if npx tsc -p tsconfig.client.json; then
  record "G3 client typecheck" "PASS"
else
  record "G3 client typecheck" "FAIL"
fi

# ---------------------------------------------------------------------------
banner "G3  tests green - node test runner (Workers API)"
SKIP_LOGS="$(mktemp -d "${TMPDIR:-/tmp}/gate-skips-XXXXXX")"
if node --test tests/node/ 2>&1 | tee "$SKIP_LOGS/node.log"; [ "${PIPESTATUS[0]}" -eq 0 ]; then
  record "G3 node tests" "PASS"
else
  record "G3 node tests" "FAIL"
fi

banner "G3  tests green - python unittest (bundle)"
if python3 -m unittest discover -s tests/python -t tests/python -p 'test_*.py' -v 2>&1 | tee "$SKIP_LOGS/python.log"; [ "${PIPESTATUS[0]}" -eq 0 ]; then
  record "G3 python tests" "PASS"
else
  record "G3 python tests" "FAIL"
fi

# A skipped test is never a pass for the rule it holds: any skip whose reason is not on
# scripts/allowed-skips.txt fails the gate (a missing optional dependency must not turn a rule off).
banner "G3  no unexplained skipped tests"
if node scripts/check_skips.mjs "$SKIP_LOGS/node.log" "$SKIP_LOGS/python.log"; then
  record "G3 skipped tests" "PASS"
else
  record "G3 skipped tests" "FAIL"
fi

# ---------------------------------------------------------------------------
banner "G2  no personal references + structural lint (the Standard)"
echo "Standard folder: ${BUNDLE_ROOT}"
if node scripts/g2_scan.mjs --standard "$BUNDLE_ROOT"; then
  record "G2 no-personal-refs" "PASS"
else
  record "G2 no-personal-refs" "FAIL"
fi
if node scripts/bundle_lint.mjs --standard "$BUNDLE_ROOT"; then
  record "structural lint" "PASS"
else
  record "structural lint" "FAIL"
fi

# ---------------------------------------------------------------------------
banner "Standard staging check - self-contained outside the repo"
STAGE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/standard-stage-XXXXXX")"
if cp -R "$BUNDLE_ROOT" "$STAGE_ROOT/standard" 2>/dev/null; then
  if node scripts/bundle_lint.mjs --standard "$STAGE_ROOT/standard" >"$STAGE_ROOT/lint.txt" 2>&1; then
    echo "staged copy at ${STAGE_ROOT}/standard: structural lint clean (links resolve inside the copy)"
    record "staging check" "PASS"
  else
    echo "staged copy fails the structural lint:"
    sed 's/^/  /' "$STAGE_ROOT/lint.txt"
    record "staging check" "FAIL"
  fi
else
  echo "could not copy ${BUNDLE_ROOT} to ${STAGE_ROOT}"
  record "staging check" "FAIL"
fi
rm -rf "$STAGE_ROOT"

# ---------------------------------------------------------------------------
banner "G6  cross-reference check"
if node scripts/crossref.mjs; then
  record "G6 cross-reference" "PASS"
else
  record "G6 cross-reference" "FAIL"
fi

# ---------------------------------------------------------------------------
banner "GATE SUMMARY"
for line in "${summary[@]}"; do
  printf '%s\n' "$line"
done

if [ "$status" -eq 0 ]; then
  printf '\nGATE: PASS (exit 0)\n'
else
  printf '\nGATE: FAIL (exit 1)\n'
fi

exit "$status"
