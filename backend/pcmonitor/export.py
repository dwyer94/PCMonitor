"""CSV export of recorded history.

The one job this file has is to write down what happened without adding
anything. Four decisions carry that, and each of them is a place where the
convenient answer is a lie:

* **An absent reading is an empty field.** Not ``0``, not ``NaN``, not the
  previous value carried forward. A fan at 0 RPM is the alarm this project was
  built to catch; a fan LHM dropped for one poll is not, and a CSV that spells
  both ``0`` destroys the distinction that the whole storage layer preserves.
  Empty is the only encoding a spreadsheet reads as "nothing here" rather than
  as a number.
* **A gap is a jump in the timestamp column, not a run of empty rows.** Nothing
  is synthesised for time the backend was not recording — there is simply no
  row. So an empty field means "this sensor was absent from a frame that *was*
  recorded", and a hole in the timestamps means "nothing was recorded at all".
  Two different failures, two different shapes, and the events export says
  which kind of gap it was.
* **Two time columns.** ``time`` is local ISO-8601 *with its UTC offset*, which
  is what makes a post-mortem readable by a human who remembers the incident in
  local time and correct across a DST boundary, since every row is formatted at
  its own instant. ``epoch`` is the float seconds the database actually stores,
  and is the column to trust when the two ever disagree.
* **The header names a sensor by its full key**, with the unit appended in
  brackets when there is one. Nothing is renamed to be pretty: the key is what
  ``/api/history`` takes back, so a column can be traced to the sensor it came
  from without a lookup table.

A strided export says so in its filename rather than only in a header, because
the filename is the part that survives being downloaded.
"""

from __future__ import annotations

import csv
import json
from datetime import datetime
from typing import Any, Iterable, Iterator, Sequence

from .storage import ExportPlan

#: Rows batched into one yielded chunk. Starlette drains a sync generator
#: through its thread pool one item at a time, so yielding per row would pay a
#: thread hop 86,400 times for a day of full-resolution history.
CHUNK_ROWS = 256

#: A UTF-8 byte-order mark, and a deliberate concession to one program.
#:
#: Excel on Windows opens a BOM-less UTF-8 CSV as the system code page, which
#: turns every ``°C`` column header into ``Â°C``. This machine is a Windows
#: desktop and its operator will double-click the file. The cost is that
#: ``pandas.read_csv`` needs ``encoding="utf-8-sig"`` to avoid a first column
#: named ``﻿time`` — a one-word fix for a reader who can make it, against
#: mojibake for one who cannot.
BOM = "﻿"


def column_name(sensor: dict[str, Any]) -> str:
    """``hardware|type|sensor`` as-is, plus the unit when there is one.

    44 sensors on this machine report an empty unit, and for those the bracket
    is omitted rather than left blank — an empty ``[]`` would read as a unit
    that failed to load rather than as one that does not exist.
    """
    unit = (sensor.get("unit") or "").strip()
    return f"{sensor['key']} [{unit}]" if unit else str(sensor["key"])


def format_value(value: float | None) -> str:
    """A reading, or the empty string for absence. See the module docstring."""
    if value is None:
        return ""
    # repr() is the shortest string that round-trips back to the same float,
    # which is what a stored float32 deserves. Format specifiers would either
    # invent precision or, with %g, silently switch a large fan reading to
    # exponent notation partway down the column.
    return repr(value)


def format_time(ts: float) -> str:
    """Local ISO-8601 with the offset that was in force at *that* instant."""
    return datetime.fromtimestamp(ts).astimezone().isoformat(timespec="milliseconds")


def _stamp(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%Y%m%d-%H%M%S")


def filename_for(plan: ExportPlan) -> str:
    """A name that carries the range and, when it matters, the honesty warning."""
    parts = [
        "pcmonitor",
        _stamp(plan.from_ts),
        "to",
        _stamp(plan.to_ts),
        plan.tier,
    ]
    if plan.stride > 1:
        parts.append(f"strided{plan.stride}")
    return "-".join(parts) + ".csv"


class _Buffer:
    """A file-like sink for ``csv.writer`` that hands back what was written."""

    def __init__(self) -> None:
        self._parts: list[str] = []

    def write(self, text: str) -> int:
        self._parts.append(text)
        return len(text)

    def take(self) -> str:
        out = "".join(self._parts)
        self._parts.clear()
        return out


def _writer(buffer: _Buffer) -> Any:
    # \r\n is what RFC 4180 asks for and what Excel is happiest with; the
    # quoting rules are the csv module's problem rather than ours, which is why
    # this does not build lines by joining on commas. Sensor keys contain
    # pipes, hashes, parentheses and — on one DIMM here — junk out of the SPD.
    return csv.writer(buffer, lineterminator="\r\n")


def iter_csv(plan: ExportPlan) -> Iterator[str]:
    """The whole file, in chunks, header first."""
    buffer = _Buffer()
    buffer.write(BOM)
    writer = _writer(buffer)
    writer.writerow(["time", "epoch", *(column_name(s) for s in plan.sensors)])
    yield buffer.take()

    pending = 0
    for ts, values in plan.iter_rows():
        writer.writerow([format_time(ts), repr(ts), *(format_value(v) for v in values)])
        pending += 1
        if pending >= CHUNK_ROWS:
            pending = 0
            yield buffer.take()
    tail = buffer.take()
    if tail:
        yield tail


EVENT_COLUMNS = [
    "id",
    "time",
    "epoch",
    "end_time",
    "end_epoch",
    "duration_seconds",
    "kind",
    "subtype",
    "severity",
    "sensor_key",
    "message",
    "detail",
]


def iter_events_csv(events: Sequence[dict[str, Any]]) -> Iterator[str]:
    """The markers, in the same shape the history view draws them.

    Exported alongside the readings rather than instead of them, because the
    readings alone cannot say whether a hole in the timestamps was a clean
    reboot or an unclean one — and that distinction is the reason the crash
    detection exists at all. ``detail`` keeps its JSON verbatim in one field:
    it holds the process snapshot, and flattening a post-mortem's "what was
    running" into columns would either lose it or invent a schema for it.
    """
    buffer = _Buffer()
    buffer.write(BOM)
    writer = _writer(buffer)
    writer.writerow(EVENT_COLUMNS)
    for event in events:
        ts = float(event["ts"])
        end = event.get("ts_end")
        detail = event.get("detail")
        writer.writerow(
            [
                event.get("id", ""),
                format_time(ts),
                repr(ts),
                format_time(float(end)) if end is not None else "",
                repr(float(end)) if end is not None else "",
                repr(round(float(end) - ts, 3)) if end is not None else "",
                event.get("kind", ""),
                event.get("subtype") or "",
                event.get("severity", ""),
                event.get("sensor_key") or "",
                event.get("message") or "",
                json.dumps(detail, default=str) if detail else "",
            ]
        )
    yield buffer.take()


def events_filename(from_ts: float, to_ts: float) -> str:
    return f"pcmonitor-events-{_stamp(from_ts)}-to-{_stamp(to_ts)}.csv"


def collect(chunks: Iterable[str]) -> str:
    """The whole export as one string. For tests, and for nothing else."""
    return "".join(chunks)
