' agy-inject launcher (generated from launch-antigravity.vbs.tpl).
' Runs the guard first, hidden, so an asar replaced by an update is patched
' before the new build boots; then starts Antigravity through launch-antigravity.cmd
' (which clears ELECTRON_RUN_AS_NODE — else the Electron binary runs as node).
Option Explicit
Dim sh, q
Set sh = CreateObject("WScript.Shell")
q = Chr(34)
On Error Resume Next
sh.Run q & "__NODE__" & q & " " & q & "__GUARD__" & q & " --once --quiet", 0, True
On Error GoTo 0
sh.Run q & "__CMD__" & q, 0, False
