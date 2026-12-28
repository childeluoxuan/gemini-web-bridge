#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${1:-18765}"
BACKGROUND="${2:-}"

PYTHON_BIN="${PYTHON_BIN:-python3}"
if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  PYTHON_BIN="python"
fi

if [[ "$BACKGROUND" == "--background" || "$BACKGROUND" == "-b" ]]; then
  nohup "$PYTHON_BIN" "$ROOT/bridge_server.py" --host 127.0.0.1 --port "$PORT" \
    >"$ROOT/bridge_server.out.log" 2>"$ROOT/bridge_server.err.log" &
  PID=$!
  echo "$PID" >"$ROOT/.bridge_server.pid"
  sleep 0.5
  echo "Gemini Web Bridge started in background (PID: $PID) on http://127.0.0.1:$PORT"
  echo "Run '$PYTHON_BIN $ROOT/bridge_cli.py token' to view the bearer token."
  exit 0
fi

echo "Starting Gemini Web Bridge on http://127.0.0.1:$PORT (Ctrl+C to stop)..."
exec "$PYTHON_BIN" "$ROOT/bridge_server.py" --host 127.0.0.1 --port "$PORT"
