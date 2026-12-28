param(
    [int]$Port = 18765,
    [switch]$Background
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerScript = Join-Path $Root "bridge_server.py"
$TokenFile = Join-Path $Root ".bridge_token"

$python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $python) {
    Write-Error "Python not found on PATH."
    exit 1
}

if ($Background) {
    & $python $ServerScript --host 127.0.0.1 --port $Port --background
    exit $LASTEXITCODE
}

Write-Host "Starting Gemini Web Bridge on http://127.0.0.1:$Port (Ctrl+C to stop)..." -ForegroundColor Green
Write-Host "Token file: $TokenFile (run 'python bridge_cli.py token' in another terminal to view)" -ForegroundColor Cyan
& $python $ServerScript --host 127.0.0.1 --port $Port
