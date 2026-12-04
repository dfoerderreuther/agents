#!/usr/bin/env bash
# Start auth (3001), backend (8710) and web (5173) in the background.
# Logs: .run/dev.log   Stop with ./stop.sh
set -euo pipefail
cd "$(dirname "$0")"
RUN=.run
PIDFILE=$RUN/agents.pid
LOG=$RUN/dev.log
URL=http://localhost:5173
mkdir -p "$RUN"

if [[ -f $PIDFILE ]] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "Already running (pid $(cat "$PIDFILE")): $URL"
  exit 0
fi

busy=$(lsof -nP -iTCP:5173 -iTCP:3001 -iTCP:8710 -sTCP:LISTEN -t 2>/dev/null || true)
if [[ -n $busy ]]; then
  echo "Port 5173, 3001 or 8710 is already in use (pid $(echo $busy | tr '\n' ' ')). Run ./stop.sh first." >&2
  exit 1
fi

[[ -d node_modules && -d web/node_modules && -d auth/node_modules && -d backend/.venv ]] || npm run setup

set -m  # own process group, so stop.sh can end every child at once
nohup npm run dev > "$LOG" 2>&1 &
echo $! > "$PIDFILE"
set +m

printf "Starting"
for _ in $(seq 1 60); do
  if ! kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo; echo "Failed to start. Last log lines:" >&2; tail -n 30 "$LOG" >&2
    rm -f "$PIDFILE"; exit 1
  fi
  if curl -fsS -o /dev/null http://127.0.0.1:5173 2>/dev/null \
     && lsof -nP -iTCP:8710 -sTCP:LISTEN -t >/dev/null 2>&1 \
     && lsof -nP -iTCP:3001 -sTCP:LISTEN -t >/dev/null 2>&1; then
    echo; echo "Running: $URL  (logs: $LOG)"; exit 0
  fi
  printf "."; sleep 1
done
echo
missing=()
lsof -nP -iTCP:3001 -sTCP:LISTEN -t >/dev/null 2>&1 || missing+=("auth :3001")
lsof -nP -iTCP:8710 -sTCP:LISTEN -t >/dev/null 2>&1 || missing+=("backend :8710")
curl -fsS -o /dev/null http://127.0.0.1:5173 2>/dev/null || missing+=("web :5173")
echo "Not up after 60s: ${missing[*]}. Last log lines:" >&2
tail -n 30 "$LOG" >&2
./stop.sh >/dev/null
exit 1
