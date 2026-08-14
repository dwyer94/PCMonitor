"""Core sensor types.

Plain dataclasses rather than pydantic models: a frame carries ~150 readings
and is rebuilt every second, so validation overhead is not worth paying on the
hot path. Pydantic is used at the API boundary only.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from enum import StrEnum


class Unit(StrEnum):
    CELSIUS = "°C"
    RPM = "RPM"
    PERCENT = "%"
    VOLT = "V"
    WATT = "W"
    AMP = "A"
    MHZ = "MHz"
    GB = "GB"
    MB = "MB"
    KBPS = "KB/s"
    MBPS = "MB/s"
    GTPS = "GT/s"
    FPS = "FPS"
    FACTOR = "x"
    UNKNOWN = ""


class HardwareType(StrEnum):
    CPU = "cpu"
    GPU = "gpu"
    MOTHERBOARD = "motherboard"
    SUPERIO = "superio"
    MEMORY = "memory"
    STORAGE = "storage"
    NETWORK = "network"
    PSU = "psu"
    COOLER = "cooler"
    BATTERY = "battery"
    DERIVED = "derived"
    UNKNOWN = "unknown"


class SensorType(StrEnum):
    TEMPERATURE = "Temperature"
    FAN = "Fan"
    LOAD = "Load"
    CLOCK = "Clock"
    POWER = "Power"
    VOLTAGE = "Voltage"
    CURRENT = "Current"
    DATA = "Data"
    SMALL_DATA = "SmallData"
    THROUGHPUT = "Throughput"
    LEVEL = "Level"
    CONTROL = "Control"
    FACTOR = "Factor"
    FREQUENCY = "Frequency"
    NOISE = "Noise"
    ENERGY = "Energy"
    UNKNOWN = "Unknown"

    @classmethod
    def parse(cls, raw: str | None) -> "SensorType":
        if not raw:
            return cls.UNKNOWN
        for member in cls:
            if member.value.lower() == raw.strip().lower():
                return member
        return cls.UNKNOWN


def sensor_key(hardware: str, sensor_type: SensorType, sensor: str) -> str:
    """Stable identity for a sensor.

    LHM's numeric ids are not stable across restarts, so config is keyed on
    names instead. The sensor *type* has to be part of the key: a CPU exposes
    both a temperature and a clock called "Core #1", and without the type
    those two collide.
    """
    return f"{hardware}|{sensor_type.value}|{sensor}"


@dataclass(slots=True)
class Reading:
    hardware: str
    hardware_type: HardwareType
    sensor: str
    sensor_type: SensorType
    unit: Unit
    value: float | None
    # Full hardware chain, e.g. "Gigabyte X870E Aero X3D/Nuvoton NCT6701D".
    # Kept separate from `hardware` so nested SuperIO chips stay attributable.
    hardware_path: str = ""

    @property
    def key(self) -> str:
        return sensor_key(self.hardware, self.sensor_type, self.sensor)


@dataclass(slots=True)
class Frame:
    """One complete sample across every source, taken at a single instant."""

    ts: float = field(default_factory=time.time)
    readings: dict[str, Reading] = field(default_factory=dict)
    #: Keys one source claimed twice in this frame, in arrival order. Never
    #: empty-checked for control flow — it exists so a loss is visible in
    #: health rather than silent.
    collisions: list[str] = field(default_factory=list)
    #: Which source last wrote each key, so a collision can be told from the
    #: deliberate cross-source override below.
    _owner: dict[str, str] = field(default_factory=dict, repr=False)

    def add(self, reading: Reading, source: str = "") -> None:
        """Store a reading, recording the key if one source displaces itself.

        A dict assignment here is last-write-wins, and for a long time that
        discarded readings without a trace: two SuperIO chips both exposed a
        ``Fan #1`` under a hardware node that flattened to the same name, and
        the surviving one read a constant 0 RPM while the fan it masked turned
        at 1100. The overwrite is still allowed — one of the two has to win, and
        refusing the frame would be worse — but it is no longer quiet.

        Only a source colliding *with itself* counts. Last-write-wins across
        sources is the mechanism NVML uses to beat LHM on GPU sensors, which is
        deliberate and documented; flagging it would bury the real signal in
        ten expected entries a second.
        """
        key = reading.key
        if self._owner.get(key, source) == source and key in self.readings:
            self.collisions.append(key)
        self._owner[key] = source
        self.readings[key] = reading

    def value(self, key: str) -> float | None:
        r = self.readings.get(key)
        return r.value if r else None

    def find(
        self,
        *,
        hardware_type: HardwareType | None = None,
        sensor_type: SensorType | None = None,
        name_contains: str | None = None,
    ) -> list[Reading]:
        needle = name_contains.lower() if name_contains else None
        out = []
        for r in self.readings.values():
            if hardware_type is not None and r.hardware_type is not hardware_type:
                continue
            if sensor_type is not None and r.sensor_type is not sensor_type:
                continue
            if needle is not None and needle not in r.sensor.lower():
                continue
            out.append(r)
        return out
