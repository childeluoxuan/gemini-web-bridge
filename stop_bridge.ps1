$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$procs = Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -and $_.CommandLine -like "*bridge_server.py*" -and $_.CommandLine -like "*$Root*"
}

if (-not $procs) {
    # Fallback match if launched with relative path from this directory
    $procs = Get-CimInstance Win32_Process | Where-Object {
        $_.Name -like "python*" -and $_.CommandLine -like "*bridge_server.py*"
    }
}

if (-not $procs) {
    Write-Host "No running bridge_server.py process found." -ForegroundColor Yellow
    exit 0
}

foreach ($p in $procs) {
    Stop-Process -Id $p.ProcessId -Force
    Write-Host "Stopped bridge_server.py (PID: $($p.ProcessId))." -ForegroundColor Green
}
