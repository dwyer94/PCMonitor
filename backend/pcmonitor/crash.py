"""Gap and crash detection.

A hole in the history is not self-explaining. The machine may have rebooted
cleanly, lost power mid-frame, or simply had the backend stopped for a minute
while something was rebuilt. Those look identical in the frames table and mean
very different things, so the difference is worked out at startup and written
down as an event rather than left for a human to infer from a blank stretch of
chart.

Two Windows facts are consulted, both readable **without elevation** (the
backend deliberately does not run elevated; only LHM does):

* ``Win32_OperatingSystem.LastBootUpTime`` — when the machine came up.
* The System event log — ``Kernel-Power`` ID **41**, the unclean-shutdown
  marker, corroborated by ``EventLog`` ID **6008** and countered by ID **1074**,
  which records a shutdown a process or user actually asked for.

**The timing subtlety that makes or breaks this:** event 41 is not written when
the machine dies — it cannot be, the machine is dying. It is written by the
*next* boot to report that the previous shutdown was unexpected. Its timestamp
therefore sits a few seconds *after* ``LastBootUpTime``, not inside the gap. On
this machine, boot at 19:07:37 produced a 41 at 19:07:42. Searching the gap
interval for it finds nothing and reports every crash as clean, so the search
window is anchored to the boot instead.

``BugcheckCode`` separates a bugcheck (BSOD, non-zero) from a power loss or
hard reset (zero), which is worth knowing in a post-mortem and costs one extra
field to carry.
"""

from __future__ import annotations

import json
import logging
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

log = logging.getLogger("pcmonitor.crash")

#: Kernel-Power 41 is written by the boot that follows the unclean shutdown, so
#: it is looked for in a window around the boot rather than inside the gap.
BOOT_WINDOW_BEFORE = 120.0
BOOT_WINDOW_AFTER = 900.0

UNCLEAN_IDS = (41, 6008)
CLEAN_IDS = (1074,)

_PS_SCRIPT = r"""
$ErrorActionPreference = 'SilentlyContinue'
$out = [ordered]@{ boot = $null; events = @(); log_ok = $false }
try {
  $out.boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')
} catch { }
try {
  $since = [DateTime]::UtcNow.AddSeconds(-__LOOKBACK__)
  $evts = Get-WinEvent -FilterHashtable @{LogName='System'; Id=41,1074,6008; StartTime=$since} -MaxEvents 200
  $out.events = @($evts | ForEach-Object {
    $d = @{}
    try { ([xml]$_.ToXml()).Event.EventData.Data | ForEach-Object { $d[$_.Name] = $_.'#text' } } catch { }
    [ordered]@{
      id = $_.Id
      time = $_.TimeCreated.ToUniversalTime().ToString('o')
      provider = $_.ProviderName
      bugcheck = $d['BugcheckCode']
      power_button = $d['PowerButtonTimestamp']
    }
  })
  $out.log_ok = $true
} catch { }
$out | ConvertTo-Json -Depth 4 -Compress
"""


@dataclass(slots=True)
class PowerEvent:
    id: int
    ts: float
    provider: str = ""
    bugcheck: int | None = None
    power_button: int | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "ts": self.ts,
            "provider": self.provider,
            "bugcheck": self.bugcheck,
            "power_button": self.power_button,
        }


@dataclass(slots=True)
class SystemFacts:
    boot_ts: float | None = None
    boot_method: str = "unavailable"
    #: None means the log could not be read at all, which is not the same as
    #: "there were no events" and must never be reported as a clean shutdown.
    events: list[PowerEvent] | None = None
    error: str | None = None


def _parse_iso(text: str | None) -> float | None:
    """Parse PowerShell's round-trip ('o') format to a POSIX timestamp.

    ``fromisoformat`` rejects the 7-digit fractional second .NET emits, so the
    fraction is trimmed to microseconds first.
    """
    if not text:
        return None
    cleaned = re.sub(r"(\.\d{6})\d+", r"\1", text.strip())
    cleaned = cleaned.replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(cleaned)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _powershell() -> str | None:
    for exe in ("powershell.exe", "pwsh.exe", "pwsh"):
        found = shutil.which(exe)
        if found:
            return found
    return None


def _tick_count_boot() -> float | None:
    """Fallback boot time from ``GetTickCount64``.

    Less trustworthy than the CIM value because it does not advance while the
    machine is asleep, which biases the derived boot time later than it really
    was. Good enough to tell "rebooted" from "did not reboot" when WMI is
    unavailable, and it is used only for that.
    """
    try:
        import ctypes
        import time

        ms = ctypes.windll.kernel32.GetTickCount64()  # type: ignore[attr-defined]
        return time.time() - (ms / 1000.0)
    except Exception:  # noqa: BLE001 - non-Windows, or no kernel32
        return None


def collect_system_facts(lookback_seconds: float = 30 * 86400, timeout: float = 30.0) -> SystemFacts:
    """One PowerShell spawn for both the boot time and the power events.

    Called once at startup, so a ~1s process spawn is acceptable; doing it per
    query would not be.
    """
    facts = SystemFacts()

    exe = _powershell()
    if exe is None:
        facts.error = "no PowerShell interpreter found"
        facts.boot_ts = _tick_count_boot()
        facts.boot_method = "tick_count" if facts.boot_ts else "unavailable"
        return facts

    script = _PS_SCRIPT.replace("__LOOKBACK__", str(int(lookback_seconds)))
    try:
        proc = subprocess.run(
            [exe, "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception as exc:  # noqa: BLE001
        facts.error = f"{type(exc).__name__}: {exc}"
        facts.boot_ts = _tick_count_boot()
        facts.boot_method = "tick_count" if facts.boot_ts else "unavailable"
        return facts

    payload: dict[str, Any] | None = None
    text = (proc.stdout or "").strip()
    if text:
        try:
            payload = json.loads(text)
        except json.JSONDecodeError as exc:
            facts.error = f"could not parse PowerShell output: {exc}"

    if payload is None:
        facts.error = facts.error or (proc.stderr or "").strip() or "empty PowerShell output"
        facts.boot_ts = _tick_count_boot()
        facts.boot_method = "tick_count" if facts.boot_ts else "unavailable"
        return facts

    facts.boot_ts = _parse_iso(payload.get("boot"))
    facts.boot_method = "cim"
    if facts.boot_ts is None:
        facts.boot_ts = _tick_count_boot()
        facts.boot_method = "tick_count" if facts.boot_ts else "unavailable"

    if payload.get("log_ok"):
        raw_events = payload.get("events") or []
        # ConvertTo-Json collapses a single-element array to an object.
        if isinstance(raw_events, dict):
            raw_events = [raw_events]
        events: list[PowerEvent] = []
        for item in raw_events:
            ts = _parse_iso(item.get("time"))
            if ts is None:
                continue
            events.append(
                PowerEvent(
                    id=int(item.get("id") or 0),
                    ts=ts,
                    provider=str(item.get("provider") or ""),
                    bugcheck=_as_int(item.get("bugcheck")),
                    power_button=_as_int(item.get("power_button")),
                )
            )
        events.sort(key=lambda e: e.ts)
        facts.events = events
    else:
        facts.error = facts.error or "System event log could not be read"

    return facts


def _as_int(value: Any) -> int | None:
    if value is None or value == "":
        return None
    try:
        text = str(value).strip()
        return int(text, 16) if text.lower().startswith("0x") else int(text)
    except (TypeError, ValueError):
        return None


@dataclass(slots=True)
class GapVerdict:
    #: "dirty" | "clean" | "process" | "unknown"
    subtype: str
    severity: str
    message: str
    detail: dict[str, Any] = field(default_factory=dict)


def classify_gap(
    last_frame_ts: float,
    resume_ts: float,
    facts: SystemFacts,
) -> GapVerdict:
    """Decide what a hole between ``last_frame_ts`` and ``resume_ts`` means."""
    duration = max(0.0, resume_ts - last_frame_ts)
    detail: dict[str, Any] = {
        "gap_seconds": round(duration, 3),
        "last_frame_ts": last_frame_ts,
        "resume_ts": resume_ts,
        "boot_ts": facts.boot_ts,
        "boot_method": facts.boot_method,
    }

    boot_ts = facts.boot_ts

    if boot_ts is None:
        detail["reason"] = "system boot time unavailable"
        return GapVerdict(
            "unknown",
            "warning",
            f"{_dur(duration)} gap in history; could not determine whether the machine rebooted",
            detail,
        )

    if boot_ts <= last_frame_ts:
        # The machine never went down — only this process did.
        detail["reason"] = "no reboot; system was up across the gap"
        return GapVerdict(
            "process",
            "info",
            f"{_dur(duration)} gap while the machine stayed up — backend was not recording",
            detail,
        )

    detail["rebooted"] = True

    if facts.events is None:
        detail["reason"] = "event log unreadable"
        return GapVerdict(
            "unknown",
            "warning",
            f"{_dur(duration)} gap across a reboot; the event log could not be read to "
            "tell a crash from a clean restart",
            detail,
        )

    # Event 41 is stamped by the boot that follows the bad shutdown, so it is
    # matched against the boot rather than against the gap interval.
    lo = boot_ts - BOOT_WINDOW_BEFORE
    hi = boot_ts + BOOT_WINDOW_AFTER
    unclean = [e for e in facts.events if e.id in UNCLEAN_IDS and lo <= e.ts <= hi]
    clean = [e for e in facts.events if e.id in CLEAN_IDS and last_frame_ts - 60 <= e.ts <= boot_ts]

    if unclean:
        detail["events"] = [e.to_dict() for e in unclean]
        bugchecks = [e.bugcheck for e in unclean if e.bugcheck]
        if bugchecks:
            detail["cause"] = "bugcheck"
            detail["bugcheck_code"] = bugchecks[0]
            cause = f"bugcheck 0x{bugchecks[0]:X}"
        else:
            # No bugcheck code means the kernel never got to write one: power
            # loss, a hard reset, or a hang deep enough to need the button.
            detail["cause"] = "power_loss_or_hard_reset"
            cause = "power loss or hard reset, no bugcheck recorded"
        return GapVerdict(
            "dirty",
            "critical",
            f"Unclean shutdown — {_dur(duration)} of history missing ({cause})",
            detail,
        )

    if clean:
        detail["events"] = [e.to_dict() for e in clean]
        detail["reason"] = "shutdown initiated (event 1074)"
        return GapVerdict(
            "clean",
            "info",
            f"Clean restart — {_dur(duration)} gap in history",
            detail,
        )

    detail["reason"] = "rebooted, but neither an unclean-shutdown nor a shutdown-initiated event was found"
    return GapVerdict(
        "unknown",
        "warning",
        f"{_dur(duration)} gap across a reboot of undetermined cause",
        detail,
    )


def _dur(seconds: float) -> str:
    seconds = int(seconds)
    if seconds < 90:
        return f"{seconds}s"
    if seconds < 5400:
        return f"{seconds // 60}m"
    if seconds < 172800:
        return f"{seconds / 3600:.1f}h"
    return f"{seconds / 86400:.1f}d"
