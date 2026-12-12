' agy-inject hidden runner
Option Explicit
Dim sh, node, cmd, i
Set sh = CreateObject("WScript.Shell")
node = "C:\my file\nodejs\node.exe"
cmd = Chr(34) & node & Chr(34)
For i = 0 To WScript.Arguments.Count - 1
  cmd = cmd & " " & Chr(34) & WScript.Arguments(i) & Chr(34)
Next
sh.Run cmd, 0, False
