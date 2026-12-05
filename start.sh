#!/usr/bin/env bash
# Start auth, backend and web in the background (ports from .env, see env.sh).
# Logs: .run/dev.log   Stop with ./stop.sh
set -euo pipefail
cd "$(dirname "$0")"
RUN=.run
PIDFILE=$RUN/agents.pid
LOG=$RUN/dev.log
source ./env.sh
URL=$PUBLIC_URL
mkdir -p "$RUN"

if [[ -f $PIDFILE ]] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "Already running (pid $(cat "$PIDFILE")): $URL"
  exit 0
fi

busy=$(lsof -nP $PORTS_LSOF -sTCP:LISTEN -t 2>/dev/null || true)
if [[ -n $busy ]]; then
  echo "Port $WEB_PORT, $AUTH_PORT or $AGENTS_API_PORT is already in use (pid $(echo $busy | tr '\n' ' ')). Run ./stop.sh first." >&2
  exit 1
fi

# Install when dependencies are missing or a manifest changed since the last install.
stale() { local d=$1; [[ ! -f $d/node_modules/.package-lock.json ]] || [[ -n $(find "$d/package.json" "$d/package-lock.json" -newer "$d/node_modules/.package-lock.json" 2>/dev/null) ]]; }
if stale . || stale web || stale auth || [[ ! -d backend/.venv ]]; then npm run setup; fi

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
  if curl -kfsS -o /dev/null $WEB_SCHEME://127.0.0.1:$WEB_PORT 2>/dev/null \
     && lsof -nP -iTCP:$AGENTS_API_PORT -sTCP:LISTEN -t >/dev/null 2>&1 \
     && lsof -nP -iTCP:$AUTH_PORT -sTCP:LISTEN -t >/dev/null 2>&1; then
    echo; echo "Running: $URL  (logs: $LOG)"; exit 0
  fi
  printf "."; sleep 1
done
echo
missing=()
lsof -nP -iTCP:$AUTH_PORT -sTCP:LISTEN -t >/dev/null 2>&1 || missing+=("auth :$AUTH_PORT")
lsof -nP -iTCP:$AGENTS_API_PORT -sTCP:LISTEN -t >/dev/null 2>&1 || missing+=("backend :$AGENTS_API_PORT")
curl -kfsS -o /dev/null $WEB_SCHEME://127.0.0.1:$WEB_PORT 2>/dev/null || missing+=("web :$WEB_PORT")
echo "Not up after 60s: ${missing[*]}. Last log lines:" >&2
tail -n 30 "$LOG" >&2
./stop.sh >/dev/null
exit 1
