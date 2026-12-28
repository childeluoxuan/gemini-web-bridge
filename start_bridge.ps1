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
    $logOut = Join-Path $Root "bridge_server.out.log"
    $logErr = Join-Path $Root "bridge_server.err.log"
    $proc = Start-Process -FilePath $python `
        -ArgumentList "`"$ServerScript`" --host 127.0.0.1 --port $Port" `
        -WorkingDirectory $Root `
        -WindowStyle Hidden `
        -RedirectStandardOutput $logOut `
        -RedirectStandardError $logErr `
        -PassThru
    Start-Sleep -Milliseconds 600
    Write-Host "Gemini Web Bridge started in background (PID: $($proc.Id)) on http://127.0.0.1:$Port" -ForegroundColor Green
    if (Test-Path $TokenFile) {
        Write-Host "Token file: $TokenFile" -ForegroundColor Cyan
        Write-Host "Run 'python bridge_cli.py token' to display the token for the Chrome extension popup."
    }
    exit 0
}

Write-Host "Starting Gemini Web Bridge on http://127.0.0.1:$Port (Ctrl+C to stop)..." -ForegroundColor Green
Write-Host "Token file: $TokenFile (run 'python bridge_cli.py token' in another terminal to view)" -ForegroundColor Cyan
& $python $ServerScript --host 127.0.0.1 --port $Port
