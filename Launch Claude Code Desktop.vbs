Option Explicit
Dim WshShell, fso, appDir, electronExe, mainBundle, procEnv
Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = appDir & "\node_modules\electron\dist\electron.exe"
mainBundle = appDir & "\dist-electron\main.cjs"

If Not fso.FileExists(electronExe) Then
  MsgBox "未找到 Electron 运行时：" & vbCrLf & electronExe & vbCrLf & vbCrLf & "请先在项目目录执行 npm install。", vbExclamation, "Claude Code Desktop"
  WScript.Quit 1
End If

If Not fso.FileExists(mainBundle) Then
  MsgBox "未找到主进程构建产物：" & vbCrLf & mainBundle & vbCrLf & vbCrLf & "请先在项目目录执行 npm run build。", vbExclamation, "Claude Code Desktop"
  WScript.Quit 1
End If

On Error Resume Next
Set procEnv = WshShell.Environment("PROCESS")
procEnv.Remove("ELECTRON_RUN_AS_NODE")
On Error GoTo 0

WshShell.CurrentDirectory = appDir
WshShell.Run """" & electronExe & """ .", 1, False
