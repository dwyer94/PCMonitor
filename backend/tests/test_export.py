"""CSV export tests.

Run directly, no pytest:  .venv/Scripts/python.exe tests/test_export.py

An export is the one artefact of this project that outlives the process that
made it, so what it must not do is quietly disagree with the database. These
target exactly that:

* an absent reading is an **empty field** — never 0, never the previous value,
  never the string "None". A fan at 0 RPM is the alarm; a fan LHM dropped for a
  poll is not, and a spreadsheet cannot tell them apart afterwards;
* a **gap is a jump in the timestamp column**, so nothing is invented for time
  that was not recorded, and the events export says what kind of gap it was;
* a static sensor exports as its **constant**, matching what the chart draws —
  the two share one implementation so they cannot drift;
* a **strided** export says so in its filename, because a CSV that dropped four
  rows in five without mentioning it is the same lie as a dashboard that looks
  live;
* the CSV is quoted properly, because sensor keys carry pipes, hashes,
  parentheses and — on one DIMM here — junk straight out of the SPD.
"""

from __future__ import annotations

import csv
import io
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pcmonitor.export import (  # noqa: E402
    collect,
    column_name,
    events_filename,
    filename_for,
    format_time,
    format_value,
    iter_csv,
    iter_events_csv,
)
from pcmonitor.models import Frame, HardwareType, Reading, SensorType, Unit  # noqa: E402
from pcmonitor.statics import StaticRegistry  # noqa: E402
from pcmonitor.storage import SCHEMA, HistoryStore  # noqa: E402


# --------------------------------------------------------------------------
# helpers — the same shape test_storage.py uses
# --------------------------------------------------------------------------

def reading(sensor: str, value, unit=Unit.CELSIUS) -> Reading:
    return Reading(
        hardware="CPU",
        hardware_type=HardwareType.CPU,
        sensor=sensor,
        sensor_type=SensorType.TEMPERATURE,
        unit=unit,
        value=value,
    )


def frame_at(ts: float, values: dict[str, float | None]) -> Frame:
    frame = Frame(ts=ts)
    for name, value in values.items():
        frame.add(reading(name, value))
    return frame


def k(name: str) -> str:
    return f"CPU|Temperature|{name}"


class TempStore:
    def __init__(self, **kwargs):
        self.dir = Path(tempfile.mkdtemp(prefix="pcmon-export-"))
        kwargs.setdefault("crash_detection", False)
        kwargs.setdefault("maintenance_interval", 1e9)
        kwargs.setdefault("statics", StaticRegistry(min_samples=3))
        self.store = HistoryStore(self.dir / "history.db", **kwargs)

    def __enter__(self) -> HistoryStore:
        store = self.store
        store._conn = store._connect(writer=True)
        store._conn.executescript(SCHEMA)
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


def settle(store: HistoryStore) -> None:
    """Flush per-sensor stats to disk.

    The writer thread does this on its maintenance timer; these tests drive the
    writer synchronously and never reach it. It matters here and not in
    test_storage.py because the export reads *units* and *static constants* out
    of `sensor_stats`, so without this every column is unitless and every static
    sensor reads as absent."""
    store._persist_statics()
    store._commit()


def rows_of(text: str) -> list[list[str]]:
    return list(csv.reader(io.StringIO(text.lstrip("﻿"), newline="")))


def export(store: HistoryStore, keys, lo, hi, **kwargs) -> list[list[str]]:
    plan = store.export_series(keys, lo, hi, **kwargs)
    return rows_of(collect(iter_csv(plan)))


# --------------------------------------------------------------------------
# what a value means
# --------------------------------------------------------------------------

def test_absent_reading_is_an_empty_field_not_a_zero():
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.5, "B": 2.5}))
        push(store, frame_at(t + 1, {"A": 0.0}))  # a genuine zero, and B gone
        settle(store)
        rows = export(store, [k("A"), k("B")], t - 10, t + 10, tier="1s")
        assert rows[0] == ["time", "epoch", "CPU|Temperature|A [°C]", "CPU|Temperature|B [°C]"]
        assert rows[1][2:] == ["1.5", "2.5"], rows[1]
        # The distinction the whole storage layer exists to keep.
        assert rows[2][2:] == ["0.0", ""], rows[2]


def test_absence_is_never_the_word_none():
    """`str(None)` in a CSV column is a value a spreadsheet will happily sort."""
    assert format_value(None) == ""
    assert "None" not in format_value(None)
    assert format_value(0.0) == "0.0"


def test_a_gap_is_a_jump_in_the_timestamps_not_empty_rows():
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0}))
        push(store, frame_at(t + 600, {"A": 2.0}))  # ten minutes of nothing
        rows = export(store, [k("A")], t - 10, t + 700, tier="1s")
        assert len(rows) == 3, rows  # header + two readings, nothing invented
        assert float(rows[2][1]) - float(rows[1][1]) > 500


def test_static_sensor_exports_its_constant_like_the_chart_draws_it():
    """A static sensor is dropped from the packed blob because its value cannot
    change. That makes it a constant for those frames, not a hole — and the CSV
    has to agree with the chart, which is why both go through `_describe`."""
    with TempStore() as store:
        t = time.time()
        for i in range(8):
            push(store, frame_at(t + i, {"Const": 42.0, "Moves": float(i)}))
        assert k("Const") in store.statics.static_keys
        settle(store)
        rows = export(store, [k("Const")], t - 10, t + 20, tier="1s")
        values = [r[2] for r in rows[1:]]
        assert values and all(v == "42.0" for v in values), values

        query = store.query_history([k("Const")], t - 10, t + 20, tier="1s")
        assert [float(v) for v in values] == query["series"][k("Const")]


def test_unknown_sensor_is_all_empty_fields_rather_than_a_missing_column():
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0}))
        rows = export(store, [k("A"), k("Never")], t - 10, t + 10, tier="1s")
        assert rows[0][3] == "CPU|Temperature|Never"  # no unit: no empty bracket
        assert rows[1][3] == ""


# --------------------------------------------------------------------------
# saying what it did
# --------------------------------------------------------------------------

def test_striding_is_disclosed_in_the_plan_and_the_filename():
    with TempStore() as store:
        t = time.time()
        for i in range(20):
            push(store, frame_at(t + i, {"A": float(i)}))
        plan = store.export_series([k("A")], t - 1, t + 30, tier="1s", max_rows=5)
        assert plan.stride == 4, plan.stride
        assert plan.rows == 5, plan.rows
        assert "strided4" in filename_for(plan)
        rows = rows_of(collect(iter_csv(plan)))
        assert len(rows) == 6, len(rows)  # header + 5
        # First of each stride group, not an average and not the last.
        assert [r[2] for r in rows[1:]] == ["0.0", "4.0", "8.0", "12.0", "16.0"]


def test_an_unstrided_export_does_not_shout_about_it():
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0}))
        plan = store.export_series([k("A")], t - 10, t + 10, tier="1s")
        assert plan.stride == 1
        assert "strided" not in filename_for(plan)
        assert plan.tier in filename_for(plan)


def test_row_count_in_the_plan_matches_the_rows_written():
    with TempStore() as store:
        t = time.time()
        for i in range(37):
            push(store, frame_at(t + i, {"A": float(i)}))
        plan = store.export_series([k("A")], t - 1, t + 40, tier="1s", max_rows=10)
        rows = rows_of(collect(iter_csv(plan)))
        assert len(rows) - 1 == plan.rows, (len(rows) - 1, plan.rows)


def test_empty_range_still_produces_a_header():
    """A file with a header and no rows says "nothing was recorded then". A file
    with nothing at all says "the export broke"."""
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0}))
        rows = export(store, [k("A")], t - 7200, t - 3600, tier="1s")
        assert len(rows) == 1 and rows[0][0] == "time"


# --------------------------------------------------------------------------
# the file itself
# --------------------------------------------------------------------------

def test_keys_with_awkward_characters_are_quoted_not_mangled():
    plan_columns = [
        {"key": 'Micron - CP16G64C38U5W, (#3)|Load|Memory "Used"', "unit": "%"},
        {"key": "ITE IT8696E|Fan|Fan #1", "unit": "RPM"},
    ]
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\r\n")
    writer.writerow(["time", "epoch", *(column_name(c) for c in plan_columns)])
    parsed = rows_of(buffer.getvalue())[0]
    assert parsed[2] == 'Micron - CP16G64C38U5W, (#3)|Load|Memory "Used" [%]'
    assert parsed[3] == "ITE IT8696E|Fan|Fan #1 [RPM]"


def test_time_column_carries_an_offset_and_the_epoch_column_is_the_truth():
    stamp = format_time(1786497300.5)
    assert "T" in stamp
    # An offset, or Z for UTC. Without one, a post-mortem timestamp cannot be
    # lined up with anything else on the machine.
    assert stamp[-6] in "+-" or stamp.endswith("Z"), stamp
    with TempStore() as store:
        t = 1786497300.5
        push(store, frame_at(t, {"A": 1.0}))
        rows = export(store, [k("A")], t - 5, t + 5, tier="1s")
        assert abs(float(rows[1][1]) - t) < 0.01


def test_crlf_line_endings():
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0}))
        plan = store.export_series([k("A")], t - 5, t + 5, tier="1s")
        text = collect(iter_csv(plan))
        assert text.endswith("\r\n") and text.count("\r\n") == 2, repr(text[-40:])


def test_a_bom_leads_the_file_so_excel_reads_the_degree_signs():
    """Without it, every `°C` column header opens in Excel as `Â°C`. The file
    is UTF-8 either way; the BOM is what makes Excel believe it."""
    with TempStore() as store:
        t = time.time()
        push(store, frame_at(t, {"A": 1.0}))
        settle(store)
        text = collect(iter_csv(store.export_series([k("A")], t - 5, t + 5, tier="1s")))
        assert text.startswith("﻿"), repr(text[:20])
        assert text.encode("utf-8").startswith(b"\xef\xbb\xbf")
        assert "°C" in text
        # And it is exactly one, at the very front — not one per chunk.
        assert text.count("﻿") == 1
        events = collect(iter_events_csv([]))
        assert events.startswith("﻿")


def test_generator_closes_its_connection_when_abandoned():
    """A client that cancels a download mid-stream must not leak the read
    connection the plan opened."""
    with TempStore() as store:
        t = time.time()
        for i in range(600):
            push(store, frame_at(t + i, {"A": float(i)}))
        plan = store.export_series([k("A")], t - 1, t + 700, tier="1s")
        chunks = iter_csv(plan)
        next(chunks)
        next(chunks)
        chunks.close()  # what Starlette does when the client goes away
        # The proof it closed: the file can be exported again from scratch.
        assert len(export(store, [k("A")], t - 1, t + 700, tier="1s")) == 601


# --------------------------------------------------------------------------
# events
# --------------------------------------------------------------------------

def test_events_export_keeps_the_gap_subtype_and_the_snapshot():
    events = [
        {
            "id": 3,
            "ts": 1786247802.141,
            "ts_end": 1786484486.66,
            "kind": "gap",
            "subtype": "dirty",
            "severity": "critical",
            "sensor_key": None,
            "message": "Unclean shutdown — 2.7d of history missing",
            "detail": {"bugcheck_code": 0, "cause": "power_loss_or_hard_reset"},
        }
    ]
    rows = rows_of(collect(iter_events_csv(events)))
    header, row = rows[0], rows[1]
    fields = dict(zip(header, row))
    assert fields["subtype"] == "dirty"
    assert fields["severity"] == "critical"
    assert float(fields["duration_seconds"]) > 200_000
    assert "power_loss_or_hard_reset" in fields["detail"]


def test_open_ended_event_leaves_the_end_columns_empty():
    events = [
        {
            "id": 9,
            "ts": 1786497300.0,
            "ts_end": None,
            "kind": "alert",
            "subtype": "threshold",
            "severity": "critical",
            "sensor_key": "ITE IT8696E|Fan|Fan #1",
            "message": "still going",
            "detail": None,
        }
    ]
    fields = dict(zip(*rows_of(collect(iter_events_csv(events)))[:2]))
    assert fields["end_time"] == "" and fields["end_epoch"] == ""
    assert fields["duration_seconds"] == ""
    assert fields["detail"] == ""


def test_events_filename_names_the_range():
    name = events_filename(1786497300.0, 1786500900.0)
    assert name.startswith("pcmonitor-events-") and name.endswith(".csv")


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
