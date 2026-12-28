$ErrorActionPreference = "Stop"
$ServerScript = Join-Path $PSScriptRoot "bridge_server.py"
& python $ServerScript --stop
exit $LASTEXITCODE
