"""Process snapshot taken when an alert fires.

The post-mortem should be able to say *what was running*, not only how hot it
got. A 94 °C package with a shader compile on it is a different story from a
94 °C package at what should have been idle, and by the time anyone reads the
event the processes are long gone.

**On adding psutil.** The GPU side needs no new dependency — NVML already gives
per-process usage. The CPU side does, and the alternatives were weighed:

* ``wmic`` is removed from recent Windows 11 builds.
* A PowerShell spawn costs 100–300 ms and returns cumulative CPU *time*, not a
  share of the last interval. Turning that into a percentage means two spawns
  and arithmetic against a moving list of processes.
* ``ctypes`` against ``EnumProcesses`` + ``GetProcessTimes`` avoids the
  dependency at the cost of a few hundred lines of Win32 that has to be exactly
  right — and if it is subtly wrong, the record it leaves behind lies.

psutil ships a prebuilt abi3 wheel (no toolchain), needs no elevation, and is
the reference implementation of this measurement. The snapshot runs only when a
rule fires, never per poll, so its cost is irrelevant. Taking the dependency.

Everything here blocks — it sleeps for the CPU sampling interval and iterates a
few hundred processes. Call it from a worker thread.
"""

from __future__ import annotations

import logging
import os
import time
from typing import Any

log = logging.getLogger("pcmonitor.alerts.processes")

try:
    import psutil
except ImportError:  # pragma: no cover - declared, but degrade rather than crash
    psutil = None  # type: ignore[assignment]

try:
    import pynvml
except ImportError:  # pragma: no cover
    pynvml = None  # type: ignore[assignment]


def _safe(fn: Any) -> Any:
    try:
        return fn()
    except Exception:  # noqa: BLE001 - NVML/psutil raise a wide variety
        return None


def cpu_processes(top: int, interval: float) -> tuple[list[dict[str, Any]], str | None]:
    """Top processes by CPU share over ``interval``.

    ``cpu_percent`` is a delta measurement: the first call on a process object
    always returns 0.0 because it has nothing to subtract from. So every process
    is primed, the interval is slept, and only then is the real figure read.
    """
    if psutil is None:
        return [], "psutil is not installed"

    procs = []
    for proc in psutil.process_iter(["pid", "name"]):
        # PID 0 is Windows' System Idle Process: the kernel's bookkeeping for
        # unused cycles, not something that was running. It reports whatever
        # share of the machine was *not* busy, so on an idle box it pins the top
        # of the list at ~1600% and pushes the process that actually mattered
        # out of a five-row snapshot.
        if proc.pid == 0:
            continue
        try:
            proc.cpu_percent(None)  # prime
            procs.append(proc)
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue

    time.sleep(interval)

    cores = os.cpu_count() or 1
    rows: list[dict[str, Any]] = []
    for proc in procs:
        try:
            percent = proc.cpu_percent(None)
            info = proc.info
            rows.append(
                {
                    "pid": info.get("pid"),
                    "name": info.get("name") or "?",
                    # psutil's convention: share of ONE core, so 16 busy threads
                    # read 1600. Normalised is the figure a human expects.
                    "cpu_percent": round(percent, 1),
                    "cpu_percent_normalised": round(percent / cores, 1),
                    "rss_mb": round(proc.memory_info().rss / 1024**2, 1),
                }
            )
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            # A process that exited between priming and reading is not an error;
            # it is the normal case on a busy machine.
            continue

    rows.sort(key=lambda r: r["cpu_percent"], reverse=True)
    return rows[:top], None


def gpu_processes(handles: list[tuple[str, Any]], top: int) -> tuple[list[dict[str, Any]], str | None]:
    """Per-process GPU usage from NVML.

    Two APIs, because they answer different questions. The running-process calls
    report VRAM held, which every GPU process has. ``nvmlDeviceGetProcessUtilization``
    reports actual SM utilisation but only over a recent sampling window, and it
    refuses outright when nothing has been sampled. Memory is the reliable
    ranking; utilisation is merged in when the driver offers it.
    """
    if pynvml is None:
        return [], "nvidia-ml-py is not installed"
    if not handles:
        return [], "no NVML devices"

    out: list[dict[str, Any]] = []
    for device_name, handle in handles:
        merged: dict[int, dict[str, Any]] = {}

        # Compute covers CUDA, Graphics covers anything drawing — a game shows
        # up only in the second. The _v3 variants supersede the originals on
        # recent drivers; whichever answers first is the one used.
        for category in ("Compute", "Graphics"):
            entries = None
            for suffix in ("_v3", ""):
                fn = getattr(pynvml, f"nvmlDeviceGet{category}RunningProcesses{suffix}", None)
                if fn is None:
                    continue
                entries = _safe(lambda f=fn: f(handle))
                if entries is not None:
                    break
            for entry in entries or []:
                pid = getattr(entry, "pid", None)
                if pid is None:
                    continue
                used = getattr(entry, "usedGpuMemory", None)
                row = merged.setdefault(
                    pid, {"pid": pid, "device": device_name, "vram_mb": None, "gpu_percent": None}
                )
                if isinstance(used, (int, float)) and row["vram_mb"] is None:
                    row["vram_mb"] = round(used / 1024**2, 1)

        util_fn = getattr(pynvml, "nvmlDeviceGetProcessUtilization", None)
        if util_fn is not None:
            since_us = int((time.time() - 10) * 1_000_000)
            for entry in _safe(lambda: util_fn(handle, since_us)) or []:
                pid = getattr(entry, "pid", None)
                sm = getattr(entry, "smUtil", None)
                if pid is None or sm is None:
                    continue
                row = merged.setdefault(
                    pid, {"pid": pid, "device": device_name, "vram_mb": None, "gpu_percent": None}
                )
                row["gpu_percent"] = float(sm)

        out.extend(merged.values())

    for row in out:
        row["name"] = _process_name(row["pid"])

    # Utilisation first where the driver gave it, VRAM as the fallback ranking.
    out.sort(key=lambda r: (r["gpu_percent"] or -1, r["vram_mb"] or -1), reverse=True)
    return out[:top], None


def _process_name(pid: int) -> str:
    if psutil is not None:
        try:
            return psutil.Process(pid).name()
        except Exception:  # noqa: BLE001
            pass
    if pynvml is not None:
        raw = _safe(lambda: pynvml.nvmlSystemGetProcessName(pid))
        if raw:
            text = raw.decode() if isinstance(raw, bytes) else str(raw)
            return os.path.basename(text)
    return "?"


def snapshot(
    top: int = 5,
    cpu_interval: float = 0.5,
    nvml_handles: list[tuple[str, Any]] | None = None,
) -> dict[str, Any]:
    """Top CPU and GPU processes right now. Blocking; run it in a thread."""
    started = time.monotonic()
    cpu, cpu_error = cpu_processes(top, cpu_interval)
    gpu, gpu_error = gpu_processes(nvml_handles or [], top)

    result: dict[str, Any] = {
        "ts": time.time(),
        "sample_seconds": round(time.monotonic() - started, 3),
        "cpu": cpu,
        "gpu": gpu,
    }
    # Errors are reported, never papered over as an empty list — "nothing was
    # running" and "we could not look" are different post-mortems.
    if cpu_error:
        result["cpu_error"] = cpu_error
    if gpu_error:
        result["gpu_error"] = gpu_error
    return result


def summarise(snap: dict[str, Any], limit: int = 3) -> str:
    """One line for the push notification body."""
    parts = []
    for row in (snap.get("cpu") or [])[:limit]:
        parts.append(f"{row['name']} {row['cpu_percent_normalised']}%")
    if parts:
        return "CPU: " + ", ".join(parts)
    return "CPU: unavailable" if snap.get("cpu_error") else "CPU: idle"
