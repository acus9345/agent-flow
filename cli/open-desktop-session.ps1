param(
  [Parameter(Mandatory = $true)][string]$App,
  [string]$Title = ''
)

$ErrorActionPreference = 'SilentlyContinue'

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class AfWin {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
"@

$isAgy = $App -eq 'antigravity'
$procName = if ($isAgy) { 'Antigravity' } else { 'Claude' }

function Get-AppWindow {
  $p = Get-Process -Name $procName -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } |
    Select-Object -First 1
  if ($p) { return $p.MainWindowHandle }
  return [IntPtr]::Zero
}

$hwnd = Get-AppWindow
$justLaunched = $false
if ($hwnd -eq [IntPtr]::Zero) {
  $justLaunched = $true
  if ($isAgy) {
    Start-Process 'antigravity://'
  } else {
    try { Start-Process 'claude-desktop.exe' } catch { Start-Process 'claude://' }
  }
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
    $hwnd = Get-AppWindow
    if ($hwnd -ne [IntPtr]::Zero) { break }
  }
}

if ($hwnd -eq [IntPtr]::Zero) { exit 0 }

if ([AfWin]::IsIconic($hwnd)) {
  [AfWin]::ShowWindow($hwnd, 9) | Out-Null
}
[AfWin]::SetForegroundWindow($hwnd) | Out-Null

$needle = $Title.Trim()
if ($needle -eq '' -or $isAgy) { exit 0 }
# Strip folder prefix if label is "folder · title" or "folder — title"
if ($needle.Length -gt 60) { $needle = $needle.Substring(0, 60) }

function Find-SessionLink([IntPtr]$h, [string]$target) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
  if (-not $root) { return $null }
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Hyperlink
  )
  $links = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  $lower = $target.ToLowerInvariant()
  foreach ($el in $links) {
    $name = $el.Current.Name
    if ([string]::IsNullOrEmpty($name)) { continue }
    if ($name.ToLowerInvariant().Contains($lower)) { return $el }
  }
  return $null
}

# If we just launched Claude Desktop, wait briefly for the sidebar to finish rendering
$tries = if ($justLaunched) { 12 } else { 3 }
$hit = $null
for ($i = 0; $i -lt $tries; $i++) {
  $hit = Find-SessionLink $hwnd $needle
  if ($hit) { break }
  Start-Sleep -Milliseconds 450
}

if ($hit) {
  $scrollPat = $null
  if ($hit.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scrollPat)) {
    $scrollPat.ScrollIntoView()
    Start-Sleep -Milliseconds 80
  }
  $invPat = $null
  if ($hit.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invPat)) {
    $invPat.Invoke()
  }
}
