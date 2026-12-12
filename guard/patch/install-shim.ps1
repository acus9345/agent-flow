# Install (or restore) the launch shim: every shortcut that starts Antigravity
# first runs `guard.mjs --once`, so an update installed while the app was closed
# gets patched BEFORE the new build boots.
#
#   powershell -File patch/install-shim.ps1
#   powershell -File patch/install-shim.ps1 -Restore
#
# Paths come from ..\config.json (written by install.mjs) — nothing is hardcoded.
param(
  [switch]$Restore
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$configFile = Join-Path $root 'config.json'
if (-not (Test-Path $configFile)) { throw "config.json missing at $configFile — run: node install.mjs" }
$cfg = Get-Content $configFile -Raw | ConvertFrom-Json

$appDir = $cfg.appDir
$exe = $cfg.exe
$node = $cfg.node
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$guard = Join-Path $PSScriptRoot 'guard.mjs'
$vbs = Join-Path $PSScriptRoot 'launch-antigravity.vbs'
$cmdPath = Join-Path $PSScriptRoot 'launch-antigravity.cmd'
$manifest = Join-Path $PSScriptRoot 'shortcuts.json'

if (-not (Test-Path $exe)) { throw "Antigravity.exe not found at $exe" }

$shell = New-Object -ComObject WScript.Shell

function Get-ShortcutTargets {
  $candidates = @(
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
    (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
    ([Environment]::GetFolderPath('Desktop')),
    (Join-Path $env:PUBLIC 'Desktop'),
    (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
  ) | Where-Object { Test-Path $_ }

  $found = @()
  foreach ($dir in $candidates) {
    Get-ChildItem -Path $dir -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
      try {
        $lnk = $shell.CreateShortcut($_.FullName)
        $isApp = $lnk.TargetPath -and ($lnk.TargetPath -ieq $exe -or $lnk.TargetPath -like '*\antigravity\Antigravity.exe')
        $isShim = $lnk.TargetPath -ieq 'C:\Windows\System32\wscript.exe' -and $lnk.Arguments -like '*launch-antigravity.vbs*'
        if ($isApp -or $isShim) {
          $found += [pscustomobject]@{ Path = $_.FullName; Target = $lnk.TargetPath; Args = $lnk.Arguments }
        }
      } catch { }
    }
  }
  $found
}

if ($Restore) {
  if (-not (Test-Path $manifest)) { "no manifest at $manifest — nothing to restore"; exit 0 }
  $entries = Get-Content $manifest -Raw | ConvertFrom-Json
  foreach ($e in $entries) {
    if (-not (Test-Path $e.Path)) { "missing shortcut: $($e.Path)"; continue }
    # A manifest written by an older build may itself contain a shimmed target.
    $orig = $e.Target
    if ($orig -ieq 'C:\Windows\System32\wscript.exe' -or -not $orig) { $orig = $exe }
    $lnk = $shell.CreateShortcut($e.Path)
    $lnk.TargetPath = $orig
    $lnk.Arguments = if ($orig -ieq $exe) { '' } else { $e.Arguments }
    $lnk.WorkingDirectory = $appDir
    $lnk.IconLocation = "$orig,0"
    $lnk.Save()
    "restored: $($e.Path) -> $orig"
  }
  exit 0
}

# 1. the shim: a .cmd that clears ELECTRON_RUN_AS_NODE, wrapped in a .vbs so
#    wscript keeps the console hidden.
$tpl = Join-Path $PSScriptRoot 'launch-antigravity.vbs.tpl'
if (-not (Test-Path $tpl)) { throw "template missing: $tpl" }

$cmdBody = "@echo off`r`nset ELECTRON_RUN_AS_NODE=`r`nstart `"`" `"$exe`"`r`n"
Set-Content -Path $cmdPath -Value $cmdBody -Encoding ASCII
"cmd written: $cmdPath"

$vbsBody = (Get-Content $tpl -Raw).
  Replace('__NODE__', $node).
  Replace('__GUARD__', $guard).
  Replace('__CMD__', $cmdPath)
Set-Content -Path $vbs -Value $vbsBody -Encoding ASCII
"shim written: $vbs"

# 2. repoint every Antigravity shortcut at the shim
$targets = Get-ShortcutTargets
if (-not $targets) { "no Antigravity shortcuts found"; exit 0 }

# Keep the FIRST recorded original per shortcut: re-running the installer must
# not overwrite the manifest with already-shimmed targets (that broke -Restore).
$backup = @()
if (Test-Path $manifest) {
  try {
    # NOTE: convert first, then wrap — @(<pipeline>) around ConvertFrom-Json
    # yields one element (the whole array), so property access fails later.
    $parsed = Get-Content $manifest -Raw | ConvertFrom-Json
    $backup = @($parsed)
    foreach ($e in $backup) {
      if (-not $e.PSObject.Properties['Target']) { continue }
      if ($e.Target -ieq 'C:\Windows\System32\wscript.exe' -or -not $e.Target) {
        $e.Target = $exe
        $e.Arguments = ''
        $e.WorkingDirectory = $appDir
      }
    }
  } catch { $backup = @() }
}
$known = @{}
foreach ($e in $backup) { $known[$e.Path] = $true }

$added = 0
foreach ($t in $targets) {
  $lnk = $shell.CreateShortcut($t.Path)
  if (-not $known.ContainsKey($t.Path)) {
    $backup += [pscustomobject]@{
      Path             = $t.Path
      Target           = $lnk.TargetPath
      Arguments        = $lnk.Arguments
      WorkingDirectory = $lnk.WorkingDirectory
    }
    $known[$t.Path] = $true
    $added++
  }
  if ($lnk.TargetPath -ieq 'C:\Windows\System32\wscript.exe' -and $lnk.Arguments -like "*launch-antigravity.vbs*") {
    "already shimmed: $($t.Path)"
    continue
  }
  $lnk.TargetPath = 'C:\Windows\System32\wscript.exe'
  $lnk.Arguments = '"' + $vbs + '"'
  $lnk.WorkingDirectory = $appDir
  $lnk.IconLocation = "$exe,0"
  $lnk.Save()
  "shimmed: $($t.Path)"
}
(ConvertTo-Json @($backup) -Depth 4) | Set-Content -Path $manifest -Encoding UTF8
"manifest: $manifest ($($backup.Count) shortcuts, $added new)"
