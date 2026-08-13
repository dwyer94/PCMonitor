"""Synthetic sensor source.

Lets the whole stack — backend, frontend, alert rules — be built and tested
with no Libre Hardware Monitor, no elevation and no hardware. Sensor names
mirror what LHM reports for this machine so that switching to the real source
is not a rename exercise.

The `runaway` scenario reproduces the failure this project exists to catch: a
fan drops to 0 RPM and the CPU climbs slowly rather than spiking, which is
exactly the shape a fixed threshold notices too late.
"""

from __future__ import annotations

import math
import random
import time
from typing import Any

from ..models import HardwareType, Reading, SensorType, Unit
from .base import Source

CPU_NAME = "AMD Ryzen 7 9800X3D"
GPU_NAME = "NVIDIA GeForce RTX 5080"
BOARD_NAME = "Gigabyte X870E Aero X3D"
SUPERIO_NAME = "ITE IT8689E"
RAM_NAME = "Generic Memory"


class SyntheticSource(Source):
    name = "synthetic"

    def __init__(self, scenario: str = "load") -> None:
        self.scenario = scenario
        self.started = time.monotonic()
        self._rng = random.Random(20260808)

    def _phase(self) -> float:
        return time.monotonic() - self.started

    def _noise(self, amount: float) -> float:
        return self._rng.uniform(-amount, amount)

    async def fetch(self) -> Any:
        t = self._phase()

        if self.scenario == "idle":
            load = 3 + 2 * math.sin(t / 11)
            cpu_base, fan_ok = 42.0, True
        elif self.scenario == "runaway":
            # Fan dies at t=30s; temperature then climbs ~1 °C every 4 s.
            load = 35 + 12 * math.sin(t / 7)
            fan_ok = t < 30
            climb = max(0.0, (t - 30) / 4.0) if not fan_ok else 0.0
            cpu_base = min(48.0 + climb, 97.0)
        else:  # "load"
            load = 55 + 25 * math.sin(t / 9)
            cpu_base, fan_ok = 68.0, True

        cpu_package = cpu_base + load * 0.12 + self._noise(0.4)
        ambient = 31.0 + self._noise(0.2)
        gpu_load = max(0.0, 40 + 35 * math.sin(t / 13))
        gpu_core = 44.0 + gpu_load * 0.28 + self._noise(0.3)
        # Pad degradation shows up as a widening hotspot delta, not a hot core.
        hotspot_delta = 11.0 + (6.0 if self.scenario == "runaway" else 0.0)

        cpu_fan = 0 if not fan_ok else int(900 + load * 8 + self._noise(20))

        return {
            "scenario": self.scenario,
            "t": round(t, 2),
            "cpu": {
                "package": round(cpu_package, 1),
                "cores": [round(cpu_package - self._rng.uniform(0.5, 4.0), 1) for _ in range(8)],
                "load": round(load, 1),
                "clock": round(4700 + load * 5 + self._noise(30), 1),
                "power": round(28 + load * 1.35, 1),
                "vcore": round(1.18 + self._noise(0.02), 3),
            },
            "gpu": {
                "core": round(gpu_core, 1),
                "hotspot": round(gpu_core + hotspot_delta, 1),
                "memory_temp": round(gpu_core + 8.0, 1),
                "load": round(gpu_load, 1),
                "clock": round(2600 + gpu_load * 2, 1),
                "memory_clock": 14001.0,
                "power": round(35 + gpu_load * 3.1, 1),
                "fan": int(gpu_load * 18) if gpu_load > 25 else 0,
            },
            "board": {
                "system": round(ambient, 1),
                "vrm": round(ambient + 14 + load * 0.08, 1),
                "chipset": round(ambient + 19, 1),
                "case_fan_1": 0 if not fan_ok else int(700 + load * 4),
                "case_fan_2": int(650 + load * 3),
            },
            "memory": {
                "load": round(38 + 8 * math.sin(t / 17), 1),
                "used": round(12.1 + 2 * math.sin(t / 17), 2),
            },
        }

    def parse(self, raw: Any) -> list[Reading]:
        out: list[Reading] = []

        def add(hw, ht, sensor, st, unit, value):
            if value is None:
                return
            out.append(
                Reading(
                    hardware=hw,
                    hardware_type=ht,
                    sensor=sensor,
                    sensor_type=st,
                    unit=unit,
                    value=float(value),
                    hardware_path=hw,
                )
            )

        cpu = raw["cpu"]
        add(CPU_NAME, HardwareType.CPU, "Core (Tctl/Tdie)", SensorType.TEMPERATURE, Unit.CELSIUS, cpu["package"])
        for i, core_temp in enumerate(cpu["cores"], start=1):
            add(CPU_NAME, HardwareType.CPU, f"Core #{i}", SensorType.TEMPERATURE, Unit.CELSIUS, core_temp)
            add(CPU_NAME, HardwareType.CPU, f"Core #{i}", SensorType.CLOCK, Unit.MHZ, cpu["clock"])
        add(CPU_NAME, HardwareType.CPU, "CPU Total", SensorType.LOAD, Unit.PERCENT, cpu["load"])
        add(CPU_NAME, HardwareType.CPU, "Package", SensorType.POWER, Unit.WATT, cpu["power"])
        add(CPU_NAME, HardwareType.CPU, "Core (SVI2 TFN)", SensorType.VOLTAGE, Unit.VOLT, cpu["vcore"])

        gpu = raw["gpu"]
        add(GPU_NAME, HardwareType.GPU, "GPU Core", SensorType.TEMPERATURE, Unit.CELSIUS, gpu["core"])
        add(GPU_NAME, HardwareType.GPU, "GPU Hot Spot", SensorType.TEMPERATURE, Unit.CELSIUS, gpu["hotspot"])
        add(GPU_NAME, HardwareType.GPU, "GPU Memory Junction", SensorType.TEMPERATURE, Unit.CELSIUS, gpu["memory_temp"])
        add(GPU_NAME, HardwareType.GPU, "GPU Core", SensorType.LOAD, Unit.PERCENT, gpu["load"])
        add(GPU_NAME, HardwareType.GPU, "GPU Core", SensorType.CLOCK, Unit.MHZ, gpu["clock"])
        add(GPU_NAME, HardwareType.GPU, "GPU Memory", SensorType.CLOCK, Unit.MHZ, gpu["memory_clock"])
        add(GPU_NAME, HardwareType.GPU, "GPU Package", SensorType.POWER, Unit.WATT, gpu["power"])
        add(GPU_NAME, HardwareType.GPU, "GPU Fan", SensorType.FAN, Unit.RPM, gpu["fan"])

        board = raw["board"]
        add(BOARD_NAME, HardwareType.MOTHERBOARD, "System", SensorType.TEMPERATURE, Unit.CELSIUS, board["system"])
        add(SUPERIO_NAME, HardwareType.SUPERIO, "VRM MOS", SensorType.TEMPERATURE, Unit.CELSIUS, board["vrm"])
        add(SUPERIO_NAME, HardwareType.SUPERIO, "Chipset", SensorType.TEMPERATURE, Unit.CELSIUS, board["chipset"])
        add(SUPERIO_NAME, HardwareType.SUPERIO, "CPU Fan", SensorType.FAN, Unit.RPM, board["case_fan_1"])
        add(SUPERIO_NAME, HardwareType.SUPERIO, "System Fan #1", SensorType.FAN, Unit.RPM, board["case_fan_2"])

        mem = raw["memory"]
        add(RAM_NAME, HardwareType.MEMORY, "Memory", SensorType.LOAD, Unit.PERCENT, mem["load"])
        add(RAM_NAME, HardwareType.MEMORY, "Memory Used", SensorType.DATA, Unit.GB, mem["used"])

        return out
