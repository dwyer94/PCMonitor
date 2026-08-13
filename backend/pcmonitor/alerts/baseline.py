"""Baseline drift.

The rule that justifies this project. A pump or a fan does not usually fail at
an instant — it degrades, and the machine gets a few degrees hotter each week
while every fixed threshold stays green. "Idle CPU package median over the last
hour is more than 8 °C above its 30-day median" catches that months before
90 °C does.

Three things make it trustworthy rather than merely clever:

* **The idle gate.** Both windows are filtered down to samples taken while the
  machine was idle. Without it a weekend of gaming lifts the recent median, the
  rule fires, and the one alert that should never cry wolf has cried wolf.
* **The windows do not overlap.** The baseline ends where the recent window
  begins. Otherwise the drift being measured is folded into the baseline it is
  measured against, and a slow climb partly hides itself.
* **Too little data is not a verdict.** Below a minimum of qualifying samples in
  each window the rule reports insufficient history and does not fire. A
  baseline nobody has established is not evidence of health.

Every call reads the disk. It runs on a timer in a worker thread, never per
poll: recomputing a 30-day median every second would be absurd, and drift that
matters takes hours to move.
"""

from __future__ import annotations

import logging
import statistics
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Sequence

from .rules import Comparison, Rule

if TYPE_CHECKING:  # pragma: no cover
    from ..storage import HistoryStore

log = logging.getLogger("pcmonitor.alerts.baseline")


@dataclass(slots=True)
class DriftResult:
    """Verdict for one baseline rule. ``ok`` False means "could not tell"."""

    ok: bool = False
    breaching: bool = False
    clearing: bool = False
    recent: float | None = None
    baseline: float | None = None
    difference: float | None = None
    recent_samples: int = 0
    baseline_samples: int = 0
    recent_total: int = 0
    baseline_total: int = 0
    reason: str | None = None
    detail: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "breaching": self.breaching,
            "recent": self.recent,
            "baseline": self.baseline,
            "difference": self.difference,
            "recent_samples": self.recent_samples,
            "baseline_samples": self.baseline_samples,
            "recent_total": self.recent_total,
            "baseline_total": self.baseline_total,
            "reason": self.reason,
            **self.detail,
        }


def _statistic(values: Sequence[float], name: str) -> float:
    if name == "mean":
        return statistics.fmean(values)
    return statistics.median(values)


def _qualifying(
    block: dict[str, Any],
    sensor_key: str,
    idle_key: str | None,
    idle_max: float,
) -> tuple[list[float], int]:
    """Samples usable for the statistic, and how many were offered.

    ``None`` in a series means the sensor was absent from that frame — not
    zero, and not something to average in. When an idle gate is in force, a
    sample also needs its idle reading present and below the threshold; an
    unreadable qualifier disqualifies the sample rather than passing it.
    """
    target = block.get("series", {}).get(sensor_key) or []
    idle = block.get("series", {}).get(idle_key) if idle_key else None

    out: list[float] = []
    for i, value in enumerate(target):
        if value is None:
            continue
        if idle is not None:
            load = idle[i] if i < len(idle) else None
            if load is None or load > idle_max:
                continue
        out.append(value)
    return out, len(target)


def evaluate_drift(
    store: "HistoryStore",
    rule: Rule,
    *,
    idle_key: str | None,
    idle_max: float,
    recent_window: float,
    baseline_window: float,
    min_samples: int,
    max_points: int = 5000,
    now: float | None = None,
) -> DriftResult:
    """Compare a recent statistic against a long one. Blocking; use a thread."""
    now = now or time.time()

    if rule.require_idle and not idle_key:
        return DriftResult(
            reason="no idle qualifier available; set PCMON_ALERT_IDLE_SENSOR_KEY"
        )

    keys = [rule.sensor_key]
    if rule.require_idle and idle_key and idle_key != rule.sensor_key:
        keys.append(idle_key)

    recent_from = now - recent_window
    baseline_from = now - baseline_window
    if baseline_from >= recent_from:
        return DriftResult(reason="baseline window must be longer than the recent window")

    try:
        recent_block = store.query_history(keys, recent_from, now, "auto", max_points)
        # Ends where the recent window starts: the drift under test must not
        # contribute to the baseline it is being compared against.
        baseline_block = store.query_history(
            keys, baseline_from, recent_from, "auto", max_points
        )
    except Exception as exc:  # noqa: BLE001 - a failed read is not a breach
        log.exception("drift query failed for %s", rule.sensor_key)
        return DriftResult(reason=f"history query failed: {type(exc).__name__}: {exc}")

    gate = idle_key if rule.require_idle else None
    recent_values, recent_total = _qualifying(recent_block, rule.sensor_key, gate, idle_max)
    baseline_values, baseline_total = _qualifying(
        baseline_block, rule.sensor_key, gate, idle_max
    )

    result = DriftResult(
        recent_samples=len(recent_values),
        baseline_samples=len(baseline_values),
        recent_total=recent_total,
        baseline_total=baseline_total,
        detail={
            "statistic": rule.statistic,
            "idle_gated": bool(gate),
            "idle_sensor": gate,
            "idle_max_load": idle_max if gate else None,
            "recent_window_seconds": recent_window,
            "baseline_window_seconds": baseline_window,
            "recent_tier": recent_block.get("tier"),
            "baseline_tier": baseline_block.get("tier"),
        },
    )

    if len(recent_values) < min_samples or len(baseline_values) < min_samples:
        qualifier = " idle" if gate else ""
        result.reason = (
            f"insufficient{qualifier} history: {len(recent_values)}/{min_samples} recent, "
            f"{len(baseline_values)}/{min_samples} baseline"
        )
        return result

    recent = _statistic(recent_values, rule.statistic)
    baseline = _statistic(baseline_values, rule.statistic)
    # Signed so that a positive difference always means "in the direction the
    # rule cares about", whichever direction that is.
    difference = recent - baseline if rule.comparison is Comparison.ABOVE else baseline - recent

    result.ok = True
    result.recent = round(recent, 2)
    result.baseline = round(baseline, 2)
    result.difference = round(difference, 2)
    result.breaching = difference > rule.delta
    # The same hysteresis band as a threshold rule, so a baseline sitting right
    # on its delta does not fire and clear on alternating passes.
    result.clearing = difference < rule.delta - rule.hysteresis
    return result


def resolve_idle_key(readings: dict[str, Any], override: str | None = None) -> str | None:
    """Find the sensor that says whether the machine is busy.

    Configurable, but discovered by default so the qualifier is not hard-coded
    to one CPU's naming. Total CPU load is the right signal: it is what
    separates "warm because it is working" from "warm for no reason", which is
    the entire distinction a drift baseline rests on.
    """
    if override:
        return override if override in readings else None

    for key in readings:
        parts = key.split("|")
        if len(parts) == 3 and parts[1] == "Load" and parts[2].lower() == "cpu total":
            return key
    for key in readings:
        parts = key.split("|")
        if len(parts) == 3 and parts[1] == "Load" and parts[2].lower().startswith("cpu"):
            return key
    return None
