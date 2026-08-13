"""Libre Hardware Monitor source.

`/data.json` is a nested tree, roughly::

    Sensor (root)
      └─ DESKTOP-NAME                      (computer)
           └─ AMD Ryzen 7 9800X3D          (hardware)
                └─ Temperatures            (category, no SensorId)
                     └─ Core (Tctl/Tdie)   (sensor, has SensorId)

Hardware can nest — a motherboard contains its SuperIO chip — so depth is not
fixed. Leaves are identified by having a ``SensorId``, and their hardware is
the nearest ancestor carrying a hardware icon, which survives that nesting.
"""

from __future__ import annotations

from typing import Any

import httpx

from ..models import HardwareType, Reading, SensorType
from ..parsing import parse_value
from .base import Source

# LHM serves ImageURL values like "images_icon/cpu.png" for hardware nodes and
# "images/transparent.png" for categories and sensors.
_ICON_TYPES: list[tuple[str, HardwareType]] = [
    ("cpu", HardwareType.CPU),
    ("nvidia", HardwareType.GPU),
    ("ati", HardwareType.GPU),
    ("amd", HardwareType.GPU),
    ("intel", HardwareType.GPU),
    ("gpu", HardwareType.GPU),
    ("mainboard", HardwareType.MOTHERBOARD),
    ("chip", HardwareType.SUPERIO),
    ("ram", HardwareType.MEMORY),
    ("memory", HardwareType.MEMORY),
    ("hdd", HardwareType.STORAGE),
    ("ssd", HardwareType.STORAGE),
    ("nic", HardwareType.NETWORK),
    ("network", HardwareType.NETWORK),
    ("power-supply", HardwareType.PSU),
    ("psu", HardwareType.PSU),
    ("fan", HardwareType.COOLER),
    ("cooler", HardwareType.COOLER),
    ("bat", HardwareType.BATTERY),
]

_NON_HARDWARE_ICONS = ("transparent", "computer")


def _icon(node: dict[str, Any]) -> str:
    return str(node.get("ImageURL") or "").lower()


def _is_hardware(node: dict[str, Any]) -> bool:
    icon = _icon(node)
    if not icon or any(tag in icon for tag in _NON_HARDWARE_ICONS):
        return False
    return any(tag in icon for tag, _ in _ICON_TYPES)


def _hardware_type(node: dict[str, Any]) -> HardwareType:
    icon = _icon(node)
    for tag, ht in _ICON_TYPES:
        if tag in icon:
            return ht
    return HardwareType.UNKNOWN


def _is_sensor(node: dict[str, Any]) -> bool:
    return bool(node.get("SensorId"))


def flatten(tree: dict[str, Any]) -> list[Reading]:
    """Recursively flatten an LHM tree into readings."""
    readings: list[Reading] = []

    def walk(node: dict[str, Any], ancestors: list[dict[str, Any]]) -> None:
        if _is_sensor(node):
            hardware_chain = [a for a in ancestors if _is_hardware(a)]
            if hardware_chain:
                hw_node = hardware_chain[-1]
            elif len(ancestors) >= 2:
                # Unrecognised icon: fall back to position. The node directly
                # above the category is the hardware.
                hw_node = ancestors[-2]
                hardware_chain = [hw_node]
            else:
                hw_node = ancestors[-1] if ancestors else node
                hardware_chain = [hw_node]

            category = ancestors[-1].get("Text", "") if ancestors else ""
            sensor_type = SensorType.parse(node.get("Type") or category)
            value, unit = parse_value(node.get("Value"))

            readings.append(
                Reading(
                    hardware=str(hw_node.get("Text", "Unknown")),
                    hardware_type=_hardware_type(hw_node),
                    sensor=str(node.get("Text", "Unknown")),
                    sensor_type=sensor_type,
                    unit=unit,
                    value=value,
                    hardware_path="/".join(str(h.get("Text", "")) for h in hardware_chain),
                )
            )
            return

        for child in node.get("Children") or ():
            if isinstance(child, dict):
                walk(child, ancestors + [node])

    walk(tree, [])
    return readings


def assess_tree(readings: list[Reading]) -> dict[str, Any]:
    """Detect the classic "LHM is not running as Administrator" symptom.

    Without elevation LHM returns a tree that looks superficially fine but is
    missing CPU package temperatures and SuperIO fan tachometers. Rendering an
    empty dashboard in that case wastes an hour of confusion, so say it plainly.
    """
    cpu_temps = [
        r for r in readings
        if r.hardware_type is HardwareType.CPU and r.sensor_type is SensorType.TEMPERATURE
    ]
    fans = [r for r in readings if r.sensor_type is SensorType.FAN]

    problems: list[str] = []
    if not cpu_temps:
        problems.append("no CPU temperature sensors")
    if not fans:
        problems.append("no fan tachometers")
    if len(readings) < 20:
        problems.append(f"only {len(readings)} sensors in the whole tree")

    return {
        "sensor_count": len(readings),
        "cpu_temp_count": len(cpu_temps),
        "fan_count": len(fans),
        "likely_not_elevated": bool(problems),
        "detail": (
            "Libre Hardware Monitor is probably not running as Administrator ("
            + ", ".join(problems)
            + "). Close it and relaunch it elevated."
        )
        if problems
        else "sensor tree looks complete",
    }


class LHMSource(Source):
    name = "lhm"

    def __init__(self, url: str, timeout: float = 2.0) -> None:
        self.url = url
        self.timeout = timeout
        self._client: httpx.AsyncClient | None = None
        self.diagnostic: dict[str, Any] | None = None

    async def open(self) -> None:
        self._client = httpx.AsyncClient(timeout=self.timeout)

    async def fetch(self) -> Any:
        if self._client is None:
            await self.open()
        assert self._client is not None
        response = await self._client.get(self.url)
        response.raise_for_status()
        return response.json()

    def parse(self, raw: Any) -> list[Reading]:
        readings = flatten(raw)
        # Assess once, on the first successful poll — the answer cannot change
        # without LHM restarting, which drops the connection anyway.
        if self.diagnostic is None:
            self.diagnostic = assess_tree(readings)
        return readings

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None
