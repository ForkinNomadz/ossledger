#!/usr/bin/env bash
#
# scripts/cpu_spike.sh - M0 CPU measurement.
#
# Boots `wrangler dev` (local workerd), posts fixtures/github-timeline-page-50.json
# at the dev-only spike route, records the parse cost inside the runtime, and shuts
# the server down again. Nothing is deployed and no request leaves the machine.
#
# Honest limit: wrangler dev does not report the platform's own CPU accounting -
# that only exists once deployed. The figure below is measured inside the isolate
# with performance.now() around the parse and map, warm-up passes discarded, so it
# is the right order of magnitude for the 10 ms free-tier budget but is not a
# substitute for a production measurement.
#
# Usage: bash scripts/cpu_spike.sh [reps_per_batch] [output.json] [fixture.json]
# Exit: 0 measurement captured, 1 the server never came up / no response.

set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

REPS="${1:-200}"
FIXTURE="${3:-fixtures/github-timeline-page-50.json}"
OUT="${2:-docs/evidence/M0/cpu-spike.json}"
PORT="${PORT:-8799}"
LOG="$(mktemp -t ossledger-wrangler-XXXXXX.log)"

# 8799 was already taken on the owner's rig, so pick the first free port rather
# than failing on a stale server.
port_is_free() {
  python3 - "$1" <<'PY'
import socket, sys
sock = socket.socket()
try:
    sock.bind(("127.0.0.1", int(sys.argv[1])))
except OSError:
    sys.exit(1)
finally:
    sock.close()
PY
}

for _ in $(seq 1 20); do
  if port_is_free "$PORT"; then break; fi
  PORT=$((PORT + 1))
done
BASE="http://127.0.0.1:${PORT}"
echo "port ${PORT} chosen"

mkdir -p "$(dirname "$OUT")"

cleanup() {
  if [ -n "${SRV_PID:-}" ]; then
    kill -TERM "-${SRV_PID}" 2>/dev/null || kill -TERM "${SRV_PID}" 2>/dev/null
    wait "${SRV_PID}" 2>/dev/null
  fi
}
trap cleanup EXIT

echo "starting wrangler dev on ${BASE} (log: ${LOG})"
setsid npx wrangler dev --ip 127.0.0.1 --port "$PORT" \
  --var ENVIRONMENT:development --var ENABLE_SPIKE_ROUTES:1 >"${LOG}" 2>&1 &
SRV_PID=$!

ready=0
for _ in $(seq 1 90); do
  if curl -fsS --max-time 2 "${BASE}/health" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if ! kill -0 "${SRV_PID}" 2>/dev/null; then
    echo "wrangler dev exited before it was ready"
    tail -n 40 "${LOG}"
    exit 1
  fi
  sleep 1
done

if [ "$ready" -ne 1 ]; then
  echo "wrangler dev never answered /health within 90s"
  tail -n 40 "${LOG}"
  exit 1
fi

echo "server ready; posting ${FIXTURE} x${REPS} reps per batch"

http_code="$(curl -sS -o "${OUT}" -w '%{http_code}' \
  -X POST \
  -H 'content-type: application/json' \
  --data-binary "@${FIXTURE}" \
  "${BASE}/__cpu/timeline?reps=${REPS}&batches=5")"

echo "HTTP ${http_code}"
cat "${OUT}"
echo

# Keep the server's own log next to the measurement: it proves the request was
# served by workerd rather than by anything else on the port.
cp "${LOG}" "$(dirname "$OUT")/cpu-spike-server-log.txt"

if [ "$http_code" != "200" ]; then
  echo "spike route did not answer 200"
  exit 1
fi

echo "wrote ${OUT}"
echo "wrote $(dirname "$OUT")/cpu-spike-server-log.txt"
