"""Packed-frame history storage.

One row per **sample frame**, not one per sensor per sample. The obvious schema
— a row per reading — is 242 sensors x 86,400 seconds = 21M rows a day at a
sustained 242 inserts/sec, which cannot be durably committed and would cost
hundreds of megabytes a day in row overhead alone. Here a frame is a float32
array in layout order, and a ``layouts`` table maps blob position to sensor
identity.

Rules that keep old frames readable:

* **A blob position never shifts.** When the sensor set changes, a *new* layout
  row is written and subsequent frames reference it. Frames already on disk keep
  pointing at the layout they were written under.
* **NaN means the sensor was absent from that frame**, and it is emphatically
  not zero. A fan reading 0 RPM is the alert this project exists to raise; a
  fan that stopped being reported is a different fact entirely.
* **The layout does not churn.** LHM occasionally drops a sensor for a poll or
  two. Rebuilding the layout on every flap would litter the table with
  near-identical layouts, so a frame missing a known sensor simply stores NaN,
  and the layout is only rebuilt when genuinely new keys appear, when a sensor
  is reclassified static, or when a sensor has been gone long enough to prune.

Durability is one commit per second with ``synchronous=FULL`` in WAL mode: a
real fsync, so a hard power loss costs at most the last second. At roughly one
transaction per second SQLite does not notice the cost — which is the whole
point of packing frames rather than readings.

All writing happens on **one dedicated thread**. The poll loop's listener only
drops a frame onto a queue, so an fsync can never stall sampling or the event
loop, and SQLite only ever sees a single writer. Reads open their own
short-lived connections; WAL lets them run concurrently with the writer.
"""

from __future__ import annotations

import json
import logging
import math
import queue
import sqlite3
import struct
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

from .crash import SystemFacts, classify_gap, collect_system_facts
from .models import Frame
from .statics import StaticRegistry

log = logging.getLogger("pcmonitor.storage")

NAN = float("nan")
_F32 = struct.Struct("<f")
#: Largest magnitude representable in float32; values beyond it saturate.
_F32_MAX = 3.4028234663852886e38

#: Sentinel pushed onto the queue to stop the writer thread.
_STOP = object()


@dataclass(slots=True)
class EventJob:
    """An event handed to the writer thread by somebody else.

    Events ride the same queue as frames rather than taking a second write path.
    That keeps the one-writer-thread rule intact and, because the writer commits
    everything pending together, an alert and the frame that triggered it land
    in the same transaction.
    """

    ts_ms: int
    kind: str
    subtype: str | None
    severity: str
    message: str
    detail: dict[str, Any] | None = None
    ts_end_ms: int | None = None
    sensor_key: str | None = None


@dataclass(slots=True)
class CloseEventJob:
    """Stamp ``ts_end`` on the newest open event for a rule.

    An alert is a span, not an instant: the history view wants to shade the
    period a sensor was in breach. The row is found by rule id out of ``detail``
    rather than by an id handed back to the caller, because the writer thread is
    asynchronous and has no way to return one.
    """

    kind: str
    rule_id: str
    ts_end_ms: int


@dataclass(frozen=True, slots=True)
class Tier:
    #: Public name, as accepted by ``?tier=`` on the history endpoint.
    name: str
    table: str
    #: Averaging window in ms. 0 marks the full-resolution tier.
    bucket_ms: int
    retain_ms: int

    @property
    def is_full(self) -> bool:
        return self.bucket_ms == 0


def build_tiers(
    full_hours: float = 24,
    ten_second_days: float = 7,
    minute_days: float = 400,
) -> list[Tier]:
    return [
        Tier("1s", "frames", 0, int(full_hours * 3600 * 1000)),
        Tier("10s", "frames_10s", 10_000, int(ten_second_days * 86400 * 1000)),
        Tier("1m", "frames_1m", 60_000, int(minute_days * 86400 * 1000)),
    ]


@dataclass(slots=True)
class ExportPlan:
    """Everything an export knows about itself before it writes a byte.

    Settled up front because the answers have to appear on the outside of the
    file: a caller naming a download ``…-10s-strided3.csv`` cannot discover the
    stride halfway through sending it, and a CSV that quietly dropped four rows
    in five would be the same class of lie as a dashboard that looks live.
    """

    tier: str
    bucket_seconds: float | None
    from_ts: float
    to_ts: float
    #: 1 means every row. Above that, one row in ``stride`` was kept.
    stride: int
    #: Rows the generator will actually yield, after striding.
    rows: int
    sensors: list[dict[str, Any]]
    iter_rows: Callable[[], Iterable[tuple[float, list[float | None]]]]


SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS layouts (
    layout_id    INTEGER PRIMARY KEY AUTOINCREMENT,
    created_ts   REAL NOT NULL,
    sensor_count INTEGER NOT NULL,
    fingerprint  TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS layout_sensors (
    layout_id     INTEGER NOT NULL,
    sensor_index  INTEGER NOT NULL,
    key           TEXT NOT NULL,
    hardware      TEXT,
    hardware_type TEXT,
    sensor        TEXT,
    sensor_type   TEXT,
    unit          TEXT,
    PRIMARY KEY (layout_id, sensor_index)
);

-- `vals` rather than `values`: the latter is a reserved word in SQLite and
-- would need quoting in every statement that touches it.
CREATE TABLE IF NOT EXISTS frames (
    ts        INTEGER PRIMARY KEY,
    layout_id INTEGER NOT NULL,
    vals      BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS frames_10s (
    ts        INTEGER PRIMARY KEY,
    layout_id INTEGER NOT NULL,
    n         INTEGER NOT NULL,
    vals      BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS frames_1m (
    ts        INTEGER PRIMARY KEY,
    layout_id INTEGER NOT NULL,
    n         INTEGER NOT NULL,
    vals      BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS sensor_stats (
    key         TEXT PRIMARY KEY,
    hardware    TEXT,
    sensor      TEXT,
    sensor_type TEXT,
    unit        TEXT,
    samples     INTEGER NOT NULL DEFAULT 0,
    first_value REAL,
    min_value   REAL,
    max_value   REAL,
    changed     INTEGER NOT NULL DEFAULT 0,
    first_seen  REAL,
    last_seen   REAL
);

CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         INTEGER NOT NULL,
    ts_end     INTEGER,
    kind       TEXT NOT NULL,
    subtype    TEXT,
    severity   TEXT NOT NULL DEFAULT 'info',
    sensor_key TEXT,
    message    TEXT,
    detail     TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind, ts);

-- Periodic size samples. Growth has to be *measured* over a window: dividing
-- total size by uptime charges the file's whole fixed overhead to the first few
-- minutes and reports absurd daily rates.
CREATE TABLE IF NOT EXISTS growth_samples (
    ts         INTEGER PRIMARY KEY,
    file_bytes INTEGER NOT NULL,
    frames     INTEGER NOT NULL
);
"""


def _db_bytes(conn: sqlite3.Connection) -> int:
    """Database size from SQLite's own page count.

    Not ``os.stat``: Windows serves the size from the directory entry, which is
    not updated while another process holds the file open, so polling it
    returns the same stale number for minutes at a time. ``page_count`` is
    authoritative and costs nothing.
    """
    page_count = conn.execute("PRAGMA page_count").fetchone()[0]
    page_size = conn.execute("PRAGMA page_size").fetchone()[0]
    return int(page_count) * int(page_size)


def _f32_round(value: float) -> float:
    """Trim the float64 noise left by widening a float32.

    52.8 stored as float32 and read back as a Python float prints as
    52.7999992370605. Those digits are an artefact of the widening, not
    measurement: float32 carries about seven significant digits, so formatting
    to seven and back recovers the value that was actually stored. Nothing real
    is lost, and a 5,000-point response gets a great deal smaller.

    This is not display rounding — decimal places remain a property of the unit
    and stay the frontend's business.
    """
    return float(f"{value:.7g}")


def _fingerprint(keys: Sequence[str]) -> str:
    import hashlib

    h = hashlib.blake2b(digest_size=16)
    for key in keys:
        h.update(key.encode("utf-8"))
        h.update(b"\x00")
    return h.hexdigest()


class HistoryStore:
    """Owns the SQLite file, the writer thread and the query helpers."""

    def __init__(
        self,
        path: Path,
        *,
        enabled: bool = True,
        commit_interval: float = 1.0,
        tiers: list[Tier] | None = None,
        statics: StaticRegistry | None = None,
        queue_max: int = 3600,
        gap_threshold: float = 15.0,
        prune_absent_hours: float = 6.0,
        maintenance_interval: float = 60.0,
        max_buckets_per_pass: int = 4000,
        crash_detection: bool = True,
    ) -> None:
        self.path = Path(path)
        self.enabled = enabled
        self.commit_interval = commit_interval
        self.tiers = tiers or build_tiers()
        self.statics = statics or StaticRegistry()
        self.gap_threshold_ms = int(gap_threshold * 1000)
        self.prune_absent_ms = int(prune_absent_hours * 3600 * 1000)
        self.maintenance_interval = maintenance_interval
        self.max_buckets_per_pass = max_buckets_per_pass
        self.crash_detection = crash_detection

        self._queue: queue.Queue[Any] = queue.Queue(maxsize=queue_max)
        self._thread: threading.Thread | None = None
        self._conn: sqlite3.Connection | None = None

        # --- writer-thread state (touched only by the writer) -------------
        self._layout_id: int | None = None
        self._layout_keys: list[str] = []
        self._layout_index: dict[str, int] = {}
        self._last_seen_ms: dict[str, int] = {}
        self._packers: dict[int, struct.Struct] = {}
        self._layout_cache: dict[int, list[str]] = {}
        self._index_maps: dict[tuple[int, int], list[int]] = {}
        self._last_frame_ms: int | None = None
        self._pending = 0
        self._last_commit = 0.0
        self._last_maintenance = 0.0

        # --- counters read from other threads ------------------------------
        self.frames_written = 0
        self.frames_dropped = 0
        self.events_written = 0
        self.events_dropped = 0
        self.commits = 0
        self.startup_gap: dict[str, Any] | None = None
        self.last_error: str | None = None

    # ------------------------------------------------------------------ #
    # lifecycle
    # ------------------------------------------------------------------ #

    def open(self) -> None:
        if not self.enabled:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._thread = threading.Thread(
            target=self._run, name="pcmonitor-history", daemon=True
        )
        self._thread.start()

    def close(self, timeout: float = 15.0) -> None:
        if self._thread is None:
            return
        try:
            self._queue.put(_STOP, timeout=2.0)
        except queue.Full:  # pragma: no cover - queue drained by the writer
            pass
        self._thread.join(timeout=timeout)
        self._thread = None

    def record(self, frame: Frame, health: Any = None) -> None:
        """Poller listener. Must not block — it runs on the event loop."""
        if not self.enabled:
            return
        try:
            self._queue.put_nowait(frame)
        except queue.Full:
            # Only reachable if the disk has stalled for the length of the
            # entire queue. Counted and surfaced rather than silently ignored.
            self.frames_dropped += 1

    # ------------------------------------------------------------------ #
    # public event writes
    # ------------------------------------------------------------------ #

    def add_event(
        self,
        ts: float,
        kind: str,
        subtype: str | None = None,
        severity: str = "info",
        message: str = "",
        detail: dict[str, Any] | None = None,
        ts_end: float | None = None,
        sensor_key: str | None = None,
    ) -> bool:
        """File an event from any thread, without blocking.

        Timestamps are POSIX seconds here and milliseconds in the table, the
        same boundary the rest of the API uses. Returns False if the queue was
        full, which only happens if the disk has stalled for the length of the
        entire buffer; the loss is counted rather than swallowed.
        """
        if not self.enabled:
            return False
        job = EventJob(
            ts_ms=int(ts * 1000),
            kind=kind,
            subtype=subtype,
            severity=severity,
            message=message,
            detail=detail,
            ts_end_ms=int(ts_end * 1000) if ts_end is not None else None,
            sensor_key=sensor_key,
        )
        try:
            self._queue.put_nowait(job)
            return True
        except queue.Full:
            self.events_dropped += 1
            log.error("history queue full; dropped %s event: %s", kind, message)
            return False

    def close_event(self, kind: str, rule_id: str, ts_end: float) -> bool:
        """Close the newest still-open event for a rule. Non-blocking."""
        if not self.enabled:
            return False
        try:
            self._queue.put_nowait(
                CloseEventJob(kind=kind, rule_id=rule_id, ts_end_ms=int(ts_end * 1000))
            )
            return True
        except queue.Full:
            self.events_dropped += 1
            return False

    # ------------------------------------------------------------------ #
    # connection
    # ------------------------------------------------------------------ #

    def _configure(self, conn: sqlite3.Connection, *, writer: bool) -> None:
        # auto_vacuum only takes effect if set before the first table exists,
        # so it goes first. Without it the file never gives space back after
        # retention deletes.
        conn.execute("PRAGMA auto_vacuum=INCREMENTAL")
        conn.execute("PRAGMA journal_mode=WAL")
        # FULL, not NORMAL: an unclean shutdown is exactly the case this
        # history is kept for, so the last second must actually be on the
        # platter. One fsync per second is affordable; per frame would not be.
        conn.execute(f"PRAGMA synchronous={'FULL' if writer else 'NORMAL'}")
        conn.execute("PRAGMA busy_timeout=10000")
        conn.execute("PRAGMA temp_store=MEMORY")

    def _connect(self, *, writer: bool) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, isolation_level=None, timeout=15.0)
        self._configure(conn, writer=writer)
        return conn

    def _read_conn(self) -> sqlite3.Connection:
        conn = self._connect(writer=False)
        conn.row_factory = sqlite3.Row
        return conn

    # ------------------------------------------------------------------ #
    # writer thread
    # ------------------------------------------------------------------ #

    def _run(self) -> None:
        try:
            self._conn = self._connect(writer=True)
            self._conn.executescript(SCHEMA)
            self._load_statics()
            self._restore_layout()
            self._startup_gap_check()
            # The hole between the previous run and this one has now been
            # classified and recorded. Forgetting the old frame timestamp stops
            # the first new frame tripping the runtime-stall detector and
            # filing a second event for the same gap.
            self._last_frame_ms = None
        except Exception as exc:  # noqa: BLE001
            self.last_error = f"history open failed: {exc}"
            log.exception("history store failed to open; history is disabled")
            self.enabled = False
            return

        self._last_commit = time.monotonic()
        self._last_maintenance = time.monotonic()
        stopping = False

        while not stopping:
            try:
                item = self._queue.get(timeout=0.25)
            except queue.Empty:
                item = None

            if item is _STOP:
                stopping = True
            elif item is not None:
                try:
                    self._handle(item)
                except Exception as exc:  # noqa: BLE001 - never kill the writer
                    self.last_error = f"{type(exc).__name__}: {exc}"
                    log.exception("failed to write %s", type(item).__name__)

            now = time.monotonic()
            if self._pending and (stopping or now - self._last_commit >= self.commit_interval):
                self._commit()
            if not stopping and now - self._last_maintenance >= self.maintenance_interval:
                self._last_maintenance = now
                try:
                    self._maintain()
                except Exception as exc:  # noqa: BLE001
                    self.last_error = f"maintenance: {type(exc).__name__}: {exc}"
                    log.exception("history maintenance failed")

        try:
            self._persist_statics()
            self._commit()
            self._maintain()
        except Exception:  # noqa: BLE001
            log.exception("history shutdown flush failed")
        finally:
            if self._conn is not None:
                try:
                    self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                except Exception:  # noqa: BLE001
                    pass
                self._conn.close()
                self._conn = None

    def _handle(self, item: Any) -> None:
        """Dispatch one queue item. Writer thread only."""
        if isinstance(item, EventJob):
            self._add_event(
                item.ts_ms,
                item.kind,
                item.subtype,
                item.severity,
                item.message,
                item.detail,
                ts_end_ms=item.ts_end_ms,
                sensor_key=item.sensor_key,
            )
            self.events_written += 1
        elif isinstance(item, CloseEventJob):
            self._close_event(item)
        else:
            self._write_frame(item)

    def _commit(self) -> None:
        assert self._conn is not None
        if self._conn.in_transaction:
            self._conn.execute("COMMIT")
            self.commits += 1
        self._pending = 0
        self._last_commit = time.monotonic()

    def _begin(self) -> None:
        assert self._conn is not None
        if not self._conn.in_transaction:
            self._conn.execute("BEGIN")

    # --- meta -----------------------------------------------------------

    def _meta_get(self, key: str) -> str | None:
        assert self._conn is not None
        row = self._conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def _meta_int(self, key: str) -> int | None:
        raw = self._meta_get(key)
        return int(raw) if raw is not None else None

    def _meta_set(self, key: str, value: Any) -> None:
        assert self._conn is not None
        self._conn.execute(
            "INSERT INTO meta(key, value) VALUES(?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, str(value)),
        )

    # --- statics --------------------------------------------------------

    def _load_statics(self) -> None:
        assert self._conn is not None
        cur = self._conn.execute(
            "SELECT key, hardware, sensor, sensor_type, unit, samples, first_value, "
            "min_value, max_value, changed, first_seen, last_seen FROM sensor_stats"
        )
        cols = [d[0] for d in cur.description]
        self.statics.load(dict(zip(cols, row)) for row in cur.fetchall())
        if self.statics.static_keys:
            log.info(
                "restored %d sensor stats, %d already classified static",
                len(self.statics.stats),
                len(self.statics.static_keys),
            )

    def _persist_statics(self) -> None:
        assert self._conn is not None
        dirty = self.statics.take_dirty()
        if not dirty:
            return
        self._begin()
        self._conn.executemany(
            "INSERT INTO sensor_stats(key, hardware, sensor, sensor_type, unit, samples, "
            "first_value, min_value, max_value, changed, first_seen, last_seen) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(key) DO UPDATE SET samples=excluded.samples, "
            "first_value=excluded.first_value, min_value=excluded.min_value, "
            "max_value=excluded.max_value, changed=excluded.changed, "
            "last_seen=excluded.last_seen, unit=excluded.unit",
            [
                (
                    s.key, s.hardware, s.sensor, s.sensor_type, s.unit, s.samples,
                    s.first_value, s.min_value, s.max_value, int(s.changed),
                    s.first_seen, s.last_seen,
                )
                for s in dirty
            ],
        )

    # --- layout ---------------------------------------------------------

    def _restore_layout(self) -> None:
        """Adopt the most recent layout so a restart reuses it where possible."""
        assert self._conn is not None
        row = self._conn.execute(
            "SELECT layout_id FROM layouts ORDER BY layout_id DESC LIMIT 1"
        ).fetchone()
        if row is None:
            return
        keys = self._layout_keys_for(row[0])
        if keys:
            self._layout_id = row[0]
            self._layout_keys = keys
            self._layout_index = {k: i for i, k in enumerate(keys)}
        last = self._conn.execute("SELECT MAX(ts) FROM frames").fetchone()
        if last and last[0] is not None:
            self._last_frame_ms = int(last[0])
            # Every key in the restored layout counts as seen at that moment,
            # so a restart does not immediately prune sensors as absent.
            for key in keys:
                self._last_seen_ms[key] = int(last[0])

    def _layout_keys_for(self, layout_id: int) -> list[str]:
        cached = self._layout_cache.get(layout_id)
        if cached is not None:
            return cached
        assert self._conn is not None
        rows = self._conn.execute(
            "SELECT key FROM layout_sensors WHERE layout_id=? ORDER BY sensor_index",
            (layout_id,),
        ).fetchall()
        keys = [r[0] for r in rows]
        self._layout_cache[layout_id] = keys
        return keys

    def _create_layout(self, keys: list[str], frame: Frame, ts: float) -> int:
        assert self._conn is not None
        fp = _fingerprint(keys)
        row = self._conn.execute(
            "SELECT layout_id FROM layouts WHERE fingerprint=?", (fp,)
        ).fetchone()
        if row is not None:
            return int(row[0])

        self._begin()
        cur = self._conn.execute(
            "INSERT INTO layouts(created_ts, sensor_count, fingerprint) VALUES(?,?,?)",
            (ts, len(keys), fp),
        )
        layout_id = int(cur.lastrowid)
        rows = []
        for index, key in enumerate(keys):
            reading = frame.readings.get(key)
            stat = self.statics.stats.get(key)
            rows.append(
                (
                    layout_id,
                    index,
                    key,
                    reading.hardware if reading else (stat.hardware if stat else ""),
                    reading.hardware_type.value if reading else "",
                    reading.sensor if reading else (stat.sensor if stat else ""),
                    reading.sensor_type.value if reading else (stat.sensor_type if stat else ""),
                    reading.unit.value if reading else (stat.unit if stat else ""),
                )
            )
        self._conn.executemany(
            "INSERT INTO layout_sensors(layout_id, sensor_index, key, hardware, "
            "hardware_type, sensor, sensor_type, unit) VALUES(?,?,?,?,?,?,?,?)",
            rows,
        )
        self._layout_cache[layout_id] = list(keys)
        log.info("new history layout %d with %d sensors", layout_id, len(keys))
        return layout_id

    def _ensure_layout(self, frame: Frame, ts_ms: int, statics_changed: bool) -> None:
        static = self.statics.static_keys
        present = [k for k in frame.readings if k not in static]
        for key in present:
            self._last_seen_ms[key] = ts_ms

        if self._layout_id is None:
            keys = sorted(present)
            self._adopt(self._create_layout(keys, frame, ts_ms / 1000.0), keys)
            return

        new_keys = [k for k in present if k not in self._layout_index]
        statics_in_layout = statics_changed and any(k in self._layout_index for k in static)
        prunable = [
            k
            for k in self._layout_keys
            if ts_ms - self._last_seen_ms.get(k, ts_ms) > self.prune_absent_ms
        ]
        # A sensor reclassified from static back to dynamic is caught by the
        # `new_keys` check above: it is present in the frame and absent from
        # the layout, so the layout is rebuilt before this frame is written and
        # the sample that proved it dynamic is the first one recorded.
        if not (new_keys or statics_in_layout or prunable):
            return

        keep = set(self._layout_keys) - set(prunable) - static
        keys = sorted(keep | set(present))
        if keys == self._layout_keys:
            return
        self._adopt(self._create_layout(keys, frame, ts_ms / 1000.0), keys)

    def _adopt(self, layout_id: int, keys: list[str]) -> None:
        self._layout_id = layout_id
        self._layout_keys = keys
        self._layout_index = {k: i for i, k in enumerate(keys)}

    def _packer(self, width: int) -> struct.Struct:
        packer = self._packers.get(width)
        if packer is None:
            packer = struct.Struct(f"<{width}f")
            self._packers[width] = packer
        return packer

    # --- frame write ----------------------------------------------------

    def _write_frame(self, frame: Frame) -> None:
        assert self._conn is not None
        ts_ms = int(frame.ts * 1000)

        statics_changed = self.statics.observe(frame)
        self._ensure_layout(frame, ts_ms, statics_changed)
        if self._layout_id is None or not self._layout_keys:
            return

        if self._last_frame_ms is not None:
            delta = ts_ms - self._last_frame_ms
            if delta > self.gap_threshold_ms:
                self._record_runtime_gap(self._last_frame_ms, ts_ms)
        self._last_frame_ms = ts_ms

        readings = frame.readings
        values = []
        for key in self._layout_keys:
            reading = readings.get(key)
            value = reading.value if reading is not None else None
            # NaN is the absence marker. Positions never move, so a sensor that
            # comes back later resumes writing into the same slot.
            if value is None:
                values.append(NAN)
            elif -_F32_MAX <= value <= _F32_MAX:
                values.append(value)
            else:
                # Saturate rather than let struct raise: one absurd reading
                # from a confused sensor must not cost the whole frame.
                values.append(math.inf if value > 0 else -math.inf)

        blob = self._packer(len(values)).pack(*values)
        self._begin()
        self._conn.execute(
            "INSERT OR REPLACE INTO frames(ts, layout_id, vals) VALUES(?,?,?)",
            (ts_ms, self._layout_id, blob),
        )
        self._pending += 1
        self.frames_written += 1

    # --- events ---------------------------------------------------------

    def _add_event(
        self,
        ts_ms: int,
        kind: str,
        subtype: str | None,
        severity: str,
        message: str,
        detail: dict[str, Any] | None = None,
        ts_end_ms: int | None = None,
        sensor_key: str | None = None,
    ) -> None:
        assert self._conn is not None
        self._begin()
        self._conn.execute(
            "INSERT INTO events(ts, ts_end, kind, subtype, severity, sensor_key, message, detail) "
            "VALUES(?,?,?,?,?,?,?,?)",
            (
                ts_ms,
                ts_end_ms,
                kind,
                subtype,
                severity,
                sensor_key,
                message,
                json.dumps(detail, default=str) if detail else None,
            ),
        )
        self._pending += 1

    def _close_event(self, job: CloseEventJob) -> None:
        """Stamp ``ts_end`` on the newest open event for a rule.

        Matched through ``detail`` rather than a returned row id: the caller
        enqueued the opening event and never learned its id, because the writer
        thread is asynchronous by design. Restricted to rows still open, so a
        rule that has fired repeatedly closes the current span and leaves the
        finished ones alone.
        """
        assert self._conn is not None
        self._begin()
        self._conn.execute(
            "UPDATE events SET ts_end=? WHERE id = ("
            "  SELECT id FROM events"
            "  WHERE kind=? AND ts_end IS NULL"
            "    AND json_extract(detail, '$.rule_id') = ?"
            "  ORDER BY ts DESC LIMIT 1)",
            (job.ts_end_ms, job.kind, job.rule_id),
        )
        self._pending += 1

    def _record_runtime_gap(self, start_ms: int, end_ms: int) -> None:
        """A hole while the process was alive — usually sleep or a wedged source."""
        seconds = (end_ms - start_ms) / 1000.0
        self._add_event(
            start_ms,
            "gap",
            "stall",
            "warning",
            f"{seconds:.0f}s gap while the backend was running "
            "(system sleep, or sampling stalled)",
            {"gap_seconds": round(seconds, 3)},
            ts_end_ms=end_ms,
        )
        log.warning("history gap of %.1fs while running", seconds)

    def _startup_gap_check(self) -> None:
        """Classify the hole between the last recorded frame and now."""
        assert self._conn is not None
        row = self._conn.execute("SELECT MAX(ts) FROM frames").fetchone()
        if row is None or row[0] is None:
            log.info("no prior history; nothing to classify")
            return

        last_ms = int(row[0])
        now = time.time()
        last_ts = last_ms / 1000.0

        if not self.crash_detection:
            return

        facts = collect_system_facts()
        verdict = classify_gap(last_ts, now, facts)

        # A sub-threshold gap across a clean process restart is noise, not news.
        if verdict.subtype == "process" and (now - last_ts) * 1000 < self.gap_threshold_ms:
            return

        self._add_event(
            last_ms,
            "gap",
            verdict.subtype,
            verdict.severity,
            verdict.message,
            verdict.detail,
            ts_end_ms=int(now * 1000),
        )
        self._commit()
        self.startup_gap = {
            "subtype": verdict.subtype,
            "severity": verdict.severity,
            "message": verdict.message,
            **verdict.detail,
        }
        level = logging.ERROR if verdict.subtype == "dirty" else logging.INFO
        log.log(level, "startup gap: %s", verdict.message)

    # ------------------------------------------------------------------ #
    # maintenance: downsampling, retention, vacuum
    # ------------------------------------------------------------------ #

    def _maintain(self) -> None:
        self._persist_statics()
        for tier in self.tiers:
            if not tier.is_full:
                self._downsample(tier)
        self._retention()
        self._commit()
        assert self._conn is not None
        # Hand back pages freed by retention. Bounded so a big delete does not
        # monopolise the writer thread.
        self._conn.execute("PRAGMA incremental_vacuum(2000)")
        self._sample_growth()

    def _sample_growth(self) -> None:
        """Record the database size so growth can be measured, not guessed.

        The WAL is deliberately excluded. It ramps to its high-water mark once
        and then cycles in place, so including it charges a one-off 4 MB to
        whatever window happens to span the ramp — which is precisely the kind
        of bogus rate this sampling exists to avoid.
        """
        assert self._conn is not None
        size = _db_bytes(self._conn)
        now_ms = int(time.time() * 1000)
        rows = self._conn.execute("SELECT COUNT(*) FROM frames").fetchone()[0]
        self._begin()
        self._conn.execute(
            "INSERT OR REPLACE INTO growth_samples(ts, file_bytes, frames) VALUES(?,?,?)",
            (now_ms, size, rows),
        )
        self._conn.execute(
            "DELETE FROM growth_samples WHERE ts < "
            "(SELECT MIN(ts) FROM (SELECT ts FROM growth_samples ORDER BY ts DESC LIMIT 2000))"
        )
        self._commit()

    def _index_map(self, src_layout: int, dst_layout: int) -> list[int]:
        """For each position in the destination layout, its source position.

        -1 where the source layout has no such sensor. Layout changes are rare,
        so this is computed once per pair and cached.
        """
        cached = self._index_maps.get((src_layout, dst_layout))
        if cached is not None:
            return cached
        src = {k: i for i, k in enumerate(self._layout_keys_for(src_layout))}
        dst = self._layout_keys_for(dst_layout)
        mapping = [src.get(k, -1) for k in dst]
        self._index_maps[(src_layout, dst_layout)] = mapping
        return mapping

    def _downsample(self, tier: Tier) -> int:
        """Average full-resolution frames into ``tier``'s buckets.

        Both coarse tiers are built from the full-resolution table rather than
        chaining 1m off 10s. Chaining would need per-sensor sample counts to
        weight the means correctly (a sensor can be NaN in some frames of a
        bucket but not others), and storing those would cost as much as the
        values themselves. Building from source is exact and simpler.
        """
        assert self._conn is not None
        bucket = tier.bucket_ms
        wm_key = f"ds_wm_{tier.name}"
        watermark = self._meta_int(wm_key)

        if watermark is None:
            row = self._conn.execute("SELECT MIN(ts) FROM frames").fetchone()
            if row is None or row[0] is None:
                return 0
            start = (int(row[0]) // bucket) * bucket
        else:
            start = watermark + bucket

        now_ms = int(time.time() * 1000)
        # Lag two buckets so a bucket is never averaged while frames are still
        # arriving for it.
        horizon = ((now_ms - 2 * bucket) // bucket) * bucket
        horizon = min(horizon, start + bucket * self.max_buckets_per_pass)
        if horizon <= start:
            return 0

        rows = self._conn.execute(
            "SELECT ts, layout_id, vals FROM frames WHERE ts >= ? AND ts < ? ORDER BY ts",
            (start, horizon),
        ).fetchall()

        buckets: dict[int, list[tuple[int, int, bytes]]] = {}
        for ts, layout_id, blob in rows:
            buckets.setdefault((ts // bucket) * bucket, []).append((ts, layout_id, blob))

        out: list[tuple[int, int, int, bytes]] = []
        for bucket_ts, members in buckets.items():
            # The newest frame's layout wins, so a bucket spanning a layout
            # change lands in the newer shape; older members are remapped by
            # sensor key rather than dropped.
            target = members[-1][1]
            width = len(self._layout_keys_for(target))
            if width == 0:
                continue
            sums = [0.0] * width
            counts = [0] * width
            for _ts, layout_id, blob in members:
                mapping = (
                    None if layout_id == target else self._index_map(layout_id, target)
                )
                for i in range(width):
                    src = i if mapping is None else mapping[i]
                    if src < 0:
                        continue
                    value = _F32.unpack_from(blob, src * 4)[0]
                    # NaN is absence; it must not drag a mean toward zero and
                    # must not count as a sample.
                    if value == value:
                        sums[i] += value
                        counts[i] += 1
            averaged = [
                sums[i] / counts[i] if counts[i] else NAN for i in range(width)
            ]
            out.append((bucket_ts, target, len(members), self._packer(width).pack(*averaged)))

        if out:
            self._begin()
            self._conn.executemany(
                f"INSERT OR REPLACE INTO {tier.table}(ts, layout_id, n, vals) VALUES(?,?,?,?)",
                out,
            )
            self._pending += len(out)

        self._begin()
        self._meta_set(wm_key, horizon - bucket)
        return len(out)

    def _retention(self) -> None:
        assert self._conn is not None
        now_ms = int(time.time() * 1000)

        # Full resolution must not be trimmed past what the coarse tiers have
        # already consumed, or a downsample pass finds its source gone and that
        # stretch of history exists nowhere. A tier that has never run a pass
        # has consumed *nothing*, and a missing watermark must therefore block
        # trimming outright rather than being treated as no constraint — that
        # reading deletes the whole table the first time maintenance runs
        # before downsampling ever has.
        coarse = [t for t in self.tiers if not t.is_full]
        watermarks = [self._meta_int(f"ds_wm_{t.name}") for t in coarse]
        unconsumed = any(w is None for w in watermarks)
        guard = None if unconsumed else min(watermarks, default=None)

        for tier in self.tiers:
            cutoff = now_ms - tier.retain_ms
            if tier.is_full and coarse:
                if unconsumed:
                    continue
                if guard is not None:
                    cutoff = min(cutoff, guard)
            if cutoff <= 0:
                continue
            cur = self._conn.execute(
                f"DELETE FROM {tier.table} WHERE ts < ?", (cutoff,)
            )
            if cur.rowcount and cur.rowcount > 0:
                self._pending += 1
                log.debug("retention: dropped %d rows from %s", cur.rowcount, tier.table)

    # ------------------------------------------------------------------ #
    # queries (called from other threads, own connection)
    # ------------------------------------------------------------------ #

    def _tier_by_name(self, name: str) -> Tier | None:
        for tier in self.tiers:
            if tier.name == name:
                return tier
        return None

    def _pick_tier(
        self, conn: sqlite3.Connection, from_ms: int, to_ms: int, max_points: int
    ) -> Tier:
        """Finest tier that covers the range and fits the point budget."""
        span = max(1, to_ms - from_ms)
        earliest_cache: dict[str, int | None] = {}

        def earliest(tier: Tier) -> int | None:
            if tier.name not in earliest_cache:
                row = conn.execute(f"SELECT MIN(ts) FROM {tier.table}").fetchone()
                earliest_cache[tier.name] = row[0] if row else None
            return earliest_cache[tier.name]

        # Tiers fine enough to be worth using but coarse enough to fit the
        # budget, finest first.
        budget = [t for t in self.tiers if span / (t.bucket_ms or 1000) <= max_points]
        if not budget:
            # Even the coarsest tier overflows the budget; it still reaches
            # furthest back, and the caller strides the result.
            return self.tiers[-1]

        for tier in budget:
            start = earliest(tier)
            if start is not None and start <= from_ms + (tier.bucket_ms or 1000):
                return tier

        # No tier covers the whole window. Preferring the finest here is what
        # makes a query for last Tuesday return the tail of full resolution and
        # call it the answer, so the tier holding the oldest data wins instead.
        # On a database only minutes old that is still full resolution, since
        # the coarse tiers have nothing at all yet.
        with_data = [t for t in budget if earliest(t) is not None]
        if with_data:
            return min(with_data, key=lambda t: (earliest(t), t.bucket_ms))
        return budget[0]

    def _describe(
        self, conn: sqlite3.Connection, keys: Sequence[str]
    ) -> tuple[list[dict[str, Any]], dict[str, float]]:
        """Per-sensor metadata for a query, and the constants static ones stand in as.

        Shared by ``query_history`` and ``export_series`` rather than written
        twice: "a static sensor comes back as its constant, not as a hole" is a
        claim about what the data *means*, and a CSV that disagreed with the
        chart drawn beside it would be worse than either being wrong alone.
        """
        stats = {
            row["key"]: row
            for row in conn.execute(
                "SELECT key, unit, sensor, hardware, sensor_type, samples, "
                "first_value, changed FROM sensor_stats"
            )
        }
        meta: list[dict[str, Any]] = []
        constants: dict[str, float] = {}
        for key in keys:
            stat = stats.get(key)
            is_static = bool(stat and not stat["changed"] and stat["samples"])
            if is_static and stat["first_value"] is not None:
                constants[key] = _f32_round(stat["first_value"])
            meta.append(
                {
                    "key": key,
                    "unit": stat["unit"] if stat else "",
                    "hardware": stat["hardware"] if stat else "",
                    "sensor": stat["sensor"] if stat else "",
                    "sensor_type": stat["sensor_type"] if stat else "",
                    "static": is_static,
                    "constant_value": constants.get(key),
                    "known": stat is not None,
                }
            )
        return meta, constants

    def _row_reader(
        self, conn: sqlite3.Connection, keys: Sequence[str], constants: dict[str, float]
    ):
        """Turn one packed frame row into a value per requested key.

        The two rules that make a reading honest live here, once:

        * a key **absent from the frame's layout** is either a static sensor
          standing in as its constant, or genuinely unknown — resolved per row,
          so a window straddling the moment of classification reads real values
          before it and the constant after;
        * a key **present but NaN** is genuine absence and comes back ``None``.
          It is not zero, and on a fan the difference is the whole alarm.
        """
        layout_index: dict[int, dict[str, int]] = {}

        def index_for(layout_id: int) -> dict[str, int]:
            cached = layout_index.get(layout_id)
            if cached is None:
                cached = {
                    r["key"]: r["sensor_index"]
                    for r in conn.execute(
                        "SELECT key, sensor_index FROM layout_sensors WHERE layout_id=?",
                        (layout_id,),
                    )
                }
                layout_index[layout_id] = cached
            return cached

        def read(row: sqlite3.Row) -> list[float | None]:
            index = index_for(row["layout_id"])
            blob = row["vals"]
            out: list[float | None] = []
            for key in keys:
                position = index.get(key)
                if position is None:
                    out.append(constants.get(key))
                    continue
                value = _F32.unpack_from(blob, position * 4)[0]
                out.append(None if value != value else _f32_round(value))
            return out

        return read

    def query_history(
        self,
        keys: Sequence[str],
        from_ts: float,
        to_ts: float,
        tier: str = "auto",
        max_points: int = 5000,
    ) -> dict[str, Any]:
        from_ms = int(from_ts * 1000)
        to_ms = int(to_ts * 1000)
        conn = self._read_conn()
        try:
            chosen = (
                self._pick_tier(conn, from_ms, to_ms, max_points)
                if tier == "auto"
                else (self._tier_by_name(tier) or self.tiers[0])
            )

            rows = conn.execute(
                f"SELECT ts, layout_id, vals FROM {chosen.table} "
                "WHERE ts >= ? AND ts <= ? ORDER BY ts",
                (from_ms, to_ms),
            ).fetchall()

            stride = 1
            if len(rows) > max_points:
                stride = math.ceil(len(rows) / max_points)
                rows = rows[::stride]

            meta, constants = self._describe(conn, keys)
            read = self._row_reader(conn, keys, constants)

            timestamps = [row["ts"] / 1000.0 for row in rows]
            series: dict[str, list[float | None]] = {key: [] for key in keys}
            for row in rows:
                for key, value in zip(keys, read(row)):
                    series[key].append(value)

            return {
                "tier": chosen.name,
                "bucket_seconds": chosen.bucket_ms / 1000.0 if chosen.bucket_ms else None,
                "from": from_ts,
                "to": to_ts,
                "count": len(rows),
                "stride": stride,
                "truncated": stride > 1,
                "ts": timestamps,
                "sensors": meta,
                "series": series,
            }
        finally:
            conn.close()

    def export_series(
        self,
        keys: Sequence[str],
        from_ts: float,
        to_ts: float,
        tier: str = "auto",
        max_rows: int = 200_000,
    ) -> "ExportPlan":
        """Plan an export, and hand back a generator that streams its rows.

        Separate from ``query_history`` for one reason: an export is not
        budgeted like a chart. The finest tier holds 86,400 rows a day and the
        1m tier 576,000 over its retention, and a CSV is entitled to all of
        them — where a chart 1,600 pixels wide is not. So the row budget is
        orders of magnitude larger, which makes materialising the whole answer
        the wrong shape and a generator the right one.

        What is *not* different is what a value means: both go through
        ``_describe`` and ``_row_reader``.

        The plan is settled before the first byte, because the caller has to
        name the file and the headers honestly — a strided export must say so,
        and it cannot say so after it has already been sent.
        """
        from_ms = int(from_ts * 1000)
        to_ms = int(to_ts * 1000)
        # Its own connection, and not ``_read_conn``: the rows are pulled as
        # Starlette drains the generator, which it does through its thread pool,
        # and consecutive items need not land on the same thread. There is never
        # more than one call in flight — each is awaited — so serialising access
        # is what sqlite asks for and what it gets.
        conn = sqlite3.connect(self.path, isolation_level=None, timeout=15.0, check_same_thread=False)
        self._configure(conn, writer=False)
        conn.row_factory = sqlite3.Row
        try:
            chosen = (
                self._pick_tier(conn, from_ms, to_ms, max_rows)
                if tier == "auto"
                else (self._tier_by_name(tier) or self.tiers[0])
            )
            total = conn.execute(
                f"SELECT COUNT(*) FROM {chosen.table} WHERE ts >= ? AND ts <= ?",
                (from_ms, to_ms),
            ).fetchone()[0]
            stride = math.ceil(total / max_rows) if total > max_rows else 1
            meta, constants = self._describe(conn, keys)
            read = self._row_reader(conn, keys, constants)
        except Exception:
            conn.close()
            raise

        def rows() -> Iterable[tuple[float, list[float | None]]]:
            try:
                cursor = conn.execute(
                    f"SELECT ts, layout_id, vals FROM {chosen.table} "
                    "WHERE ts >= ? AND ts <= ? ORDER BY ts",
                    (from_ms, to_ms),
                )
                for position, row in enumerate(cursor):
                    if position % stride:
                        continue
                    yield row["ts"] / 1000.0, read(row)
            finally:
                # Also runs when the client disconnects mid-download and the
                # generator is closed from under us.
                conn.close()

        return ExportPlan(
            tier=chosen.name,
            bucket_seconds=chosen.bucket_ms / 1000.0 if chosen.bucket_ms else None,
            from_ts=from_ts,
            to_ts=to_ts,
            stride=stride,
            rows=math.ceil(total / stride) if total else 0,
            sensors=meta,
            iter_rows=rows,
        )

    def query_events(
        self,
        from_ts: float | None = None,
        to_ts: float | None = None,
        kind: str | None = None,
        severity: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if from_ts is not None:
            clauses.append("ts >= ?")
            params.append(int(from_ts * 1000))
        if to_ts is not None:
            clauses.append("ts <= ?")
            params.append(int(to_ts * 1000))
        if kind:
            clauses.append("kind = ?")
            params.append(kind)
        if severity:
            clauses.append("severity = ?")
            params.append(severity)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""

        conn = self._read_conn()
        try:
            rows = conn.execute(
                f"SELECT * FROM events {where} ORDER BY ts DESC LIMIT ?",
                (*params, limit),
            ).fetchall()
            out = []
            for row in rows:
                item = dict(row)
                item["ts"] = item["ts"] / 1000.0
                if item.get("ts_end") is not None:
                    item["ts_end"] = item["ts_end"] / 1000.0
                if item.get("detail"):
                    try:
                        item["detail"] = json.loads(item["detail"])
                    except json.JSONDecodeError:
                        pass
                out.append(item)
            return out
        finally:
            conn.close()

    def sensor_catalog(self) -> list[dict[str, Any]]:
        conn = self._read_conn()
        try:
            rows = conn.execute(
                "SELECT key, hardware, sensor, sensor_type, unit, samples, first_value, "
                "min_value, max_value, changed, first_seen, last_seen FROM sensor_stats "
                "ORDER BY key"
            ).fetchall()
        finally:
            conn.close()
        static = self.statics.static_keys
        out = []
        for row in rows:
            item = dict(row)
            item["static"] = item["key"] in static
            item["constant_value"] = item["first_value"] if item["static"] else None
            item["changed"] = bool(item["changed"])
            out.append(item)
        return out

    def stats(self) -> dict[str, Any]:
        """Row counts, file size and a measured bytes-per-day figure."""
        info: dict[str, Any] = {
            "enabled": self.enabled,
            "path": str(self.path),
            "frames_written": self.frames_written,
            "frames_dropped": self.frames_dropped,
            "events_written": self.events_written,
            "events_dropped": self.events_dropped,
            "commits": self.commits,
            "queue_depth": self._queue.qsize(),
            "static_sensors": len(self.statics.static_keys),
            "tracked_sensors": len(self.statics.stats),
            "startup_gap": self.startup_gap,
            "last_error": self.last_error,
        }
        if not self.path.exists():
            info["file_bytes"] = 0
            return info

        conn = self._read_conn()
        try:
            tiers: dict[str, Any] = {}
            for tier in self.tiers:
                row = conn.execute(
                    f"SELECT COUNT(*) AS n, MIN(ts) AS lo, MAX(ts) AS hi FROM {tier.table}"
                ).fetchone()
                tiers[tier.name] = {
                    "rows": row["n"],
                    "from": row["lo"] / 1000.0 if row["lo"] is not None else None,
                    "to": row["hi"] / 1000.0 if row["hi"] is not None else None,
                    "retain_hours": tier.retain_ms / 3600_000,
                }
            info["tiers"] = tiers
            info["layouts"] = conn.execute("SELECT COUNT(*) FROM layouts").fetchone()[0]
            info["events"] = conn.execute("SELECT COUNT(*) FROM events").fetchone()[0]
            width = conn.execute(
                "SELECT sensor_count FROM layouts ORDER BY layout_id DESC LIMIT 1"
            ).fetchone()
            info["layout_width"] = width[0] if width else 0
            info["db_bytes"] = _db_bytes(conn)
        finally:
            conn.close()

        # The WAL is bounded (it cycles at the auto-checkpoint threshold rather
        # than growing without limit) and its size is reported best-effort;
        # Windows may serve a stale value while the writer holds the file open.
        wal = self.path.with_suffix(self.path.suffix + "-wal")
        try:
            info["wal_bytes"] = wal.stat().st_size if wal.exists() else 0
        except OSError:
            info["wal_bytes"] = None
        info["file_bytes"] = info["db_bytes"] + (info["wal_bytes"] or 0)

        # Growth is measured between two database-size samples, never as
        # db_bytes / uptime: the latter charges the file's fixed overhead to
        # however long the process has been up and reports gigabytes a day for
        # the first few minutes. Reported as null until there is a window long
        # enough to mean anything.
        conn = self._read_conn()
        try:
            first = conn.execute(
                "SELECT ts, file_bytes, frames FROM growth_samples ORDER BY ts LIMIT 1"
            ).fetchone()
            last = conn.execute(
                "SELECT ts, file_bytes, frames FROM growth_samples ORDER BY ts DESC LIMIT 1"
            ).fetchone()
        finally:
            conn.close()

        info["measured_bytes_per_day"] = None
        if first and last and last["ts"] > first["ts"]:
            span = (last["ts"] - first["ts"]) / 1000.0
            grown = last["file_bytes"] - first["file_bytes"]
            frames = last["frames"] - first["frames"]
            info["growth_window_seconds"] = span
            info["growth_window_frames"] = frames
            if span >= 300:
                info["measured_bytes_per_day"] = grown / span * 86400
                if frames > 0:
                    info["measured_bytes_per_frame"] = grown / frames
            else:
                info["growth_note"] = (
                    f"window is only {span:.0f}s; needs 300s before a rate is meaningful"
                )
        return info
