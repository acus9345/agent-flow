# Register the Agent Flow kicker as a Scheduled Task (runs from logon, restarts).
#   powershell -File patch/install-kicker-task.ps1
#   powershell -File patch/install-kicker-task.ps1 -Remove
param(
  [switch]$Remove,
  [string]$TaskName = 'AgentFlowKicker'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$kicker = Join-Path $root 'bin\af-kicker.mjs'
if (-not (Test-Path $kicker)) { throw "af-kicker.mjs missing at $kicker" }

if ($Remove) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false; "removed task $TaskName" }
  else { "task $TaskName not present" }
  exit 0
}

$configFile = Join-Path $root 'config.json'
$node = $null
if (Test-Path $configFile) { try { $node = (Get-Content $configFile -Raw | ConvertFrom-Json).node } catch { } }
if (-not $node -or -not (Test-Path $node)) { $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source }
if (-not $node -or -not (Test-Path $node)) { throw 'node.exe not found' }

$action = New-ScheduledTaskAction -Execute $node -Argument "`"$kicker`" --quiet" -WorkingDirectory $root
$atLogon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $atLogon -Settings $settings `
  -Description 'Starts the next Antigravity turn when an Agent Flow dock submission is queued (agy-inject bridge).' -Force | Out-Null

$task = Get-ScheduledTask -TaskName $TaskName
"registered: $($task.TaskName) [$($task.State)]"
"runs: $node `"$kicker`" --quiet"
"log: $(Join-Path $root 'work\kicker.log')"
