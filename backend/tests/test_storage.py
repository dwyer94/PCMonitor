"""Storage, downsampling, static-detection and gap-classification tests.

Run directly, no pytest:  .venv/Scripts/python.exe tests/test_storage.py

These target the properties that are easy to get subtly wrong and expensive to
discover months later from a corrupted history: NaN never becoming zero, blob
positions never shifting, means skipping absent samples, and a static sensor
coming back to life the instant it moves.
"""

from __future__ import annotations

import math
import shutil
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pcmonitor.crash import GapVerdict, PowerEvent, SystemFacts, classify_gap  # noqa: E402
from pcmonitor.models import Frame, HardwareType, Reading, SensorType, Unit  # noqa: E402
from pcmonitor.statics import StaticRegistry  # noqa: E402
from pcmonitor.storage import HistoryStore, Tier, build_tiers  # noqa: E402


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

def reading(hardware: str, sensor: str, value, sensor_type=SensorType.TEMPERATURE,
            unit=Unit.CELSIUS) -> Reading:
    return Reading(
        hardware=hardware,
        hardware_type=HardwareType.CPU,
        sensor=sensor,
        sensor_type=sensor_type,
        unit=unit,
        value=value,
    )


def frame_at(ts: float, values: dict[str, float | None]) -> Frame:
    frame = Frame(ts=ts)
    for name, value in values.items():
        frame.add(reading("CPU", name, value))
    return frame


def k(name: str) -> str:
    """Full sensor key for a short test name — history is keyed on
    ``hardware | sensor_type | sensor``, never on the bare sensor name."""
    return f"CPU|Temperature|{name}"


def make_store(tmp: Path, **kwargs) -> HistoryStore:
    kwargs.setdefault("crash_detection", False)
    kwargs.setdefault("maintenance_interval", 1e9)  # only run it explicitly
    kwargs.setdefault("statics", StaticRegistry(min_samples=5))
    return HistoryStore(tmp / "history.db", **kwargs)


def drain(store: HistoryStore) -> None:
    """Wait for the writer thread to catch up and commit."""
    deadline = time.time() + 10
    while store._queue.qsize() and time.time() < deadline:
        time.sleep(0.01)
    time.sleep(0.05)
    store._queue.join() if hasattr(store._queue, "join") else None


class TempStore:
    """Store on a throwaway directory, driven synchronously.

    The writer thread is bypassed: frames are handed straight to the internal
    writer so tests are deterministic instead of racing a background thread.
    """

    def __init__(self, **kwargs):
        self.dir = Path(tempfile.mkdtemp(prefix="pcmon-test-"))
        self.store = make_store(self.dir, **kwargs)

    def __enter__(self) -> HistoryStore:
        store = self.store
        store._conn = store._connect(writer=True)
        store._conn.executescript(__import__("pcmonitor.storage", fromlist=["SCHEMA"]).SCHEMA)
        store._load_statics()
        store._restore_layout()
        return store

    def __exit__(self, *exc) -> None:
        if self.store._conn is not None:
            if self.store._conn.in_transaction:
                self.store._conn.execute("COMMIT")
            self.store._conn.close()
            self.store._conn = None
        shutil.rmtree(self.dir, ignore_errors=True)


def push(store: HistoryStore, frame: Frame) -> None:
    store._write_frame(frame)
    store._commit()


# --------------------------------------------------------------------------
# packing and layout
# --------------------------------------------------------------------------

def test_frame_roundtrips_through_the_blob():
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 45.5, "B": 1200.0, "C": -3.25}))
        out = store.query_history([k("A"), k("B"), k("C")], t - 10, t + 10, tier="1s")
        assert out["count"] == 1, out["count"]
        assert out["series"][k("A")] == [45.5]
        assert out["series"][k("B")] == [1200.0]
        assert out["series"][k("C")] == [-3.25]


def test_absent_sensor_reads_back_as_none_not_zero():
    """The whole point of the NaN convention. A fan at 0 RPM is an alert; a fan
    that stopped being reported is a gap, and the two must never be confused."""
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0, "B": 2.0}))
        # B vanishes from the payload; A reads a genuine zero.
        push(store, frame_at(t + 1, {"A": 0.0}))
        out = store.query_history([k("A"), k("B")], t - 10, t + 10, tier="1s")
        assert out["series"][k("A")] == [1.0, 0.0], out["series"][k("A")]
        assert out["series"][k("B")] == [2.0, None], out["series"][k("B")]


def test_layout_does_not_churn_when_a_sensor_flaps():
    """LHM drops a sensor for a poll or two. That must not mint a new layout."""
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0, "B": 2.0}))
        push(store, frame_at(t + 1, {"A": 1.0}))
        push(store, frame_at(t + 2, {"A": 1.0, "B": 2.0}))
        count = store._conn.execute("SELECT COUNT(*) FROM layouts").fetchone()[0]
        assert count == 1, f"expected 1 layout, got {count}"


def test_new_sensor_creates_a_layout_and_old_frames_still_read():
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0}))
        push(store, frame_at(t + 1, {"A": 2.0, "B": 9.0}))
        layouts = store._conn.execute("SELECT COUNT(*) FROM layouts").fetchone()[0]
        assert layouts == 2, layouts
        out = store.query_history([k("A"), k("B")], t - 10, t + 10, tier="1s")
        assert out["series"][k("A")] == [1.0, 2.0]
        # B did not exist for the first frame; that is absence, not zero.
        assert out["series"][k("B")] == [None, 9.0], out["series"][k("B")]


def test_blob_positions_never_shift():
    """A sensor removed from the layout must not slide its neighbours along."""
    with TempStore(prune_absent_hours=0.0) as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0, "B": 2.0, "C": 3.0}))
        # B goes absent long enough to be pruned from the layout.
        push(store, frame_at(t + 1, {"A": 10.0, "C": 30.0}))
        out = store.query_history([k("A"), k("B"), k("C")], t - 10, t + 10, tier="1s")
        assert out["series"][k("A")] == [1.0, 10.0], out["series"][k("A")]
        assert out["series"][k("C")] == [3.0, 30.0], out["series"][k("C")]
        assert out["series"][k("B")] == [2.0, None], out["series"][k("B")]


# --------------------------------------------------------------------------
# static sensors
# --------------------------------------------------------------------------

def test_constant_sensor_is_classified_static_and_left_out_of_the_blob():
    with TempStore() as store:
        t = time.time()
        for i in range(8):
            push(store, frame_at(t + i, {"Live": 40.0 + i, "Critical Temperature": 100.0}))
        assert "CPU|Temperature|Critical Temperature" in store.statics.static_keys
        # It is gone from the packed layout ...
        assert "CPU|Temperature|Critical Temperature" not in store._layout_index
        # ... but querying it still yields its constant, not a hole.
        store._persist_statics()
        store._commit()
        out = store.query_history(
            ["CPU|Temperature|Critical Temperature"], t - 10, t + 20, tier="1s"
        )
        assert out["sensors"][0]["static"] is True
        assert set(out["series"]["CPU|Temperature|Critical Temperature"]) == {100.0}


def test_static_sensor_reverts_the_instant_it_moves():
    """The GPU idles fan-stopped, so 0 RPM looks constant for hours. The sample
    that proves it dynamic must itself be recorded, not lost to reclassification."""
    with TempStore() as store:
        t = time.time()
        for i in range(8):
            push(store, frame_at(t + i, {"Live": 40.0 + i, "GPU Fan": 0.0}))
        key = "CPU|Temperature|GPU Fan"
        assert key in store.statics.static_keys

        push(store, frame_at(t + 8, {"Live": 50.0, "GPU Fan": 1400.0}))
        assert key not in store.statics.static_keys, "should be dynamic again"
        assert key in store._layout_index, "should be back in the layout"

        out = store.query_history([key], t - 10, t + 20, tier="1s")
        assert 1400.0 in out["series"][key], "the spin-up sample was lost"


def test_absent_readings_do_not_count_toward_static():
    registry = StaticRegistry(min_samples=3)
    t = time.time()
    for i in range(10):
        registry.observe(frame_at(t + i, {"A": None}))
    assert not registry.static_keys, "a sensor that never reported is not constant"


# --------------------------------------------------------------------------
# downsampling
# --------------------------------------------------------------------------

def test_ten_second_tier_averages_and_skips_absent_samples():
    with TempStore(statics=StaticRegistry(enabled=False)) as store:
        base = (int(time.time()) // 10) * 10 - 600
        # Ten frames in one bucket. B reports in only four of them, so its mean
        # must be over those four, not diluted by six absences.
        for i in range(10):
            values = {"A": float(i)}
            if i < 4:
                values["B"] = 100.0
            store._write_frame(frame_at(base + i, values))
        store._commit()

        tier = Tier("10s", "frames_10s", 10_000, 10**12)
        written = store._downsample(tier)
        store._commit()
        assert written == 1, f"expected one bucket, got {written}"

        out = store.query_history([k("A"), k("B")], base - 60, base + 60, tier="10s")
        assert out["count"] == 1
        assert abs(out["series"][k("A")][0] - 4.5) < 1e-5, out["series"][k("A")]
        assert abs(out["series"][k("B")][0] - 100.0) < 1e-5, out["series"][k("B")]

        row = store._conn.execute("SELECT n FROM frames_10s").fetchone()
        assert row[0] == 10, row[0]


def test_downsample_remaps_across_a_layout_change_in_one_bucket():
    with TempStore(statics=StaticRegistry(enabled=False)) as store:
        base = (int(time.time()) // 10) * 10 - 600
        for i in range(5):
            store._write_frame(frame_at(base + i, {"A": 10.0}))
        # A new sensor appears mid-bucket, shifting the layout.
        for i in range(5, 10):
            store._write_frame(frame_at(base + i, {"A": 20.0, "Z": 5.0}))
        store._commit()
        assert store._conn.execute("SELECT COUNT(*) FROM layouts").fetchone()[0] == 2

        store._downsample(Tier("10s", "frames_10s", 10_000, 10**12))
        store._commit()

        out = store.query_history([k("A"), k("Z")], base - 60, base + 60, tier="10s")
        # A is averaged over all ten frames despite the layout change ...
        assert abs(out["series"][k("A")][0] - 15.0) < 1e-5, out["series"][k("A")]
        # ... and Z only over the five where it existed.
        assert abs(out["series"][k("Z")][0] - 5.0) < 1e-5, out["series"][k("Z")]


def test_bucket_with_no_samples_for_a_sensor_stays_absent():
    with TempStore(statics=StaticRegistry(enabled=False)) as store:
        base = (int(time.time()) // 10) * 10 - 600
        for i in range(10):
            store._write_frame(frame_at(base + i, {"A": 1.0, "B": None}))
        store._commit()
        store._downsample(Tier("10s", "frames_10s", 10_000, 10**12))
        store._commit()
        out = store.query_history([k("B")], base - 60, base + 60, tier="10s")
        assert out["series"][k("B")] == [None], out["series"][k("B")]


def test_retention_trims_the_full_tier_but_keeps_the_coarse_one():
    with TempStore(statics=StaticRegistry(enabled=False)) as store:
        # Full resolution keeps 1 minute here; the 10s tier keeps a year.
        store.tiers = [
            Tier("1s", "frames", 0, 60_000),
            Tier("10s", "frames_10s", 10_000, 10**12),
        ]
        now = time.time()
        for i in range(120):
            store._write_frame(frame_at(now - 600 + i, {"A": float(i)}))
        store._commit()

        store._downsample(store.tiers[1])
        store._commit()
        coarse_before = store._conn.execute("SELECT COUNT(*) FROM frames_10s").fetchone()[0]
        assert coarse_before > 0, "nothing was downsampled"

        store._retention()
        store._commit()

        full_after = store._conn.execute("SELECT COUNT(*) FROM frames").fetchone()[0]
        coarse_after = store._conn.execute("SELECT COUNT(*) FROM frames_10s").fetchone()[0]
        assert full_after < 120, f"full tier was not trimmed ({full_after} rows)"
        assert coarse_after == coarse_before, "the coarse tier lost rows it should keep"


def test_retention_will_not_delete_frames_the_coarse_tier_has_not_consumed():
    """Trimming full resolution past the downsample watermark would destroy the
    only copy of data the 10s tier still has to build from."""
    with TempStore(statics=StaticRegistry(enabled=False)) as store:
        store.tiers = [
            Tier("1s", "frames", 0, 1),          # retain essentially nothing
            Tier("10s", "frames_10s", 10_000, 10**12),
        ]
        now = time.time()
        for i in range(120):
            store._write_frame(frame_at(now - 600 + i, {"A": float(i)}))
        store._commit()

        # No downsample pass has run, so there is no watermark and nothing may go.
        store._retention()
        store._commit()
        assert store._conn.execute("SELECT COUNT(*) FROM frames").fetchone()[0] == 120

        store._downsample(store.tiers[1])
        store._commit()
        store._retention()
        store._commit()
        remaining = store._conn.execute("SELECT MIN(ts) FROM frames").fetchone()[0]
        watermark = store._meta_int("ds_wm_10s")
        if remaining is not None:
            assert remaining >= watermark - 10_000, "deleted past the watermark"


# --------------------------------------------------------------------------
# gaps and crash classification
# --------------------------------------------------------------------------

def test_runtime_gap_is_recorded_as_an_event():
    with TempStore(gap_threshold=5.0) as store:
        t = time.time() - 300
        push(store, frame_at(t, {"A": 1.0}))
        push(store, frame_at(t + 120, {"A": 2.0}))
        events = store.query_events(kind="gap")
        assert len(events) == 1, events
        assert events[0]["subtype"] == "stall"
        assert abs(events[0]["detail"]["gap_seconds"] - 120) < 1


def test_restart_gap_is_reported_once_not_twice():
    """The startup check classifies the hole between runs. The first frame of
    the new run must not then trip the runtime-stall detector and file a second
    event for the same gap."""
    holder = TempStore(gap_threshold=5.0)
    store = holder.__enter__()
    try:
        t = time.time() - 600
        push(store, frame_at(t, {"A": 1.0}))
        # Simulate the process coming back up: rerun the startup sequence,
        # then write the first frame of the new run well after the old one.
        store._restore_layout()
        store._startup_gap_check()
        store._last_frame_ms = None
        push(store, frame_at(time.time(), {"A": 2.0}))
        gaps = store.query_events(kind="gap")
        assert len(gaps) <= 1, f"gap reported {len(gaps)} times: {[g['subtype'] for g in gaps]}"
    finally:
        holder.__exit__()


def test_kernel_power_41_after_boot_reads_as_dirty():
    """Event 41 is stamped by the boot that *follows* the crash, a few seconds
    after LastBootUpTime. Matching it against the gap interval instead of the
    boot would report every crash as clean."""
    last_frame = 1000.0
    boot = 2000.0
    facts = SystemFacts(
        boot_ts=boot,
        boot_method="cim",
        events=[PowerEvent(id=41, ts=boot + 5, bugcheck=0)],
    )
    verdict = classify_gap(last_frame, boot + 60, facts)
    assert verdict.subtype == "dirty", verdict
    assert verdict.severity == "critical"
    assert verdict.detail["cause"] == "power_loss_or_hard_reset"


def test_bugcheck_code_is_reported_when_present():
    facts = SystemFacts(
        boot_ts=2000.0,
        boot_method="cim",
        events=[PowerEvent(id=41, ts=2005.0, bugcheck=0x133)],
    )
    verdict = classify_gap(1000.0, 2060.0, facts)
    assert verdict.detail["cause"] == "bugcheck"
    assert verdict.detail["bugcheck_code"] == 0x133


def test_clean_shutdown_event_reads_as_clean():
    facts = SystemFacts(
        boot_ts=2000.0,
        boot_method="cim",
        events=[PowerEvent(id=1074, ts=1500.0, provider="User32")],
    )
    verdict = classify_gap(1000.0, 2060.0, facts)
    assert verdict.subtype == "clean", verdict


def test_gap_without_a_reboot_is_a_process_gap():
    facts = SystemFacts(boot_ts=500.0, boot_method="cim", events=[])
    verdict = classify_gap(1000.0, 1600.0, facts)
    assert verdict.subtype == "process", verdict
    assert verdict.severity == "info"


def test_unreadable_event_log_is_unknown_never_clean():
    """Absence of evidence is not evidence of a clean shutdown."""
    facts = SystemFacts(boot_ts=2000.0, boot_method="cim", events=None)
    verdict = classify_gap(1000.0, 2060.0, facts)
    assert verdict.subtype == "unknown", verdict


def test_missing_boot_time_is_unknown():
    facts = SystemFacts(boot_ts=None, boot_method="unavailable", events=[])
    verdict = classify_gap(1000.0, 2000.0, facts)
    assert verdict.subtype == "unknown", verdict


# --------------------------------------------------------------------------
# query behaviour
# --------------------------------------------------------------------------

def test_tier_auto_falls_back_when_the_range_predates_full_resolution():
    with TempStore(statics=StaticRegistry(enabled=False)) as store:
        base = (int(time.time()) // 60) * 60 - 3600
        for i in range(120):
            store._write_frame(frame_at(base + i, {"A": float(i)}))
        store._commit()
        store._downsample(Tier("1m", "frames_1m", 60_000, 10**12))
        store._commit()
        # A 30-day window cannot be served at 1 Hz within the point budget.
        out = store.query_history([k("A")], base - 30 * 86400, base + 3600, tier="auto")
        assert out["tier"] == "1m", out["tier"]


def test_young_database_still_serves_the_default_hour_query():
    """A database minutes old has no coarse tiers yet. Insisting a tier fully
    cover the window drops through to an empty 1m table and returns nothing,
    which makes the dashboard look broken on every fresh start."""
    with TempStore(statics=StaticRegistry(enabled=False)) as store:
        now = time.time()
        for i in range(30):
            store._write_frame(frame_at(now - 30 + i, {"A": float(i)}))
        store._commit()
        out = store.query_history([k("A")], now - 3600, now, tier="auto")
        assert out["tier"] == "1s", out["tier"]
        assert out["count"] == 30, out["count"]


def test_result_is_strided_rather_than_truncated():
    with TempStore(statics=StaticRegistry(enabled=False)) as store:
        base = time.time() - 500
        for i in range(400):
            store._write_frame(frame_at(base + i, {"A": float(i)}))
        store._commit()
        out = store.query_history([k("A")], base - 10, base + 500, tier="1s", max_points=100)
        assert out["count"] <= 100, out["count"]
        assert out["stride"] > 1 and out["truncated"] is True
        # Strided, so it still spans the whole window rather than stopping early.
        assert out["ts"][-1] - out["ts"][0] > 350


def test_unknown_sensor_returns_nulls_not_an_error():
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0}))
        out = store.query_history([k("A"), k("Nope")], t - 10, t + 10, tier="1s")
        assert out["series"][k("Nope")] == [None]
        assert out["sensors"][1]["known"] is False


# --------------------------------------------------------------------------
# durability settings
# --------------------------------------------------------------------------

def test_pragmas_are_what_the_brief_asks_for():
    with TempStore() as store:
        journal = store._conn.execute("PRAGMA journal_mode").fetchone()[0]
        sync = store._conn.execute("PRAGMA synchronous").fetchone()[0]
        assert journal.lower() == "wal", journal
        assert sync == 2, f"synchronous should be FULL (2), got {sync}"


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
