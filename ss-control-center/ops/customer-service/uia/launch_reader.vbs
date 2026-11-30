' Fixed on-demand reader. The GUI host starts PowerShell hidden without opening a console.
Option Explicit
Dim shell, files, script, engine, quote
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
script = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "sc_reader.ps1")
engine = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
quote = Chr(34)
WScript.Quit shell.Run(quote & engine & quote & " -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File " & quote & script & quote, 0, True)
