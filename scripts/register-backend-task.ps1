<#
.SYNOPSIS
    Register (or remove) the logon task that starts the PCMonitor backend.

.DESCRIPTION
    Written to be run by a human, from a normal PowerShell — **not elevated, and
    it will stop if you elevate it anyway.** That check is the point of the
    script rather than a nicety: the shell and the backend must never run
    elevated, and a scheduled task registered from an elevated prompt is easy to
    give Highest privileges by accident and impossible to notice afterwards.
    LibreHardwareMonitor is the one component that must be elevated, and it
    already has its own task from LHM's own *Run On Windows Startup* option.

    The task runs `scripts\start-backend.vbs`, which exists because neither
    obvious action works — read the header of that file before changing this.

.PARAMETER Remove
    Unregister the task instead of creating it.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\register-backend-task.ps1
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\register-backend-task.ps1 -Remove
#>
[CmdletBinding()]
param([switch]$Remove)

$ErrorActionPreference = "Stop"

$TaskName = "PCMonitor backend"

# The absolute whoami, never the PATH one. Git for Windows ships a POSIX
# `whoami` that answers a different question, which is how an earlier version of
# this project's elevation check came to report "not elevated" about a genuinely
# elevated process. See docs/traps.md.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error @"
This is running elevated, and it must not be.

A task registered from here can carry privileges the backend has no use for and
must not hold. Close this window, open a normal PowerShell, and run it again.
"@
    exit 1
}

$repo   = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot "start-backend.vbs"

if ($Remove) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Removed the '$TaskName' task. The backend will not start at logon."
        Write-Host "Anything already running is untouched; stop it yourself if you meant to."
    } else {
        Write-Host "No '$TaskName' task registered. Nothing to remove."
    }
    exit 0
}

if (-not (Test-Path $launcher)) {
    Write-Error "Launcher not found at $launcher — this script must stay next to it."
    exit 1
}

$python = Join-Path $repo "backend\.venv\Scripts\python.exe"
if (-not (Test-Path $python)) {
    Write-Error @"
No virtualenv interpreter at $python

The task would register happily and then fail at every logon, which is the
failure this project is least able to notice. Create the venv first.
"@
    exit 1
}

# `Limited` is the whole argument. Not Highest, not the default that inherits
# whatever registered it.
$taskPrincipal = New-ScheduledTaskPrincipal `
    -UserId $identity.Name -LogonType Interactive -RunLevel Limited

$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$launcher`""

# At logon, for this user only. Not at boot: nothing can be recorded before
# sign-in anyway, because LHM's own task is also a logon task and the CPU
# temperatures and fan tachometers come from it.
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name

# The delay is not superstition. LHM has to enumerate every chip and build its
# whole hardware tree before it answers on 8087, while the backend only has to
# bind a port, so on a shared logon trigger the backend wins the race. It
# survives that on its own — the `auto` probe retries for
# PCMON_LHM_STARTUP_WAIT (30s) before falling back — but losing the race costs a
# fabricated-source risk for no reason, and 20s of a boot nobody is watching is
# the cheapest thing here.
$trigger.Delay = "PT20S"

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -DontStopOnIdleEnd `
    -StartWhenAvailable `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

# ExecutionTimeLimit of zero means "never kill it". The default is three days,
# and a recorder silently terminated on day three is exactly the kind of gap
# this project exists to make impossible to miss.

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Write-Host "Replacing the existing '$TaskName' task."
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Principal $taskPrincipal -Settings $settings `
    -Description "Starts the PCMonitor telemetry backend at logon, unelevated." | Out-Null

$registered = Get-ScheduledTask -TaskName $TaskName
Write-Host ""
Write-Host "Registered '$TaskName'."
Write-Host "  run level : $($registered.Principal.RunLevel)   <- must read 'Limited'"
Write-Host "  user      : $($registered.Principal.UserId)"
Write-Host "  action    : wscript.exe `"$launcher`""
Write-Host "  log       : $env:LOCALAPPDATA\PCMonitor\backend.log"
Write-Host ""
Write-Host "It has not been started. Either sign out and back in, or run:"
Write-Host "  Start-ScheduledTask -TaskName '$TaskName'"
Write-Host ""
Write-Host "Then confirm it is actually recording, which the task state does not tell you:"
Write-Host "  curl http://127.0.0.1:8088/api/health"
Write-Host "'source' should read 'lhm'. If it reads 'synthetic', LHM lost the race"
Write-Host "or is not running, and nothing being recorded is this machine."
