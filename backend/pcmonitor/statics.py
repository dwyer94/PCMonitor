"""Static sensor detection.

About 30 of this machine's 242 sensors are not telemetry at all — they are
configuration constants the chip reports alongside its live readings:
``Thermal Sensor High Limit``, ``Critical Temperature``, ``Temperature Sensor
Resolution``. Storing 86,400 identical samples a day of each is pure waste, and
listing them in the sensor picker buries the sensors that actually move.

A sensor is called static once it has been observed ``min_samples`` times
without its value ever changing. Two rules keep that from lying:

* **The classification is provisional forever.** Observation does not stop when
  a sensor is declared static. The first differing value flips it back to
  dynamic permanently, and does so *before* the frame carrying that value is
  written, so the transition sample itself lands in history. This matters more
  than it sounds: the GPU runs zero-fan at idle, so ``GPU Fan`` reads a
  perfectly constant 0 RPM for hours and will absolutely be classified static
  before the first game launches.
* **Absent is not constant.** A reading of ``None`` advances nothing. A sensor
  that vanishes for an hour has not thereby proven itself unchanging.

The counters are persisted, so classification survives a restart rather than
starting the clock again on every launch.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable

from .models import Frame


@dataclass(slots=True)
class SensorStat:
    key: str
    hardware: str = ""
    sensor: str = ""
    sensor_type: str = ""
    unit: str = ""
    samples: int = 0
    first_value: float | None = None
    min_value: float | None = None
    max_value: float | None = None
    #: Once true, always true. A sensor that has moved is telemetry forever.
    changed: bool = False
    first_seen: float | None = None
    last_seen: float | None = None
    #: Set when the row has been modified since it was last persisted.
    dirty: bool = True

    def is_static(self, min_samples: int) -> bool:
        return not self.changed and self.samples >= min_samples

    @property
    def constant_value(self) -> float | None:
        return None if self.changed else self.first_value


class StaticRegistry:
    """Tracks per-sensor variation and maintains the static key set."""

    def __init__(self, min_samples: int = 1800, enabled: bool = True) -> None:
        self.min_samples = min_samples
        self.enabled = enabled
        self.stats: dict[str, SensorStat] = {}
        self._static: frozenset[str] = frozenset()

    # --- state ------------------------------------------------------------

    @property
    def static_keys(self) -> frozenset[str]:
        """The current static set.

        Rebound atomically, never mutated in place, so other threads may read
        this without a lock.
        """
        return self._static

    def constant_values(self) -> dict[str, float]:
        return {
            key: stat.first_value
            for key, stat in self.stats.items()
            if key in self._static and stat.first_value is not None
        }

    # --- observation ------------------------------------------------------

    def observe(self, frame: Frame) -> bool:
        """Fold one frame into the statistics.

        Returns True when the static set changed, which tells the store its
        packed layout needs rebuilding before this frame is written.
        """
        if not self.enabled:
            return False

        ts = frame.ts
        promoted: list[str] = []
        demoted: list[str] = []

        for key, reading in frame.readings.items():
            value = reading.value
            if value is None:
                # Absent is not evidence of constancy — see the module docstring.
                continue

            stat = self.stats.get(key)
            if stat is None:
                stat = SensorStat(
                    key=key,
                    hardware=reading.hardware,
                    sensor=reading.sensor,
                    sensor_type=reading.sensor_type.value,
                    unit=reading.unit.value,
                    first_value=value,
                    min_value=value,
                    max_value=value,
                    first_seen=ts,
                )
                self.stats[key] = stat

            was_static = not stat.changed and stat.samples >= self.min_samples

            stat.samples += 1
            stat.last_seen = ts
            stat.dirty = True
            if stat.min_value is None or value < stat.min_value:
                stat.min_value = value
            if stat.max_value is None or value > stat.max_value:
                stat.max_value = value

            if not stat.changed and stat.first_value is not None and value != stat.first_value:
                stat.changed = True
                if was_static:
                    demoted.append(key)
                continue

            if not was_static and stat.is_static(self.min_samples):
                promoted.append(key)

        if not promoted and not demoted:
            return False

        self._static = (self._static | set(promoted)) - set(demoted)
        return True

    # --- persistence ------------------------------------------------------

    def load(self, rows: Iterable[dict[str, Any]]) -> None:
        """Restore counters saved by a previous run."""
        for row in rows:
            stat = SensorStat(
                key=row["key"],
                hardware=row["hardware"] or "",
                sensor=row["sensor"] or "",
                sensor_type=row["sensor_type"] or "",
                unit=row["unit"] or "",
                samples=row["samples"] or 0,
                first_value=row["first_value"],
                min_value=row["min_value"],
                max_value=row["max_value"],
                changed=bool(row["changed"]),
                first_seen=row["first_seen"],
                last_seen=row["last_seen"],
                dirty=False,
            )
            self.stats[stat.key] = stat
        self._static = frozenset(
            key for key, stat in self.stats.items() if stat.is_static(self.min_samples)
        )

    def take_dirty(self) -> list[SensorStat]:
        """Return the stats changed since the last call and clear their flag."""
        out = [stat for stat in self.stats.values() if stat.dirty]
        for stat in out:
            stat.dirty = False
        return out

    def describe(self, key: str) -> dict[str, Any] | None:
        stat = self.stats.get(key)
        if stat is None:
            return None
        return {
            "key": stat.key,
            "hardware": stat.hardware,
            "sensor": stat.sensor,
            "sensor_type": stat.sensor_type,
            "unit": stat.unit,
            "samples": stat.samples,
            "static": key in self._static,
            "constant_value": stat.constant_value if key in self._static else None,
            "min_value": stat.min_value,
            "max_value": stat.max_value,
            "first_seen": stat.first_seen,
            "last_seen": stat.last_seen,
        }
