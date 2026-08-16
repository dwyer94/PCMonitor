"""Alert engine tests.

Run directly, no pytest:  .venv/Scripts/python.exe tests/test_alerts.py

The properties under test are the ones that decide whether this thing is an
alarm or a nuisance. An alert system that cries wolf gets muted, and a muted
alert system is worse than none at all — so most of what follows is about *not*
firing: not on an absent reading, not on a sensor resting on its threshold, not
on the eight fans that legitimately read 0 RPM, and not on a baseline nobody has
established yet.

Frames are driven through the engine synchronously with a fabricated clock, so
a "ten second sustained breach" costs no wall time and never races.
"""

from __future__ import annotations

import asyncio
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pcmonitor.alerts import (  # noqa: E402
    AlertEngine,
    Comparison,
    Condition,
    Rule,
    RuleKind,
    RuleStore,
    Severity,
    default_rules,
    evaluate_drift,
    resolve_idle_key,
)
from pcmonitor.hub import Hub, Subscriber  # noqa: E402
from pcmonitor.models import (  # noqa: E402
    Frame,
    HardwareType,
    Reading,
    SensorType,
    Unit,
)
from pcmonitor.statics import StaticRegistry  # noqa: E402
from pcmonitor.storage import HistoryStore  # noqa: E402

CPU_KEY = "AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)"
LOAD_KEY = "AMD Ryzen 7 9800X3D|Load|CPU Total"
FAN_KEY = "ITE IT8696E|Fan|Fan #1"
GPU_KEY = "NVIDIA GeForce RTX 5080|Temperature|GPU Core"


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

def reading(key: str, value: float | None, unit: Unit = Unit.CELSIUS) -> Reading:
    hardware, sensor_type, sensor = key.split("|")
    return Reading(
        hardware=hardware,
        hardware_type=HardwareType.CPU,
        sensor=sensor,
        sensor_type=SensorType.parse(sensor_type),
        unit=unit,
        value=value,
    )


def frame_at(ts: float, values: dict[str, float | None], skip_none: bool = False) -> Frame:
    """A frame. ``skip_none`` omits the sensor entirely rather than reporting None.

    Both are real: LHM drops a sensor from the tree (omitted) and LHM reports a
    blank value for one it still lists (present, None). Neither is zero.
    """
    frame = Frame(ts=ts)
    for key, value in values.items():
        if value is None and skip_none:
            continue
        unit = Unit.RPM if "|Fan|" in key else (Unit.PERCENT if "|Load|" in key else Unit.CELSIUS)
        frame.add(reading(key, value, unit))
    return frame


def engine_with(*rules: Rule, **kwargs) -> AlertEngine:
    store = RuleStore(Path("unused.json"), seed_defaults=False)
    store.load_from(rules)
    kwargs.setdefault("process_snapshot", False)
    return AlertEngine(store, **kwargs)


def rule(**kwargs) -> Rule:
    kwargs.setdefault("id", "r1")
    kwargs.setdefault("name", "test rule")
    kwargs.setdefault("kind", RuleKind.THRESHOLD)
    kwargs.setdefault("sensor_key", CPU_KEY)
    kwargs.setdefault("comparison", Comparison.ABOVE)
    return Rule(**kwargs)


def feed(engine: AlertEngine, key: str, series: list[float | None], start: float = 1000.0,
         extra: dict[str, float] | None = None, step: float = 1.0) -> None:
    """Push one value per second through the engine on a fabricated clock."""
    for i, value in enumerate(series):
        values: dict[str, float | None] = {key: value}
        if extra:
            values.update(extra)
        engine.on_frame(frame_at(start + i * step, values))


class TempStore:
    """A HistoryStore on a throwaway directory, driven without its thread.

    Static detection is pushed out of reach by default. These fixtures write
    hundreds of frames of a deliberately flat idle load, which the real
    classifier would rightly call constant and drop from the packed layout —
    interesting behaviour, but not what a drift test is measuring. The rules
    that *are* about static sensors set the threshold themselves.

    The gap threshold is raised for the same reason: the fixtures write two
    disjoint time ranges on purpose, and that is not a stall.
    """

    def __init__(self, **kwargs):
        self.dir = Path(tempfile.mkdtemp(prefix="pcmon-alert-"))
        kwargs.setdefault("crash_detection", False)
        kwargs.setdefault("maintenance_interval", 1e9)
        kwargs.setdefault("statics", StaticRegistry(min_samples=10**9))
        kwargs.setdefault("gap_threshold", 1e9)
        self.store = HistoryStore(self.dir / "history.db", **kwargs)

    def __enter__(self) -> HistoryStore:
        store = self.store
        store._conn = store._connect(writer=True)
        store._conn.executescript(
            __import__("pcmonitor.storage", fromlist=["SCHEMA"]).SCHEMA
        )
        store._load_statics()
        store._restore_layout()
        return store

    def __exit__(self, *exc) -> None:
        conn = self.store._conn
        if conn is not None:
            if conn.in_transaction:
                conn.execute("COMMIT")
            conn.close()
            self.store._conn = None
        shutil.rmtree(self.dir, ignore_errors=True)


def drain_queue(store: HistoryStore) -> None:
    """Run everything the poll loop enqueued, as the writer thread would."""
    while not store._queue.empty():
        store._handle(store._queue.get_nowait())
    store._commit()


# --------------------------------------------------------------------------
# threshold: sustained duration
# --------------------------------------------------------------------------

def test_threshold_waits_for_the_sustained_duration():
    engine = engine_with(rule(threshold=90.0, for_seconds=10.0))
    # Nine seconds over the line is nine samples, and the tenth is the one that
    # completes the duration.
    feed(engine, CPU_KEY, [95.0] * 9)
    assert engine.state_for("r1")["status"] == "pending", engine.state_for("r1")
    assert engine.state_for("r1")["fires"] == 0

    feed(engine, CPU_KEY, [95.0] * 2, start=1009.0)
    assert engine.state_for("r1")["status"] == "active"
    assert engine.state_for("r1")["fires"] == 1


def test_a_single_spike_never_fires():
    engine = engine_with(rule(threshold=90.0, for_seconds=10.0))
    feed(engine, CPU_KEY, [70.0, 70.0, 99.0, 70.0, 70.0])
    state = engine.state_for("r1")
    assert state["fires"] == 0, state
    assert state["status"] == "idle"


def test_breach_must_be_continuous():
    """A breach broken by one good sample restarts the clock, not resumes it."""
    engine = engine_with(rule(threshold=90.0, for_seconds=5.0))
    feed(engine, CPU_KEY, [95.0, 95.0, 95.0, 95.0, 70.0, 95.0, 95.0])
    assert engine.state_for("r1")["fires"] == 0, engine.state_for("r1")


# --------------------------------------------------------------------------
# threshold: hysteresis and re-arm
# --------------------------------------------------------------------------

def test_a_sensor_on_the_boundary_does_not_spam():
    """The exact failure this guards against: a value oscillating over the line.

    Without hysteresis this fires, clears and re-fires on every alternating
    sample. With a 4-degree band, 89.9 is inside the band and holds the alert
    rather than ending it.
    """
    engine = engine_with(rule(threshold=90.0, for_seconds=2.0, hysteresis=4.0))
    feed(engine, CPU_KEY, [90.5] * 3)
    assert engine.state_for("r1")["status"] == "active"

    series = [89.9, 90.4, 89.8, 90.6, 89.7, 90.2] * 5
    feed(engine, CPU_KEY, series, start=1100.0)
    state = engine.state_for("r1")
    assert state["fires"] == 1, f"fired {state['fires']} times, expected 1"
    assert state["status"] == "active"


def test_leaving_the_hysteresis_band_resolves():
    engine = engine_with(rule(threshold=90.0, for_seconds=2.0, hysteresis=4.0))
    feed(engine, CPU_KEY, [95.0] * 3)
    assert engine.state_for("r1")["status"] == "active"
    feed(engine, CPU_KEY, [85.9], start=1100.0)
    assert engine.state_for("r1")["status"] == "cooldown"


def test_rearm_delay_suppresses_an_immediate_refire():
    engine = engine_with(
        rule(threshold=90.0, for_seconds=1.0, hysteresis=2.0, rearm_seconds=300.0)
    )
    feed(engine, CPU_KEY, [95.0, 95.0])
    assert engine.state_for("r1")["fires"] == 1
    feed(engine, CPU_KEY, [80.0], start=1010.0)
    assert engine.state_for("r1")["status"] == "cooldown"

    # Straight back into breach, well inside the re-arm window.
    feed(engine, CPU_KEY, [95.0] * 30, start=1020.0)
    state = engine.state_for("r1")
    assert state["fires"] == 1, f"re-fired inside the re-arm delay ({state['fires']})"
    assert state["suppressed"] == 30, state["suppressed"]

    # And fires again once the delay has genuinely elapsed.
    feed(engine, CPU_KEY, [95.0, 95.0], start=1400.0)
    assert engine.state_for("r1")["fires"] == 2


# --------------------------------------------------------------------------
# threshold: absence is not a breach
# --------------------------------------------------------------------------

def test_a_missing_reading_is_not_a_below_breach():
    """The trap a `below` rule walks into: None must not read as 0.

    A rule watching for a fan dropping below 300 RPM would otherwise fire every
    time LHM omitted that sensor for a poll.
    """
    engine = engine_with(
        rule(sensor_key=FAN_KEY, comparison=Comparison.BELOW, threshold=300.0, for_seconds=3.0)
    )
    feed(engine, FAN_KEY, [None] * 30, skip_none_frames := False)
    state = engine.state_for("r1")
    assert state["fires"] == 0, state
    assert state["reason"] == "sensor reported no value", state["reason"]


def test_a_sensor_absent_from_the_frame_is_not_a_breach():
    engine = engine_with(
        rule(sensor_key=FAN_KEY, comparison=Comparison.BELOW, threshold=300.0, for_seconds=3.0)
    )
    for i in range(30):
        engine.on_frame(frame_at(1000.0 + i, {CPU_KEY: 45.0}))
    state = engine.state_for("r1")
    assert state["fires"] == 0, state
    assert state["reason"] == "sensor not reporting", state["reason"]


def test_absence_does_not_clear_an_active_alert():
    """LHM drops sensors for a poll or two. If that resolved alerts, every flap
    would resolve and immediately re-fire the alert it just resolved."""
    engine = engine_with(rule(threshold=90.0, for_seconds=1.0, hysteresis=2.0))
    feed(engine, CPU_KEY, [95.0, 95.0])
    assert engine.state_for("r1")["status"] == "active"

    for i in range(5):
        engine.on_frame(frame_at(1100.0 + i, {LOAD_KEY: 5.0}))
    state = engine.state_for("r1")
    assert state["status"] == "active", "absence must not count as recovery"
    assert state["fires"] == 1


# --------------------------------------------------------------------------
# threshold: gating conditions
# --------------------------------------------------------------------------

def test_gate_keeps_a_zero_fan_quiet_until_it_matters():
    """The GPU idles fan-stopped by design, so this rule must stay silent."""
    engine = engine_with(
        rule(
            sensor_key="NVIDIA GeForce RTX 5080|Fan|GPU Fan 1",
            comparison=Comparison.EQUALS,
            threshold=0.0,
            for_seconds=5.0,
            when=[Condition(GPU_KEY, Comparison.ABOVE, 65.0)],
        )
    )
    for i in range(60):
        engine.on_frame(frame_at(1000.0 + i, {"NVIDIA GeForce RTX 5080|Fan|GPU Fan 1": 0.0, GPU_KEY: 51.0}))
    assert engine.state_for("r1")["fires"] == 0, "fired on an idle zero-fan GPU"

    # Now the GPU is hot and the fans are still stopped, which is the real fault.
    for i in range(10):
        engine.on_frame(frame_at(2000.0 + i, {"NVIDIA GeForce RTX 5080|Fan|GPU Fan 1": 0.0, GPU_KEY: 78.0}))
    assert engine.state_for("r1")["fires"] == 1, engine.state_for("r1")


def test_gate_closing_resolves_an_active_alert():
    engine = engine_with(
        rule(
            sensor_key=FAN_KEY,
            comparison=Comparison.EQUALS,
            threshold=0.0,
            for_seconds=2.0,
            hysteresis=100.0,
            when=[Condition(CPU_KEY, Comparison.ABOVE, 60.0)],
        )
    )
    for i in range(5):
        engine.on_frame(frame_at(1000.0 + i, {FAN_KEY: 0.0, CPU_KEY: 75.0}))
    assert engine.state_for("r1")["status"] == "active"

    # The CPU cools down: the rule no longer applies, so the alert is over.
    engine.on_frame(frame_at(1100.0, {FAN_KEY: 0.0, CPU_KEY: 40.0}))
    assert engine.state_for("r1")["status"] == "cooldown"


def test_an_unreadable_gate_disarms_the_rule():
    engine = engine_with(
        rule(
            sensor_key=FAN_KEY,
            comparison=Comparison.EQUALS,
            threshold=0.0,
            for_seconds=2.0,
            when=[Condition(CPU_KEY, Comparison.ABOVE, 60.0)],
        )
    )
    for i in range(30):
        engine.on_frame(frame_at(1000.0 + i, {FAN_KEY: 0.0}))
    state = engine.state_for("r1")
    assert state["fires"] == 0, state
    assert "condition not met" in (state["reason"] or "")


# --------------------------------------------------------------------------
# the shipped defaults against this machine's real idle shape
# --------------------------------------------------------------------------

def test_default_rules_stay_silent_on_a_real_idle_frame():
    """Eight fans read 0 RPM at idle on this machine — five empty headers
    across two SuperIO chips, and three GPU fans in zero-fan mode. The shipped
    rules must not care."""
    idle = {
        CPU_KEY: 43.1,
        "AMD Ryzen 7 9800X3D|Temperature|CCD1 (Tdie)": 40.5,
        LOAD_KEY: 14.1,
        GPU_KEY: 51.0,
        "NVIDIA GeForce RTX 5080|Temperature|GPU Memory Junction": 60.0,
        "ITE IT8696E|Fan|Fan #1": 1051.0,
        "ITE IT8696E|Fan|Fan #2": 1241.0,
        "ITE IT8696E|Fan|Fan #3": 0.0,
        "ITE IT8696E|Fan|Fan #4": 0.0,
        "ITE IT8696E|Fan|Fan #5": 0.0,
        "ITE IT87952E|Fan|Fan #1": 0.0,
        "ITE IT87952E|Fan|Fan #2": 0.0,
        "ITE IT87952E|Fan|Fan #3": 987.0,
        "NVIDIA GeForce RTX 5080|Fan|GPU Fan 1": 0.0,
        "NVIDIA GeForce RTX 5080|Fan|GPU Fan 2": 0.0,
        "NVIDIA GeForce RTX 5080|Fan|GPU Fan 3": 0.0,
        "Derived|Temperature|CPU Package Over Ambient": 5.1,
    }
    engine = engine_with(*default_rules())
    for i in range(600):  # ten minutes of idle
        engine.on_frame(frame_at(1000.0 + i, idle))

    fired = [
        (r.name, engine.state_for(r.id))
        for r in engine.rules.all()
        if engine.state_for(r.id)["fires"]
    ]
    assert not fired, f"default rules fired at idle: {fired}"


def test_no_default_rule_targets_an_empty_fan_header():
    """Five headers are unpopulated and read 0 RPM forever. A rule on one of
    those is not a rule, it is an alarm clock.

    IT87952E's #1 and #2 are on the list for a reason: while every fan shared
    one `Fans|…` namespace they were the readings that won the key collision,
    so the two rules named for the chassis fans were in fact watching these.
    """
    empty = {
        "ITE IT8696E|Fan|Fan #3",
        "ITE IT8696E|Fan|Fan #4",
        "ITE IT8696E|Fan|Fan #5",
        "ITE IT87952E|Fan|Fan #1",
        "ITE IT87952E|Fan|Fan #2",
    }
    for r in default_rules():
        assert r.sensor_key not in empty, f"{r.name} targets empty header {r.sensor_key}"


def test_every_default_fan_rule_on_a_zero_fan_device_is_gated():
    for r in default_rules():
        if "|Fan|" not in r.sensor_key:
            continue
        if r.comparison is Comparison.EQUALS and r.threshold == 0.0:
            assert r.when, f"{r.name} watches for 0 RPM with no condition to arm it"


def test_default_rules_catch_the_thing_they_exist_for():
    """A cooler that has genuinely stopped, with the CPU hot, must fire."""
    engine = engine_with(*default_rules())
    hot = {
        CPU_KEY: 78.0,
        "ITE IT8696E|Fan|Fan #1": 0.0,
        "ITE IT8696E|Fan|Fan #2": 1200.0,
        LOAD_KEY: 90.0,
    }
    for i in range(30):
        engine.on_frame(frame_at(1000.0 + i, hot))
    fired = [r.name for r in engine.rules.all() if engine.state_for(r.id)["fires"]]
    assert fired == ["CPU-side fan stopped while hot"], fired


# --------------------------------------------------------------------------
# baseline drift
# --------------------------------------------------------------------------

def write_history(store: HistoryStore, start: float, series: list[tuple[float, float]],
                  step: float = 1.0) -> None:
    """(temperature, load) pairs, one frame per step."""
    for i, (temp, load) in enumerate(series):
        frame = Frame(ts=start + i * step)
        frame.add(reading(CPU_KEY, temp))
        frame.add(reading(LOAD_KEY, load, Unit.PERCENT))
        store._write_frame(frame)
    store._commit()


def test_drift_fires_on_a_slow_climb():
    with TempStore() as store:
        now = time.time()
        baseline = [(43.0 + (i % 3) * 0.1, 5.0) for i in range(600)]
        # Same idle load, but ten degrees hotter: a dying cooler, not a busy CPU.
        recent = [(53.0 + (i % 3) * 0.1, 5.0) for i in range(200)]
        write_history(store, now - 900, baseline)
        write_history(store, now - 200, recent)

        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0)
        result = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=15.0,
            recent_window=200, baseline_window=900, min_samples=30, now=now,
        )
        assert result.ok, result.reason
        assert result.breaching, result.to_dict()
        assert 9.5 < result.difference < 10.5, result.difference


def test_drift_stays_quiet_on_a_flat_baseline():
    with TempStore() as store:
        now = time.time()
        write_history(store, now - 900, [(43.0 + (i % 5) * 0.2, 5.0) for i in range(880)])
        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0)
        result = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=15.0,
            recent_window=200, baseline_window=900, min_samples=30, now=now,
        )
        assert result.ok, result.reason
        assert not result.breaching, result.to_dict()


def test_the_idle_gate_keeps_a_gaming_session_out_of_the_baseline():
    """Without the gate, a hot loaded recent window reads as drift.

    This is the rule's only real failure mode: fire once during a long gaming
    session and nobody trusts it again.
    """
    with TempStore() as store:
        now = time.time()
        write_history(store, now - 900, [(43.0, 5.0) for _ in range(600)])
        # Recent window: genuinely busy, and genuinely hot because of it.
        write_history(store, now - 200, [(75.0, 95.0) for _ in range(200)])

        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0, require_idle=True)
        gated = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=15.0,
            recent_window=200, baseline_window=900, min_samples=30, now=now,
        )
        # Every recent sample is disqualified, so there is no verdict to give.
        assert not gated.ok, gated.to_dict()
        assert "insufficient" in (gated.reason or ""), gated.reason
        assert gated.recent_total == 200 and gated.recent_samples == 0

        # Ungated, the same data looks exactly like a failing cooler.
        r.require_idle = False
        ungated = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=15.0,
            recent_window=200, baseline_window=900, min_samples=30, now=now,
        )
        assert ungated.ok and ungated.breaching, ungated.to_dict()


def test_the_idle_gate_must_have_held_not_merely_been_true():
    """The shape of every false drift alert this machine has raised.

    A busy hour whose load dips under the limit for a second at a time. The die
    is still on its cooling curve at each dip, so a per-sample gate collects a
    hot population and calls it rest. Reproduced from the real one: in the hour
    that fired on 2026-08-14 23:50, 45 of 3582 samples passed the gate and every
    one of them had been busy within the preceding minute.
    """
    with TempStore() as store:
        now = time.time()
        write_history(store, now - 1200, [(43.0, 5.0) for _ in range(900)])
        # 60 °C throughout — the machine never actually cools. Every sixth
        # sample happens to catch load on its way down.
        busy = [(60.0, 5.0 if i % 6 == 0 else 40.0) for i in range(300)]
        write_history(store, now - 300, busy)

        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0, require_idle=True)
        common = dict(
            idle_key=LOAD_KEY, idle_max=20.0, recent_window=300,
            baseline_window=1200, min_samples=30, now=now,
        )

        # Per-sample, the dips alone are enough to reach a verdict, and the
        # verdict is a 17 °C cooler failure that is not happening.
        instant = evaluate_drift(store, r, idle_dwell=0.0, **common)
        assert instant.ok and instant.breaching, instant.to_dict()
        assert instant.recent_samples == 50, instant.recent_samples

        # Held, nothing in that hour qualifies, and the rule says so.
        held = evaluate_drift(store, r, idle_dwell=120.0, **common)
        assert not held.ok and not held.breaching, held.to_dict()
        assert held.recent_samples == 0, held.recent_samples
        assert held.recent_total == 300, held.recent_total


def test_the_dwell_does_not_throw_away_a_genuinely_idle_machine():
    """The over-correction guard: a real climb at real idle must still fire.

    This is the failure the project exists to catch, so it is the one thing the
    fix for the false alerts is not allowed to cost.
    """
    with TempStore() as store:
        now = time.time()
        write_history(store, now - 1200, [(43.0, 5.0) for _ in range(900)])
        write_history(store, now - 300, [(53.0, 5.0) for _ in range(300)])

        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0, require_idle=True)
        result = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=20.0, recent_window=300,
            baseline_window=1200, min_samples=30, idle_dwell=120.0, now=now,
        )
        assert result.ok, result.reason
        assert result.breaching, result.to_dict()
        assert 9.5 < result.difference < 10.5, result.difference
        # The dwell costs exactly its own length off the front of the window.
        assert result.recent_samples == 180, result.recent_samples


def test_a_noisy_idle_machine_still_qualifies():
    """The regression that nearly shipped with the fix for the false alerts.

    A gate that demanded *every* sample in the dwell be under the limit read as
    the strict, safe choice. On this machine it is the mute button: load has a
    median of 14.7% and crosses 20% on background noise every few seconds, so
    the real history contains no qualifying 120-second stretch in a whole day of
    genuine idle, and the alarm the project exists for would never speak again.

    The fixtures that came with the fix all used a flat 5% load and passed under
    both rules, which is exactly why this one is noisy.
    """
    with TempStore() as store:
        now = time.time()
        # Mean 15.5%, but a quarter of the samples are over the limit and the
        # longest unbroken run beneath it is three samples long.
        noise = [12.0, 14.0, 25.0, 11.0]
        baseline = [(43.0, noise[i % 4]) for i in range(900)]
        recent = [(53.0, noise[i % 4]) for i in range(300)]
        write_history(store, now - 1200, baseline)
        write_history(store, now - 300, recent)

        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0, require_idle=True)
        result = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=20.0, recent_window=300,
            baseline_window=1200, min_samples=30, idle_dwell=120.0, now=now,
        )
        assert result.ok, result.reason
        assert result.recent_samples == 180, result.recent_samples
        assert result.breaching, result.to_dict()
        assert 9.5 < result.difference < 10.5, result.difference


def test_a_hole_in_time_restarts_the_dwell_clock():
    """An outage is not evidence of quiet. Whatever happened during it was not
    observed, so the run has to build again from the first sample after it."""
    with TempStore() as store:
        now = time.time()
        write_history(store, now - 2400, [(43.0, 5.0) for _ in range(900)])
        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0, require_idle=True)
        common = dict(
            idle_key=LOAD_KEY, idle_max=20.0, recent_window=1000,
            baseline_window=2400, min_samples=30, idle_dwell=120.0, now=now,
        )

        # 200s of idle, a 400s outage, then 200s more.
        write_history(store, now - 1000, [(50.0, 5.0) for _ in range(200)])
        write_history(store, now - 400, [(50.0, 5.0) for _ in range(200)])
        holed = evaluate_drift(store, r, **common)

    with TempStore() as store:
        write_history(store, now - 2400, [(43.0, 5.0) for _ in range(900)])
        # The same 400 samples, uninterrupted.
        write_history(store, now - 400, [(50.0, 5.0) for _ in range(400)])
        contiguous = evaluate_drift(store, r, **common)

    assert holed.recent_samples < contiguous.recent_samples, (
        holed.recent_samples, contiguous.recent_samples)
    # Each side of the hole pays the dwell separately: 80 + 80, not 280.
    assert holed.recent_samples == 160, holed.recent_samples
    assert contiguous.recent_samples == 280, contiguous.recent_samples


def test_a_missing_target_reading_does_not_break_the_quiet_run():
    """The load evidence for that instant is still good. The machine did not
    become busy because one sensor dropped out of one frame."""
    with TempStore() as store:
        now = time.time()
        write_history(store, now - 1200, [(43.0, 5.0) for _ in range(900)])
        for i in range(300):
            frame = Frame(ts=now - 300 + i)
            frame.add(reading(LOAD_KEY, 5.0, Unit.PERCENT))
            if i % 2 == 0:
                frame.add(reading(CPU_KEY, 53.0))
            store._write_frame(frame)
        store._commit()

        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0, require_idle=True)
        result = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=20.0, recent_window=300,
            baseline_window=1200, min_samples=30, idle_dwell=120.0, now=now,
        )
        assert result.ok, result.reason
        # Half of the 180 post-dwell samples carry a value; the gaps in the
        # target did not reset the clock on the way through.
        assert result.recent_samples == 90, result.recent_samples
        assert result.recent == 53.0, result.recent


def test_a_cold_boot_is_refused_rather_than_answered():
    """Two of this machine's false alerts fired five and a half minutes after a
    restart. The sample count was met; the board was still six degrees cold, so
    every derived over-ambient reading was inflated by the difference."""
    with TempStore() as store:
        now = time.time()
        # Deliberately not a 30-day baseline: that window falls to the 1m tier,
        # which nothing has downsampled into here, and the test would then be
        # measuring an empty table rather than the span floor.
        write_history(store, now - 7000, [(43.0, 5.0) for _ in range(3000)])
        # The machine came back 5.5 minutes ago and has been quiet since.
        write_history(store, now - 330, [(53.0, 5.0) for _ in range(330)])

        r = rule(kind=RuleKind.BASELINE, delta=8.0, hysteresis=2.0, require_idle=True)
        common = dict(
            idle_key=LOAD_KEY, idle_max=20.0, recent_window=3600,
            baseline_window=7200, min_samples=30, idle_dwell=120.0, now=now,
        )

        # Nothing about the dwell stops this one: the machine really is idle.
        without = evaluate_drift(store, r, min_recent_span=0.0, **common)
        assert without.ok and without.breaching, without.to_dict()

        refused = evaluate_drift(store, r, min_recent_span=1800.0, **common)
        assert not refused.ok and not refused.breaching, refused.to_dict()
        assert "restart" in (refused.reason or ""), refused.reason
        assert 300 < (refused.detail["recent_span_seconds"] or 0) < 360


def test_too_little_history_is_never_a_verdict():
    with TempStore() as store:
        now = time.time()
        write_history(store, now - 900, [(43.0, 5.0) for _ in range(10)])
        r = rule(kind=RuleKind.BASELINE, delta=8.0)
        result = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=15.0,
            recent_window=200, baseline_window=900, min_samples=30, now=now,
        )
        assert not result.ok and not result.breaching, result.to_dict()
        assert "insufficient" in (result.reason or "")


def test_the_baseline_window_excludes_the_recent_one():
    """If the recent window were folded into the baseline it would drag the
    baseline up with it and hide part of its own drift."""
    with TempStore() as store:
        now = time.time()
        write_history(store, now - 900, [(43.0, 5.0) for _ in range(600)])
        write_history(store, now - 200, [(60.0, 5.0) for _ in range(200)])
        r = rule(kind=RuleKind.BASELINE, delta=5.0)
        result = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=15.0,
            recent_window=200, baseline_window=900, min_samples=30, now=now,
        )
        assert result.baseline == 43.0, f"recent data leaked into the baseline: {result.baseline}"
        assert result.difference == 17.0, result.difference


def test_absent_samples_are_skipped_not_counted_as_zero():
    with TempStore() as store:
        now = time.time()
        for i in range(600):
            frame = Frame(ts=now - 900 + i)
            frame.add(reading(LOAD_KEY, 5.0, Unit.PERCENT))
            if i % 2 == 0:
                frame.add(reading(CPU_KEY, 43.0))
            store._write_frame(frame)
        store._commit()
        write_history(store, now - 200, [(43.0, 5.0) for _ in range(200)])

        r = rule(kind=RuleKind.BASELINE, delta=8.0)
        result = evaluate_drift(
            store, r, idle_key=LOAD_KEY, idle_max=15.0,
            recent_window=200, baseline_window=900, min_samples=30, now=now,
        )
        # Averaged as zero, the baseline would be ~21.5 and this would scream.
        assert result.baseline == 43.0, result.baseline
        assert not result.breaching, result.to_dict()


def test_a_static_sensor_blocks_a_baseline_rule_but_not_a_threshold_rule():
    """The distinction that keeps the fan alarm working.

    A static sensor is dropped from the packed history, so drift against it is
    a constant compared to itself — blocked. But a threshold rule reads the
    live frame, which still carries every sensor, and *must* keep working: a
    fan that has genuinely seized reads a constant 0 RPM and gets classified
    static for exactly that reason. Blocking it there would disable the alarm
    at the moment the fan broke.
    """
    async def scenario():
        with TempStore(statics=StaticRegistry(min_samples=5)) as store:
            drift = rule(id="drift", kind=RuleKind.BASELINE, sensor_key=FAN_KEY, delta=5.0)
            limit = rule(
                id="limit", sensor_key=FAN_KEY, comparison=Comparison.EQUALS,
                threshold=0.0, for_seconds=2.0, hysteresis=100.0,
                when=[Condition(CPU_KEY, Comparison.ABOVE, 60.0)],
            )
            engine = engine_with(drift, limit, store=store)

            # A seized fan: constant 0 RPM, which is precisely what gets a
            # sensor classified static.
            for i in range(30):
                frame = frame_at(1000.0 + i, {FAN_KEY: 0.0, CPU_KEY: 75.0})
                store.statics.observe(frame)
                engine.on_frame(frame)

            assert FAN_KEY in store.statics.static_keys, "fixture did not classify it static"
            await engine.baseline_pass()

            assert engine.state_for("drift")["status"] == "blocked"
            assert "static" in (engine.state_for("drift")["reason"] or "")
            assert engine.state_for("limit")["fires"] == 1, (
                "a threshold rule must still fire on a static sensor"
            )

    asyncio.run(scenario())


def test_idle_key_is_discovered_from_the_frame():
    readings = {CPU_KEY: None, LOAD_KEY: None, "Total Memory|Load|Memory": None}
    assert resolve_idle_key(readings) == LOAD_KEY
    # An override that is not actually reporting resolves to nothing rather
    # than silently falling back to a different sensor.
    assert resolve_idle_key(readings, "Nope|Load|Nope") is None


# --------------------------------------------------------------------------
# events
# --------------------------------------------------------------------------

def test_alert_events_land_in_the_shared_table():
    with TempStore() as store:
        now = time.time()
        store.add_event(
            now, "alert", "threshold", "critical", "CPU package is 95 C",
            detail={"rule_id": "r1", "value": 95.0}, sensor_key=CPU_KEY,
        )
        drain_queue(store)

        events = store.query_events(kind="alert")
        assert len(events) == 1, events
        event = events[0]
        assert event["severity"] == "critical"
        assert event["sensor_key"] == CPU_KEY
        assert event["detail"]["value"] == 95.0
        # Seconds at the boundary, milliseconds in the table.
        assert abs(event["ts"] - now) < 1.0, event["ts"]
        assert event["ts_end"] is None


def test_resolving_stamps_the_span_on_the_right_row():
    with TempStore() as store:
        now = time.time()
        store.add_event(now - 100, "alert", "threshold", "warning", "first",
                        detail={"rule_id": "r1"}, sensor_key=CPU_KEY)
        store.add_event(now - 50, "alert", "threshold", "warning", "other rule",
                        detail={"rule_id": "r2"}, sensor_key=FAN_KEY)
        drain_queue(store)

        store.close_event("alert", "r1", now)
        drain_queue(store)

        by_message = {e["message"]: e for e in store.query_events(kind="alert")}
        assert by_message["first"]["ts_end"] is not None, "the span was never closed"
        assert abs(by_message["first"]["ts_end"] - now) < 1.0
        assert by_message["other rule"]["ts_end"] is None, "closed the wrong rule's event"


def test_only_the_open_span_is_closed():
    """A rule that has fired twice must close the current span, not reopen an
    old one."""
    with TempStore() as store:
        now = time.time()
        store.add_event(now - 500, "alert", "threshold", "warning", "old",
                        detail={"rule_id": "r1"})
        drain_queue(store)
        store.close_event("alert", "r1", now - 400)
        drain_queue(store)
        store.add_event(now - 100, "alert", "threshold", "warning", "new",
                        detail={"rule_id": "r1"})
        drain_queue(store)
        store.close_event("alert", "r1", now)
        drain_queue(store)

        by_message = {e["message"]: e for e in store.query_events(kind="alert")}
        assert abs(by_message["old"]["ts_end"] - (now - 400)) < 1.0
        assert abs(by_message["new"]["ts_end"] - now) < 1.0


def test_events_and_frames_share_the_writer_thread():
    """An alert and the frame that caused it must commit together, or a power
    loss can keep one and lose the other."""
    with TempStore() as store:
        now = time.time()
        store.record(frame_at(now, {CPU_KEY: 95.0}))
        store.add_event(now, "alert", "threshold", "critical", "hot",
                        detail={"rule_id": "r1"})
        drain_queue(store)
        assert store.frames_written == 1
        assert store.events_written == 1
        rows = store._conn.execute("SELECT COUNT(*) FROM events").fetchone()[0]
        assert rows == 1


# --------------------------------------------------------------------------
# delivery
# --------------------------------------------------------------------------

def test_an_alert_is_never_dropped_in_favour_of_a_frame():
    """The frame queue is depth-1 and evicts the stale message. If alerts rode
    that queue, the next poll — a tenth of a second later — would throw the
    alert away before the client ever woke up."""
    hub = Hub()
    subscriber = Subscriber(interval=0.0)
    hub.subscribe(subscriber)

    hub.broadcast({"type": "alert", "event": "fired", "alert": {"rule_id": "r1"}})
    for i in range(50):
        hub.publish(frame_at(1000.0 + i, {CPU_KEY: 45.0}), _health())

    messages = []
    while not subscriber.priority.empty():
        messages.append(subscriber.priority.get_nowait())
    assert len(messages) == 1, messages
    assert messages[0]["type"] == "alert"
    assert subscriber.alerts_dropped == 0


def test_alerts_reach_a_client_watching_a_narrow_sensor_subset():
    hub = Hub()
    subscriber = Subscriber(interval=1.0, sensors={"something|else|entirely"})
    hub.subscribe(subscriber)
    hub.broadcast({"type": "alert", "alert": {"sensor_key": CPU_KEY}})
    assert subscriber.priority.qsize() == 1, "a phone's sensor subset must not filter alerts"


def test_firing_broadcasts_and_queues_exactly_one_job():
    hub = Hub()
    subscriber = Subscriber(interval=0.0)
    hub.subscribe(subscriber)
    engine = engine_with(rule(threshold=90.0, for_seconds=1.0), hub=hub)

    feed(engine, CPU_KEY, [95.0, 95.0, 95.0, 95.0])
    assert engine.state_for("r1")["fires"] == 1
    assert subscriber.priority.qsize() == 1
    assert engine._jobs.qsize() == 1

    message = subscriber.priority.get_nowait()
    assert message["type"] == "alert" and message["event"] == "fired"
    assert message["alert"]["severity"] == "warning"
    assert "95" in message["alert"]["message"]


def test_a_disabled_rule_is_not_evaluated():
    engine = engine_with(rule(threshold=90.0, for_seconds=1.0, enabled=False))
    feed(engine, CPU_KEY, [99.0] * 30)
    assert engine.state_for("r1")["fires"] == 0


def test_ntfy_is_off_until_a_topic_is_configured():
    """A default topic on the public server would be a guessable public feed of
    this machine's telemetry."""
    from pcmonitor.alerts import NtfyNotifier

    assert NtfyNotifier().enabled is False
    assert NtfyNotifier(topic="something").enabled is True
    # The topic is the only secret protecting that feed, so it is not echoed.
    status = NtfyNotifier(topic="secret-topic").status()
    assert "secret-topic" not in json.dumps(status), status


def test_notification_failure_does_not_lose_the_event():
    """ntfy is the only part of this that depends on a third party. When it
    fails, the record must survive."""
    async def scenario():
        with TempStore() as store:
            from pcmonitor.alerts import NtfyNotifier

            notifier = NtfyNotifier(url="http://127.0.0.1:1", topic="t", timeout=0.2, retries=1)
            engine = engine_with(
                rule(threshold=90.0, for_seconds=1.0),
                store=store,
                notifier=notifier,
            )
            feed(engine, CPU_KEY, [95.0, 95.0, 95.0])
            await engine._handle_job(engine._jobs.get_nowait())
            await notifier.close()

            drain_queue(store)
            events = store.query_events(kind="alert")
            assert len(events) == 1, events
            assert notifier.failed == 1, notifier.failed

    asyncio.run(scenario())


# --------------------------------------------------------------------------
# rule persistence
# --------------------------------------------------------------------------

def test_rules_round_trip_through_the_file():
    directory = Path(tempfile.mkdtemp(prefix="pcmon-rules-"))
    try:
        path = directory / "alerts.json"
        store = RuleStore(path, seed_defaults=True)
        store.load()
        assert len(store.all()) == len(default_rules())

        created = store.add(
            rule(
                id="custom",
                name="custom rule",
                threshold=70.0,
                severity=Severity.CRITICAL,
                when=[Condition(GPU_KEY, Comparison.ABOVE, 65.0)],
            )
        )

        reopened = RuleStore(path, seed_defaults=False)
        reopened.load()
        loaded = reopened.get("custom")
        assert loaded is not None
        assert loaded.name == created.name
        assert loaded.severity is Severity.CRITICAL
        assert len(loaded.when) == 1
        assert loaded.when[0].sensor_key == GPU_KEY

        assert reopened.delete("custom") is True
        assert RuleStore(path, seed_defaults=False).all is not None
        again = RuleStore(path, seed_defaults=False)
        again.load()
        assert again.get("custom") is None
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def test_defaults_are_not_reseeded_over_an_existing_file():
    """Deleting a seeded rule has to make it stay deleted."""
    directory = Path(tempfile.mkdtemp(prefix="pcmon-rules-"))
    try:
        path = directory / "alerts.json"
        first = RuleStore(path, seed_defaults=True)
        first.load()
        victim = first.all()[0]
        first.delete(victim.id)

        second = RuleStore(path, seed_defaults=True)
        second.load()
        assert second.get(victim.id) is None, "a deleted default rule came back"
        assert len(second.all()) == len(default_rules()) - 1
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def test_one_unreadable_rule_does_not_take_the_others_down():
    directory = Path(tempfile.mkdtemp(prefix="pcmon-rules-"))
    try:
        path = directory / "alerts.json"
        path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "rules": [
                        {"id": "good", "name": "fine", "kind": "threshold",
                         "sensor_key": CPU_KEY, "comparison": "above", "threshold": 90},
                        {"id": "bad", "name": "broken", "kind": "not-a-kind",
                         "sensor_key": CPU_KEY, "comparison": "above"},
                    ],
                }
            ),
            encoding="utf-8",
        )
        store = RuleStore(path, seed_defaults=False)
        store.load()
        assert [r.id for r in store.all()] == ["good"]
    finally:
        shutil.rmtree(directory, ignore_errors=True)


# --------------------------------------------------------------------------

def _health():
    from pcmonitor.poller import Health

    return Health(state="live")


def run():
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    failures = 0
    for t in tests:
        try:
            t()
        except AssertionError as exc:
            failures += 1
            print(f"FAIL {t.__name__}: {exc}")
        except Exception as exc:  # noqa: BLE001
            failures += 1
            print(f"ERROR {t.__name__}: {type(exc).__name__}: {exc}")
        else:
            print(f"ok   {t.__name__}")
    print(f"\n{len(tests) - failures}/{len(tests)} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(run())
