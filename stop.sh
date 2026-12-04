#!/usr/bin/env bash
# Stop what start.sh started.
set -uo pipefail
cd "$(dirname "$0")"
PIDFILE=.run/agents.pid
APP_DIR=$(pwd -P)

if [[ -f $PIDFILE ]]; then
  pid=$(cat "$PIDFILE")
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid"
    for _ in $(seq 1 10); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    kill -KILL -- "-$pid" 2>/dev/null || true
  fi
  rm -f "$PIDFILE"
fi

# Leftovers (e.g. started with `npm run dev` directly): only processes of this project.
for p in $(lsof -nP -iTCP:5173 -iTCP:3001 -iTCP:8710 -sTCP:LISTEN -t 2>/dev/null); do
  cwd=$(lsof -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')
  [[ $cwd == "$APP_DIR"* ]] && kill -TERM "$p" 2>/dev/null
done
sleep 0.5

left=$(lsof -nP -iTCP:5173 -iTCP:3001 -iTCP:8710 -sTCP:LISTEN -t 2>/dev/null)
if [[ -n $left ]]; then
  echo "Stopped, but ports are still held by other processes: $(echo $left | tr '\n' ' ')"
else
  echo "Stopped."
fi
