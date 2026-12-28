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
  exec "$PYTHON_BIN" "$ROOT/bridge_server.py" --host 127.0.0.1 --port "$PORT" --background
fi

echo "Starting Gemini Web Bridge on http://127.0.0.1:$PORT (Ctrl+C to stop)..."
exec "$PYTHON_BIN" "$ROOT/bridge_server.py" --host 127.0.0.1 --port "$PORT"
