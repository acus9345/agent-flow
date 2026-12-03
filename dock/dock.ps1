# The dock is gone. Claude sessions still running an older agent-flow call this
# file for /agent-flow; it opens the Agent Flow app instead.
param([string]$Url = '')
$exe = Join-Path (Split-Path -Parent $PSScriptRoot) 'app\bin\agent-flow.exe'
if (Test-Path $exe) { Start-Process -FilePath $exe }
