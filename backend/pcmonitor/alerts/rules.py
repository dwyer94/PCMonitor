"""Alert rule definitions and their persistence.

Two kinds of rule, deliberately sharing one shape:

* **Threshold** — ``above`` / ``below`` / ``equals`` against the live frame,
  sustained for a duration. Catches a failure that has already happened.
* **Baseline drift** — a rolling statistic over a recent window compared against
  a much longer one, gated on the machine being idle. Catches a failure that is
  still happening slowly, which is the one that motivated this project.

Rules are stored as JSON rather than in ``history.db``. Every SQLite write here
goes through the single history writer thread, which cannot answer a CRUD
request synchronously; and rules are human-authored configuration that changes a
handful of times a year, not telemetry. A file with an atomic replace is the
honest tool for that.

Sensor keys are full ``hardware | sensor_type | sensor`` keys. Nothing here
matches on a bare sensor name: this machine has a temperature and a clock both
called ``Core #1``.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Any, Iterable

log = logging.getLogger("pcmonitor.alerts.rules")


class RuleKind(StrEnum):
    THRESHOLD = "threshold"
    BASELINE = "baseline"


class Comparison(StrEnum):
    ABOVE = "above"
    BELOW = "below"
    EQUALS = "equals"


class Severity(StrEnum):
    INFO = "info"
    WARNING = "warning"
    CRITICAL = "critical"


@dataclass(slots=True)
class Condition:
    """A gate that must hold for its rule to be armed.

    This is the mechanism the fan rules need. Five chassis headers on this
    machine are unpopulated and the GPU runs zero-fan at idle, so a bare
    ``fan equals 0`` rule is true almost all the time and says nothing. Gated on
    ``GPU Core above 65 °C`` the same rule means "the GPU is hot and its fans
    are not turning", which is worth waking a phone for.

    A gate must sit clear of where the gating sensor idles. It is read on every
    frame with no hysteresis and no dwell, and opening it resolves whatever the
    rule has active — so a gate inside the idle band flaps, and each flap is a
    resolve push. See the threshold in ``default_rules``.
    """

    sensor_key: str
    comparison: Comparison
    value: float
    #: Band for ``equals``. 0.0 is exact, which is right for a fan at 0 RPM.
    tolerance: float = 0.0

    def satisfied(self, value: float | None) -> bool:
        """True only on positive evidence.

        An absent sensor returns False rather than None. A gate answers "does
        this rule apply right now", and a gate we cannot read has not shown
        that it does.
        """
        if value is None:
            return False
        return _compare(self.comparison, value, self.value, self.tolerance)

    def describe(self) -> str:
        if self.comparison is Comparison.EQUALS and self.tolerance:
            return f"{self.sensor_key} within {self.tolerance} of {self.value}"
        return f"{self.sensor_key} {self.comparison.value} {self.value}"


def _compare(comparison: Comparison, value: float, target: float, tolerance: float) -> bool:
    if comparison is Comparison.ABOVE:
        return value > target
    if comparison is Comparison.BELOW:
        return value < target
    return abs(value - target) <= tolerance


@dataclass(slots=True)
class Rule:
    id: str
    name: str
    kind: RuleKind
    sensor_key: str
    comparison: Comparison

    enabled: bool = True
    severity: Severity = Severity.WARNING

    # --- threshold --------------------------------------------------------
    threshold: float = 0.0
    #: Band for ``equals``; ignored by the other comparisons.
    tolerance: float = 0.0
    #: How long the breach must hold before firing. Without it, one noisy
    #: sample from a sensor that reports in whole degrees is an alert.
    for_seconds: float = 10.0

    # --- baseline ---------------------------------------------------------
    #: How far the recent statistic must sit from the long baseline, in sensor
    #: units. "Idle CPU package is more than 8 °C above its 30-day median."
    delta: float = 8.0
    statistic: str = "median"
    #: Filter both windows down to samples taken while the machine was idle.
    require_idle: bool = True

    # --- shared -----------------------------------------------------------
    #: How far back past the threshold the value must come before the alert is
    #: considered over. Without it a sensor sitting exactly on the boundary
    #: fires, clears and fires again every poll.
    hysteresis: float = 1.0
    #: Quiet period after an alert clears. Hysteresis handles jitter around the
    #: boundary; this handles a genuine excursion that keeps recurring.
    rearm_seconds: float = 300.0
    #: All must hold, or the rule is disarmed.
    when: list[Condition] = field(default_factory=list)
    #: False keeps the rule evaluating and recording events without pushing.
    notify: bool = True

    created_ts: float = field(default_factory=time.time)
    updated_ts: float = field(default_factory=time.time)

    # --- evaluation -------------------------------------------------------

    def breaches(self, value: float) -> bool:
        return _compare(self.comparison, value, self.threshold, self.tolerance)

    def clears(self, value: float) -> bool:
        """Has the value come back far enough past the threshold to be over?

        Note this is not ``not breaches(...)``. The gap between the two is the
        hysteresis band, and a value inside it holds the current state rather
        than changing it.
        """
        if self.comparison is Comparison.ABOVE:
            return value <= self.threshold - self.hysteresis
        if self.comparison is Comparison.BELOW:
            return value >= self.threshold + self.hysteresis
        return abs(value - self.threshold) > self.tolerance + self.hysteresis

    def describe(self) -> str:
        if self.kind is RuleKind.BASELINE:
            window = "idle " if self.require_idle else ""
            return (
                f"{window}{self.sensor_key} {self.statistic} is more than "
                f"{self.delta} {self.comparison.value} its long-term {self.statistic}"
            )
        if self.comparison is Comparison.EQUALS and self.tolerance:
            body = f"within {self.tolerance} of {self.threshold}"
        elif self.comparison is Comparison.EQUALS:
            body = f"equals {self.threshold}"
        else:
            body = f"{self.comparison.value} {self.threshold}"
        text = f"{self.sensor_key} {body} for {self.for_seconds:g}s"
        if self.when:
            text += " while " + " and ".join(c.describe() for c in self.when)
        return text

    # --- serialisation ----------------------------------------------------

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["kind"] = self.kind.value
        data["comparison"] = self.comparison.value
        data["severity"] = self.severity.value
        data["when"] = [
            {
                "sensor_key": c.sensor_key,
                "comparison": c.comparison.value,
                "value": c.value,
                "tolerance": c.tolerance,
            }
            for c in self.when
        ]
        data["description"] = self.describe()
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "Rule":
        known = {f for f in cls.__slots__}
        payload = {k: v for k, v in data.items() if k in known}
        payload["kind"] = RuleKind(payload.get("kind", RuleKind.THRESHOLD))
        payload["comparison"] = Comparison(payload.get("comparison", Comparison.ABOVE))
        payload["severity"] = Severity(payload.get("severity", Severity.WARNING))
        payload["when"] = [
            Condition(
                sensor_key=c["sensor_key"],
                comparison=Comparison(c.get("comparison", Comparison.ABOVE)),
                value=float(c.get("value", 0.0)),
                tolerance=float(c.get("tolerance", 0.0)),
            )
            for c in data.get("when", [])
        ]
        payload.setdefault("id", new_rule_id())
        payload.setdefault("name", payload["id"])
        payload.setdefault("sensor_key", "")
        return cls(**payload)


def new_rule_id() -> str:
    return uuid.uuid4().hex[:12]


# ---------------------------------------------------------------------------
# defaults
# ---------------------------------------------------------------------------

def default_rules() -> list[Rule]:
    """The starter set, keyed to this machine's confirmed sensor inventory.

    Every fan rule here obeys the constraint that made them necessary. Only the
    two populated chassis headers get an unconditional rule; ``Fan #3``–``#5``
    are empty headers that read 0 RPM forever and are not mentioned at all. The
    GPU fans, which idle stopped by design, are gated on the GPU being hot.
    """
    cpu_package = "AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)"
    gpu_core = "NVIDIA GeForce RTX 5080|Temperature|GPU Core"
    # 70, not 60: this CPU idles at 59-61 °C, so a 60 °C gate opens and shuts
    # every few seconds. That does not cause a false alert on its own, but each
    # crossing back down resolves whatever is active, and a resolve is a push —
    # so a gate sitting inside the idle band turns one event into an endless
    # fire/resolve pair every re-arm period. Put the gate where idle is not.
    hot_cpu = Condition(cpu_package, Comparison.ABOVE, 70.0)
    hot_gpu = Condition(gpu_core, Comparison.ABOVE, 65.0)

    def rule(**kwargs: Any) -> Rule:
        kwargs.setdefault("id", new_rule_id())
        return Rule(**kwargs)

    return [
        rule(
            name="CPU package critical",
            kind=RuleKind.THRESHOLD,
            sensor_key=cpu_package,
            comparison=Comparison.ABOVE,
            threshold=90.0,
            for_seconds=10.0,
            hysteresis=4.0,
            severity=Severity.CRITICAL,
            rearm_seconds=300.0,
        ),
        rule(
            name="CPU package sustained hot",
            kind=RuleKind.THRESHOLD,
            sensor_key=cpu_package,
            comparison=Comparison.ABOVE,
            threshold=85.0,
            for_seconds=120.0,
            hysteresis=5.0,
            severity=Severity.WARNING,
            rearm_seconds=900.0,
        ),
        rule(
            name="GPU memory junction critical",
            kind=RuleKind.THRESHOLD,
            sensor_key="NVIDIA GeForce RTX 5080|Temperature|GPU Memory Junction",
            comparison=Comparison.ABOVE,
            threshold=100.0,
            for_seconds=30.0,
            hysteresis=5.0,
            severity=Severity.CRITICAL,
        ),
        # Only the headers that actually have a fan on them. This board has two
        # SuperIO chips and eight headers between them; five read 0 RPM
        # permanently because nothing is plugged into them, and a rule on those
        # is pure noise. The chip has to be in the key: both chips number their
        # headers from #1, so a bare `Fan #1` is two different fans.
        rule(
            name="CPU-side fan stopped while hot",
            kind=RuleKind.THRESHOLD,
            sensor_key="ITE IT8696E|Fan|Fan #1",
            comparison=Comparison.EQUALS,
            threshold=0.0,
            for_seconds=15.0,
            hysteresis=100.0,
            severity=Severity.CRITICAL,
            when=[hot_cpu],
        ),
        rule(
            name="Second chassis fan stopped while hot",
            kind=RuleKind.THRESHOLD,
            sensor_key="ITE IT8696E|Fan|Fan #2",
            comparison=Comparison.EQUALS,
            threshold=0.0,
            for_seconds=15.0,
            hysteresis=100.0,
            severity=Severity.CRITICAL,
            when=[hot_cpu],
        ),
        # The GPU idles fan-stopped on purpose, so this is meaningless without
        # the temperature gate.
        rule(
            name="GPU fans stopped while hot",
            kind=RuleKind.THRESHOLD,
            sensor_key="NVIDIA GeForce RTX 5080|Fan|GPU Fan 1",
            comparison=Comparison.EQUALS,
            threshold=0.0,
            for_seconds=30.0,
            hysteresis=100.0,
            severity=Severity.CRITICAL,
            when=[hot_gpu],
        ),
        # The rule this project exists for. A fixed threshold catches a dying
        # cooler once it is already dangerous; this catches it while it is only
        # slightly wrong.
        rule(
            name="Idle CPU temperature drifting up",
            kind=RuleKind.BASELINE,
            sensor_key=cpu_package,
            comparison=Comparison.ABOVE,
            delta=8.0,
            hysteresis=2.0,
            severity=Severity.WARNING,
            rearm_seconds=6 * 3600.0,
        ),
        # Normalised for room temperature, so a hot summer does not read as a
        # failing cooler.
        rule(
            name="Idle CPU-over-ambient drifting up",
            kind=RuleKind.BASELINE,
            sensor_key="Derived|Temperature|CPU Package Over Ambient",
            comparison=Comparison.ABOVE,
            delta=6.0,
            hysteresis=2.0,
            severity=Severity.WARNING,
            rearm_seconds=6 * 3600.0,
        ),
        # Pad degradation on the card. The die hotspot sensor does not exist on
        # this RTX 5080, so memory junction is the only delta available — and
        # drift in it is meaningful even though its absolute range is wider.
        rule(
            name="GPU memory junction delta drifting up",
            kind=RuleKind.BASELINE,
            sensor_key="Derived|Temperature|NVIDIA GeForce RTX 5080 Memory Junction Delta",
            comparison=Comparison.ABOVE,
            delta=5.0,
            hysteresis=1.5,
            severity=Severity.WARNING,
            rearm_seconds=6 * 3600.0,
        ),
    ]


# ---------------------------------------------------------------------------
# persistence
# ---------------------------------------------------------------------------

class RuleStore:
    """Rules on disk, guarded by a lock and replaced atomically.

    CRUD arrives on the event loop and evaluation reads on the event loop, so
    contention is nil; the lock exists because the file write is not atomic
    against a concurrent reader without it.
    """

    def __init__(self, path: Path, seed_defaults: bool = True) -> None:
        self.path = Path(path)
        self.seed_defaults = seed_defaults
        self._lock = threading.Lock()
        self._rules: dict[str, Rule] = {}
        self.load_error: str | None = None

    # --- io ---------------------------------------------------------------

    def load(self) -> None:
        with self._lock:
            if not self.path.exists():
                if self.seed_defaults:
                    self._rules = {r.id: r for r in default_rules()}
                    self._write_unlocked()
                    log.info("seeded %d default alert rules -> %s", len(self._rules), self.path)
                return
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                # A corrupt rule file must not take the backend down, but it
                # must not silently mean "no alerting" either.
                self.load_error = f"{type(exc).__name__}: {exc}"
                log.error("could not read %s: %s", self.path, exc)
                return
            rules: dict[str, Rule] = {}
            for item in raw.get("rules", []):
                try:
                    rule = Rule.from_dict(item)
                except Exception as exc:  # noqa: BLE001 - skip one bad rule, keep the rest
                    log.error("skipping unreadable rule %r: %s", item.get("id"), exc)
                    continue
                rules[rule.id] = rule
            self._rules = rules
            log.info("loaded %d alert rules from %s", len(rules), self.path)

    def _write_unlocked(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": 1,
            "updated_ts": time.time(),
            "rules": [r.to_dict() for r in self._rules.values()],
        }
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)

    # --- access -----------------------------------------------------------

    def all(self) -> list[Rule]:
        with self._lock:
            return list(self._rules.values())

    def enabled(self, kind: RuleKind | None = None) -> list[Rule]:
        return [
            r
            for r in self.all()
            if r.enabled and (kind is None or r.kind is kind)
        ]

    def get(self, rule_id: str) -> Rule | None:
        with self._lock:
            return self._rules.get(rule_id)

    def add(self, rule: Rule) -> Rule:
        with self._lock:
            self._rules[rule.id] = rule
            self._write_unlocked()
        return rule

    def replace(self, rule: Rule) -> Rule:
        rule.updated_ts = time.time()
        return self.add(rule)

    def delete(self, rule_id: str) -> bool:
        with self._lock:
            if rule_id not in self._rules:
                return False
            del self._rules[rule_id]
            self._write_unlocked()
        return True

    def sensor_keys(self) -> set[str]:
        """Every key any rule reads, targets and gates alike."""
        keys: set[str] = set()
        for rule in self.all():
            keys.add(rule.sensor_key)
            keys.update(c.sensor_key for c in rule.when)
        return keys

    def load_from(self, rules: Iterable[Rule]) -> None:
        """Replace the whole set in memory. Used by tests."""
        with self._lock:
            self._rules = {r.id: r for r in rules}
