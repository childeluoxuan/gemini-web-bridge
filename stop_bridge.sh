#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$ROOT/.bridge_server.pid"

if [[ -f "$PID_FILE" ]]; then
  PID="$(cat "$PID_FILE")"
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    rm -f "$PID_FILE"
    echo "Stopped bridge_server.py (PID: $PID)."
    exit 0
  fi
  rm -f "$PID_FILE"
fi

pkill -f "bridge_server\.py" && echo "Stopped bridge_server.py." || echo "No running bridge_server.py process found."
