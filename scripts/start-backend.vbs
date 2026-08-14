' Launch the backend with no window and no console, for the logon task.
'
' **Why this file exists at all**, given that a scheduled task can run an exe
' directly: the obvious two actions both fail, and one of them fails silently.
'
'   python.exe -m pcmonitor      works, but Task Scheduler gives an interactive
'                                console app a console. There is no setting that
'                                hides it — the task's own "Hidden" checkbox
'                                hides the *task*, not the window — so every
'                                logon opens a console that sits there forever
'                                and that closing kills the recorder.
'
'   pythonw.exe -m pcmonitor     opens no window and **exits 1 immediately**.
'                                pythonw has no stdout, and the logging handlers
'                                write to it during startup. Measured: identical
'                                invocation succeeds when stdout and stderr are
'                                redirected to files and fails when they are not.
'                                Nothing appears in Event Viewer beyond the exit
'                                code, so this reads as "the task ran fine" while
'                                the machine records nothing.
'
' So the streams have to go somewhere, which needs a shell, and the shell needs
' to be started hidden. `Run <cmd>, 0, False` is the hidden, non-blocking form:
' 0 is the window style, False means do not wait. cmd.exe redirects, and because
' cmd itself is what was started hidden, nothing flashes.
'
' The log is appended, never truncated — a startup failure is most of the value
' here and truncating on launch would erase the evidence of the launch before
' last. It is not rotated; it grows at roughly a line a second while the poll
' loop is healthy, so delete it when it gets tiresome.
'
' Paths are absolute on purpose. A logon task has no useful working directory
' and inherits no shell, so a relative path here would resolve against
' system32 and fail in a way that only shows up at logon.

Option Explicit

Dim shell, backendDir, python, logDir, logFile, command
Set shell = CreateObject("WScript.Shell")

backendDir = "C:\Users\dwyer\PythonProjects\PCMonitor\backend"
python     = backendDir & "\.venv\Scripts\python.exe"
logDir     = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\PCMonitor"
logFile    = logDir & "\backend.log"

' The backend reads .env from its working directory, which is where the auth
' token lives. Setting this is not cosmetic: without it the token is not found
' and the LAN refuses every phone.
shell.CurrentDirectory = backendDir

Dim fso
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)

' Quoting: every path is wrapped in "" because Program-Files-style spaces are a
' matter of where someone cloned this, and cmd /c needs the whole command in one
' further pair of quotes on top of that.
command = "cmd /c """"" & python & """ -m pcmonitor >> """ & logFile & """ 2>&1"""

' 0 = hidden, False = do not wait for it to exit.
shell.Run command, 0, False
