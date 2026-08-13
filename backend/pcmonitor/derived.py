"""Derived sensors.

Computed from other readings each poll and treated as first-class sensors, so
they can carry tiles, thresholds and alert rules like anything else. Kept
generic on purpose: a returning AIO's die-to-coolant delta is the same
computation with a different second term, not a special case.

Every function returns nothing when its inputs are absent — a missing input
must never fabricate a reading.
"""

from __future__ import annotations

from .config import settings
from .models import Frame, HardwareType, Reading, SensorType, Unit

DERIVED_HARDWARE = "Derived"

# Substrings identifying the GPU *die* hotspot. Memory junction is deliberately
# NOT in this list: it is a different sensor that runs hotter than the core by
# design, so folding it in here produces a number that looks like a hotspot
# delta and silently invalidates the >20 C pad-degradation rule.
#
# Note: neither LHM nor NVML reports a die hotspot for the RTX 5080 on driver
# 596.49, so on that card this deriver correctly emits nothing.
_HOTSPOT_HINTS = ("hot spot", "hotspot")

_MEMORY_JUNCTION_HINTS = ("memory junction", "memory temp", "vram")

# Board sensors that approximate case-inlet air, for boards that label them.
# Many do not: this X870E reports "Temperature #1".."#5" with no indication of
# which is inlet, VRM or chipset, so guessing from the name is not possible and
# the coolest-sensor fallback is used instead. Set PCMON_AMBIENT_SENSOR_KEY once
# you have identified the right one.
_AMBIENT_HINTS = ("system", "ambient", "motherboard", "mainboard", "inlet")

_PACKAGE_HINTS = ("package", "tctl", "tdie", "core (tctl")


def _make(sensor: str, sensor_type: SensorType, unit: Unit, value: float) -> Reading:
    return Reading(
        hardware=DERIVED_HARDWARE,
        hardware_type=HardwareType.DERIVED,
        sensor=sensor,
        sensor_type=sensor_type,
        unit=unit,
        value=value,
        hardware_path=DERIVED_HARDWARE,
    )


def _first_matching(readings: list[Reading], hints: tuple[str, ...]) -> Reading | None:
    for hint in hints:
        for r in readings:
            if hint in r.sensor.lower() and r.value is not None:
                return r
    return None


def gpu_hotspot_delta(frame: Frame) -> list[Reading]:
    """Hotspot minus core temperature, per GPU.

    The single best early warning for thermal pad degradation. A sustained
    delta above ~20 °C means the cooler is no longer making good contact.
    """
    out: list[Reading] = []
    temps = frame.find(hardware_type=HardwareType.GPU, sensor_type=SensorType.TEMPERATURE)

    by_hardware: dict[str, list[Reading]] = {}
    for r in temps:
        by_hardware.setdefault(r.hardware, []).append(r)

    for hardware, readings in by_hardware.items():
        hotspot = _first_matching(readings, _HOTSPOT_HINTS)
        if hotspot is None:
            continue
        core = next(
            (
                r
                for r in readings
                if r is not hotspot
                and r.value is not None
                and not any(h in r.sensor.lower() for h in _HOTSPOT_HINTS)
                and "memory" not in r.sensor.lower()
            ),
            None,
        )
        if core is None or core.value is None or hotspot.value is None:
            continue
        out.append(
            _make(
                f"{hardware} Hotspot Delta",
                SensorType.TEMPERATURE,
                Unit.CELSIUS,
                round(hotspot.value - core.value, 1),
            )
        )
    return out


def gpu_memory_junction_delta(frame: Frame) -> list[Reading]:
    """Memory junction minus core temperature, per GPU.

    Tracked separately from the die hotspot because it means something
    different: this one is about VRAM cooling, and its healthy range is wider.
    On the RTX 5080 it is the only die-versus-something delta available.
    """
    out: list[Reading] = []
    temps = frame.find(hardware_type=HardwareType.GPU, sensor_type=SensorType.TEMPERATURE)

    by_hardware: dict[str, list[Reading]] = {}
    for r in temps:
        by_hardware.setdefault(r.hardware, []).append(r)

    for hardware, readings in by_hardware.items():
        junction = _first_matching(readings, _MEMORY_JUNCTION_HINTS)
        if junction is None:
            continue
        core = next(
            (
                r
                for r in readings
                if r.value is not None
                and "core" in r.sensor.lower()
                and "memory" not in r.sensor.lower()
            ),
            None,
        )
        if core is None or core.value is None or junction.value is None:
            continue
        out.append(
            _make(
                f"{hardware} Memory Junction Delta",
                SensorType.TEMPERATURE,
                Unit.CELSIUS,
                round(junction.value - core.value, 1),
            )
        )
    return out


def cpu_ambient_delta(frame: Frame) -> list[Reading]:
    """CPU package temperature above board-level ambient."""
    cpu_temps = frame.find(hardware_type=HardwareType.CPU, sensor_type=SensorType.TEMPERATURE)
    package = _first_matching(cpu_temps, _PACKAGE_HINTS)
    if package is None:
        # Fall back to the hottest CPU temperature present.
        candidates = [r for r in cpu_temps if r.value is not None]
        package = max(candidates, key=lambda r: r.value or 0) if candidates else None
    if package is None or package.value is None:
        return []

    board_temps = [
        r
        for r in frame.readings.values()
        if r.sensor_type is SensorType.TEMPERATURE
        and r.hardware_type in (HardwareType.MOTHERBOARD, HardwareType.SUPERIO)
        and r.value is not None
    ]

    override = settings.ambient_sensor_key
    if override:
        ambient = frame.readings.get(override)
        if ambient is None or ambient.value is None:
            return []
    else:
        ambient = _first_matching(board_temps, _AMBIENT_HINTS)
        if ambient is None:
            # No board labels its sensors usefully here, so take the coolest as
            # the closest thing to inlet air. This is a fallback, not a
            # measurement — set PCMON_AMBIENT_SENSOR_KEY once the right sensor
            # is identified.
            ambient = min(board_temps, key=lambda r: r.value or 0) if board_temps else None
    if ambient is None or ambient.value is None:
        return []

    return [
        _make(
            "CPU Package Over Ambient",
            SensorType.TEMPERATURE,
            Unit.CELSIUS,
            round(package.value - ambient.value, 1),
        )
    ]


def total_system_power(frame: Frame) -> list[Reading]:
    """Sum of the CPU and GPU package power rails."""
    total = 0.0
    found = False
    for r in frame.readings.values():
        if r.sensor_type is not SensorType.POWER or r.value is None:
            continue
        name = r.sensor.lower()
        if "limit" in name:
            continue
        if r.hardware_type in (HardwareType.CPU, HardwareType.GPU) and "package" in name:
            total += r.value
            found = True
    if not found:
        return []
    return [_make("Total Package Power", SensorType.POWER, Unit.WATT, round(total, 1))]


DERIVERS = (
    gpu_hotspot_delta,
    gpu_memory_junction_delta,
    cpu_ambient_delta,
    total_system_power,
)


def compute_derived(frame: Frame) -> list[Reading]:
    out: list[Reading] = []
    for deriver in DERIVERS:
        try:
            out.extend(deriver(frame))
        except Exception:  # noqa: BLE001 - a bad deriver must not lose the frame
            continue
    return out
