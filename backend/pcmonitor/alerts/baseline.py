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
  The gate has to have *held*, not merely been true at the instant of the
  sample: load falls to idle between one poll and the next, while the die needs
  tens of seconds to follow it. A per-sample test therefore selects idle
  *instants* rather than idle *states*, and every momentary dip in a busy hour
  contributes a cooling-curve temperature to a population that is supposed to
  describe rest. Measured on this machine: in the hour that fired the drift
  alert of 2026-08-14 23:50, 45 of 3582 samples passed a per-sample gate and
  every one of them had been above the load limit within the preceding minute —
  the longest genuinely quiet stretch in that hour was five seconds. So a
  sample qualifies only once the *mean* load over the preceding ``dwell``
  seconds is under the limit, and a hole in the data restarts that clock,
  because a stretch with no readings in it is not a stretch that has been shown
  to be quiet. The mean and not every sample: see ``_qualifying``, where the
  stricter-sounding rule turns out to mute the alert entirely on this machine.
* **The windows do not overlap.** The baseline ends where the recent window
  begins. Otherwise the drift being measured is folded into the baseline it is
  measured against, and a slow climb partly hides itself.
* **Too little data is not a verdict.** Below a minimum of qualifying samples in
  each window the rule reports insufficient history and does not fire. A
  baseline nobody has established is not evidence of health. A *count* of
  samples is not enough on its own either: the count is reached within a minute
  of a cold boot, when the board — which is the reference the derived
  over-ambient sensors subtract — is still six degrees below its steady state
  while the die is at temperature in seconds. Two of this machine's false drift
  alerts fired five and a half minutes after a restart for exactly that reason.
  So the recent window must also *span* a minimum stretch of wall clock before
  it counts as a window at all.

Every call reads the disk. It runs on a timer in a worker thread, never per
poll: recomputing a 30-day median every second would be absurd, and drift that
matters takes hours to move.
"""

from __future__ import annotations

import logging
import statistics
import time
from collections import deque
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


#: How far consecutive samples may be apart before the space between them
#: counts as a hole rather than as jitter.
_GAP_FACTOR = 2.5


def format_duration(seconds: float) -> str:
    """A window length in the unit a human would have used for it.

    The windows are configurable, and shrinking them for a test turned the
    alert text into "the last 0.0h ... its 0-day median", which reads as a bug
    even when the arithmetic behind it is right.

    Lives here rather than in the engine because both modules need it and the
    engine already imports this one.
    """
    if seconds < 90:
        return f"{seconds:.0f}s"
    if seconds < 3600:
        return f"{seconds / 60:.0f}min"
    if seconds < 172800:
        text = f"{seconds / 3600:.1f}"
        return f"{text.removesuffix('.0')}h"
    return f"{seconds / 86400:.0f}-day"


def _sample_step(block: dict[str, Any], times: Sequence[float]) -> float:
    """The spacing this block actually has, in seconds.

    Measured from the timestamps rather than taken from the tier's bucket,
    because ``query_history`` strides a result that overflows its point budget
    and a strided 1-second tier is not delivered one second apart. Trusting the
    declared bucket there would read every ordinary sample as a hole.
    """
    if len(times) >= 3:
        diffs = sorted(times[i + 1] - times[i] for i in range(len(times) - 1))
        median = diffs[len(diffs) // 2]
        if median > 0:
            return median
    bucket = block.get("bucket_seconds")
    return float(bucket) if bucket else 1.0


def _qualifying(
    block: dict[str, Any],
    sensor_key: str,
    idle_key: str | None,
    idle_max: float,
    dwell: float = 0.0,
) -> tuple[list[float], int]:
    """Samples usable for the statistic, and how many were offered.

    ``None`` in a series means the sensor was absent from that frame — not
    zero, and not something to average in. When an idle gate is in force, a
    sample also needs its idle reading present and below the threshold; an
    unreadable qualifier disqualifies the sample rather than passing it.

    With a ``dwell``, the sample qualifies only if the machine has been observed
    continuously for that long *and* its mean load across the stretch was under
    the limit.

    The mean, not every individual sample. Requiring each one to be under the
    limit sounds stricter and is simply wrong: this machine's load has a median
    of 14.7% and crosses 20% on background noise every few seconds, so an
    all-samples rule finds no qualifying 120-second stretch anywhere in a day of
    genuine idle and mutes the rule permanently — measured against the real
    history, before it shipped. A one-second blip to 60% also deposits no
    meaningful heat. What the target sensor integrates is average power, so
    average load is the honest qualifier, and it still rejects the busy hours:
    the one that fired the 2026-08-14 23:50 alert has a median load of 33%.

    Three details carry the rest of the weight:

    * A missing *target* reading does not break the stretch. The load evidence
      for that instant is still good, and the machine did not become busy
      because one sensor dropped out of one frame.
    * A missing *load* reading does break it, and the stretch has to build again
      from scratch. Same asymmetry the engine applies to gates elsewhere: a
      qualifier that cannot be read has not shown the machine was at rest.
    * A hole in time breaks it too. Whatever happened during an outage was not
      observed, so it cannot be counted as quiet.

    ``dwell=0`` reduces to the old per-sample behaviour exactly, which is what
    the pure drift-arithmetic tests want; the policy lives in config, not here.
    """
    target = block.get("series", {}).get(sensor_key) or []
    idle = block.get("series", {}).get(idle_key) if idle_key else None
    times = block.get("ts") or []
    max_gap = _sample_step(block, times) * _GAP_FACTOR

    out: list[float] = []
    #: First timestamp of the current unbroken stretch of observation.
    covered_since: float | None = None
    #: (ts, load) within the trailing dwell, oldest first, with its running sum.
    trailing: deque[tuple[float, float]] = deque()
    trailing_sum = 0.0
    prev_ts: float | None = None

    for i, value in enumerate(target):
        ts = times[i] if i < len(times) else None
        if idle is None or ts is None:
            if value is not None and idle is None:
                out.append(value)
            continue

        load = idle[i] if i < len(idle) else None
        hole = prev_ts is not None and (ts - prev_ts) > max_gap
        prev_ts = ts

        if hole or load is None:
            covered_since = None
            trailing.clear()
            trailing_sum = 0.0
        if load is not None:
            if covered_since is None:
                covered_since = ts
            trailing.append((ts, load))
            trailing_sum += load
            while trailing and (ts - trailing[0][0]) > dwell:
                trailing_sum -= trailing.popleft()[1]

        if value is None or covered_since is None or not trailing:
            continue
        if (ts - covered_since) < dwell:
            continue
        if (trailing_sum / len(trailing)) > idle_max:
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
    idle_dwell: float = 0.0,
    min_recent_span: float = 0.0,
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
    dwell = idle_dwell if gate else 0.0
    # How far back the recorded history actually reaches inside the recent
    # window. Short means the machine has not been running long — not that
    # nothing is wrong, which is why it is a refusal to answer and not a verdict.
    recent_ts = recent_block.get("ts") or []
    recent_span = (now - recent_ts[0]) if recent_ts else 0.0
    recent_values, recent_total = _qualifying(
        recent_block, rule.sensor_key, gate, idle_max, dwell
    )
    baseline_values, baseline_total = _qualifying(
        baseline_block, rule.sensor_key, gate, idle_max, dwell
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
            # Recorded because the forensics that found the per-sample gate were
            # only possible at all from what the old events happened to store.
            "idle_dwell_seconds": dwell or None,
            "recent_span_seconds": round(recent_span, 1) if recent_span else None,
            "min_recent_span_seconds": min_recent_span or None,
            "recent_window_seconds": recent_window,
            "baseline_window_seconds": baseline_window,
            "recent_tier": recent_block.get("tier"),
            "baseline_tier": baseline_block.get("tier"),
        },
    )

    # Checked before the sample count, because it is the more specific answer:
    # "the machine restarted eight minutes ago" is worth saying, and a cold
    # board reaches the sample count long before it reaches its steady state.
    if min_recent_span > 0.0 and recent_span < min_recent_span:
        result.reason = (
            f"recent history reaches back only {format_duration(recent_span)} of the "
            f"{format_duration(min_recent_span)} required; too soon after a restart to compare"
        )
        return result

    if len(recent_values) < min_samples or len(baseline_values) < min_samples:
        qualifier = " idle" if gate else ""
        held = f" held {format_duration(dwell)}" if dwell else ""
        result.reason = (
            f"insufficient{qualifier}{held} history: "
            f"{len(recent_values)}/{min_samples} recent, "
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
