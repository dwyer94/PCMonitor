"""NVIDIA GPU source via NVML, in-process.

Deliberately not `nvidia-smi`: spawning a process costs 100-200 ms and we would
be paying it 86,400 times a day. NVML is the same data through the library the
CLI itself wraps.

Every metric is fetched defensively. NVML support varies by driver version and
by card, and one unsupported field must not cost us the rest of the GPU.
"""

from __future__ import annotations

import asyncio
from typing import Any, Callable

from ..models import HardwareType, Reading, SensorType, Unit
from .base import Source

try:
    import pynvml
except ImportError:  # pragma: no cover - dependency is declared, but be graceful
    pynvml = None  # type: ignore[assignment]


def _safe(fn: Callable[[], Any]) -> Any:
    """Call an NVML getter, returning None for anything it refuses to answer."""
    try:
        return fn()
    except Exception:  # noqa: BLE001 - NVMLError subclasses vary across versions
        return None


def _decode(value: Any) -> str:
    return value.decode() if isinstance(value, bytes) else str(value)


class NVMLSource(Source):
    name = "nvml"

    def __init__(self) -> None:
        self.available = False
        self.error: str | None = None
        self._handles: list[tuple[str, Any]] = []

    async def open(self) -> None:
        if pynvml is None:
            self.error = "nvidia-ml-py is not installed"
            return
        try:
            await asyncio.to_thread(pynvml.nvmlInit)
            count = await asyncio.to_thread(pynvml.nvmlDeviceGetCount)
            for i in range(count):
                handle = await asyncio.to_thread(pynvml.nvmlDeviceGetHandleByIndex, i)
                name = _safe(lambda h=handle: _decode(pynvml.nvmlDeviceGetName(h)))
                self._handles.append((name or f"GPU {i}", handle))
            self.available = bool(self._handles)
        except Exception as exc:  # noqa: BLE001
            self.error = f"{type(exc).__name__}: {exc}"
            self.available = False

    @property
    def handles(self) -> list[tuple[str, Any]]:
        """(name, handle) per GPU, for callers that need NVML directly.

        The process snapshot needs these: per-process GPU usage comes from
        ``nvmlDeviceGetComputeRunningProcesses`` and friends, which take a
        device handle rather than anything a Reading can carry.
        """
        return list(self._handles)

    def _read_device(self, name: str, handle: Any) -> dict[str, Any]:
        """Pull every metric we can get. Runs in a worker thread."""
        util = _safe(lambda: pynvml.nvmlDeviceGetUtilizationRates(handle))
        mem = _safe(lambda: pynvml.nvmlDeviceGetMemoryInfo(handle))
        power_mw = _safe(lambda: pynvml.nvmlDeviceGetPowerUsage(handle))
        limit_mw = _safe(lambda: pynvml.nvmlDeviceGetEnforcedPowerLimit(handle))

        clocks: dict[str, Any] = {}
        for label, attr in (("core", "NVML_CLOCK_GRAPHICS"), ("memory", "NVML_CLOCK_MEM")):
            const = getattr(pynvml, attr, None)
            if const is not None:
                clocks[label] = _safe(lambda c=const: pynvml.nvmlDeviceGetClockInfo(handle, c))

        temps: dict[str, Any] = {}
        gpu_temp_const = getattr(pynvml, "NVML_TEMPERATURE_GPU", 0)
        temps["core"] = _safe(lambda: pynvml.nvmlDeviceGetTemperature(handle, gpu_temp_const))

        # Memory-junction temperature lives behind the field-value API and is
        # only present on recent drivers. LHM remains the fallback for hotspot.
        field_id = getattr(pynvml, "NVML_FI_DEV_MEMORY_TEMP", None)
        if field_id is not None:
            values = _safe(lambda: pynvml.nvmlDeviceGetFieldValues(handle, [field_id]))
            if values:
                entry = values[0]
                if getattr(entry, "nvmlReturn", 1) == 0:
                    temps["memory"] = entry.value.siVal

        return {
            "name": name,
            "temps": temps,
            "clocks": clocks,
            "fan_percent": _safe(lambda: pynvml.nvmlDeviceGetFanSpeed(handle)),
            "power_w": power_mw / 1000.0 if isinstance(power_mw, (int, float)) else None,
            "power_limit_w": limit_mw / 1000.0 if isinstance(limit_mw, (int, float)) else None,
            "util_gpu": getattr(util, "gpu", None),
            "util_memory": getattr(util, "memory", None),
            "memory_used_gb": (mem.used / 1024**3) if mem is not None else None,
            "memory_total_gb": (mem.total / 1024**3) if mem is not None else None,
        }

    async def fetch(self) -> Any:
        if not self.available:
            return {"devices": []}
        devices = await asyncio.to_thread(
            lambda: [self._read_device(name, handle) for name, handle in self._handles]
        )
        return {"devices": devices}

    def parse(self, raw: Any) -> list[Reading]:
        readings: list[Reading] = []

        def add(hardware: str, sensor: str, st: SensorType, unit: Unit, value: Any) -> None:
            if value is None:
                return
            readings.append(
                Reading(
                    hardware=hardware,
                    hardware_type=HardwareType.GPU,
                    sensor=sensor,
                    sensor_type=st,
                    unit=unit,
                    value=float(value),
                    hardware_path=hardware,
                )
            )

        for device in raw.get("devices", []):
            hw = device.get("name", "GPU")
            temps = device.get("temps") or {}
            clocks = device.get("clocks") or {}

            add(hw, "GPU Core", SensorType.TEMPERATURE, Unit.CELSIUS, temps.get("core"))
            add(hw, "GPU Memory Junction", SensorType.TEMPERATURE, Unit.CELSIUS, temps.get("memory"))
            add(hw, "GPU Core", SensorType.CLOCK, Unit.MHZ, clocks.get("core"))
            add(hw, "GPU Memory", SensorType.CLOCK, Unit.MHZ, clocks.get("memory"))
            add(hw, "GPU Fan", SensorType.CONTROL, Unit.PERCENT, device.get("fan_percent"))
            add(hw, "GPU Package", SensorType.POWER, Unit.WATT, device.get("power_w"))
            add(hw, "GPU Power Limit", SensorType.POWER, Unit.WATT, device.get("power_limit_w"))
            add(hw, "GPU Core", SensorType.LOAD, Unit.PERCENT, device.get("util_gpu"))
            add(hw, "GPU Memory Controller", SensorType.LOAD, Unit.PERCENT, device.get("util_memory"))
            add(hw, "GPU Memory Used", SensorType.SMALL_DATA, Unit.GB, device.get("memory_used_gb"))
            add(hw, "GPU Memory Total", SensorType.SMALL_DATA, Unit.GB, device.get("memory_total_gb"))

        return readings

    async def close(self) -> None:
        if pynvml is not None and self.available:
            await asyncio.to_thread(lambda: _safe(pynvml.nvmlShutdown))
            self.available = False
