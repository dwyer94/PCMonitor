"""Dashboard layouts and their persistence.

A layout is the answer to "what is on screen and where": which sensors have
tiles, what each tile shows, its rectangle on the grid, and the per-tile limits
the operator set. One document per *view* — ``dashboard`` now, ``mini`` and
``m`` when steps 6 and 7 add them — because the brief gives each of those its
own persisted selection and there is no version of that which one shared
document expresses honestly.

**Why a JSON file rather than SQLite.** The same reason ``alerts.json`` is one,
reached the same way rather than by copying it. Every SQLite write in this
project goes through a single writer thread so that an fsync can never stall
sampling, and that thread is asynchronous: it cannot answer ``PUT /api/layout``
with the document it just stored. A layout is also configuration rather than
telemetry — there is exactly one of it per view, it has no time axis, and
nothing queries it by range.

Where the reasoning *differs* from alert rules is write frequency, and it is
worth being explicit because it is the one argument that could have gone the
other way. Rules change a handful of times a year. A layout changes on every
drag, and a drag is a stream of pointer events. That is handled on the client —
the geometry is committed once per gesture, debounced — so what arrives here is
still a few writes a minute at worst, each rewriting a file of a couple of KB.
An identical document is not rewritten at all (see ``put``). SQLite would not
have improved on that; it would only have cost the synchronous answer.

**Nothing is seeded.** ``alerts.json`` ships a starter rule set because an
unconfigured machine with no alerts is unprotected. An unconfigured machine with
no layout is merely blank, and the frontend derives its starter dashboard from
what the hardware actually reports — selecting by hardware and sensor type, so
it survives a CPU swap. A default written here would have to name sensors, which
is precisely the hard-coding that was avoided. So a first ``GET`` returns 404,
and that 404 is load-bearing: it is what tells the client to migrate an existing
browser-local layout, or to derive a fresh one. It must never be confused with
"the backend is unreachable", or a client would cheerfully overwrite a good
layout with a starter set.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

log = logging.getLogger("pcmonitor.layout")

#: Layout names address a document through ``/api/layout/{name}``. Bounded to a
#: slug so the path segment is unambiguous and a name can never be read as a
#: traversal, even though these are dict keys and never touch the filesystem.
NAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")

#: Grid ceilings. Generous — they exist to bound a hand-edited or malformed
#: file, not to express taste.
MAX_COLUMNS = 48
MAX_ROWS = 400
MAX_TILES = 200

DEFAULT_COLUMNS = 12
DEFAULT_ROW_HEIGHT = 40


@dataclass(slots=True)
class Thresholds:
    """Per-tile warm and critical limits.

    Both may be ``None``: a tile can carry a warm limit and no critical one.
    The distinction that matters is one level up — ``Tile.thresholds`` being
    ``None`` means "whatever this sensor type defaults to", while a
    ``Thresholds`` with both fields ``None`` means the operator deliberately
    turned colour off on this tile. Collapsing those would hand a default back
    to someone who had just refused it.
    """

    warm: float | None = None
    critical: float | None = None


@dataclass(slots=True)
class Tile:
    """One sensor's rectangle on the grid.

    ``x``/``y``/``w``/``h`` are in grid cells, not pixels, and are meaningless
    without the ``columns`` and ``row_height`` of the layout that owns them —
    which is why those are stored alongside rather than assumed.
    """

    key: str
    mode: str = "readout"
    x: int = 0
    y: int = 0
    w: int = 3
    h: int = 4
    thresholds: Thresholds | None = None

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["thresholds"] = (
            None
            if self.thresholds is None
            else {"warm": self.thresholds.warm, "critical": self.thresholds.critical}
        )
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any], columns: int) -> "Tile":
        raw = data.get("thresholds")
        thresholds: Thresholds | None = None
        if isinstance(raw, dict):
            thresholds = Thresholds(
                warm=_opt_float(raw.get("warm")),
                critical=_opt_float(raw.get("critical")),
            )

        # Clamped rather than rejected. This path is a file read, and the file
        # is documented as hand-editable; one tile with a silly width should
        # cost that tile its width, not the whole dashboard. The API boundary
        # validates strictly instead, because a bad rectangle arriving over
        # HTTP is a client bug and clamping it would hide one.
        w = _clamp(int(data.get("w", 3)), 1, columns)
        h = _clamp(int(data.get("h", 4)), 1, MAX_ROWS)
        x = _clamp(int(data.get("x", 0)), 0, max(0, columns - w))
        y = _clamp(int(data.get("y", 0)), 0, MAX_ROWS - 1)
        mode = str(data.get("mode", "readout"))
        return cls(
            key=str(data["key"]),
            mode=mode if mode in ("readout", "sparkline") else "readout",
            x=x,
            y=y,
            w=w,
            h=h,
            thresholds=thresholds,
        )


@dataclass(slots=True)
class Layout:
    """Everything one view remembers.

    ``columns`` and ``row_height`` are stored even though no control changes
    them, because they are the denominators of every rectangle in ``tiles``.
    Left implicit, changing the grid's column count in a later release would
    silently rescale every saved layout on this machine into nonsense.

    ``window_seconds`` and ``interval`` live here rather than in one global
    setting because they are view-scoped by nature: the phone route wants a
    slower stream than a fullscreen dashboard on a second monitor, and step 6
    should get that for free.
    """

    name: str
    tiles: list[Tile] = field(default_factory=list)
    columns: int = DEFAULT_COLUMNS
    row_height: int = DEFAULT_ROW_HEIGHT
    window_seconds: float = 900.0
    interval: float = 1.0
    created_ts: float = field(default_factory=time.time)
    updated_ts: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "columns": self.columns,
            "row_height": self.row_height,
            "window_seconds": self.window_seconds,
            "interval": self.interval,
            "created_ts": self.created_ts,
            "updated_ts": self.updated_ts,
            "tiles": [t.to_dict() for t in self.tiles],
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "Layout":
        columns = _clamp(int(data.get("columns", DEFAULT_COLUMNS)), 1, MAX_COLUMNS)
        tiles: list[Tile] = []
        seen: set[str] = set()
        for item in data.get("tiles", [])[:MAX_TILES]:
            try:
                tile = Tile.from_dict(item, columns)
            except (KeyError, TypeError, ValueError) as exc:
                log.error("skipping unreadable tile %r: %s", item, exc)
                continue
            # One tile per sensor. Two tiles on one key would make the picker's
            # checkbox ambiguous and double-count the same key in the
            # WebSocket subscription for no gain.
            if tile.key in seen:
                log.error("skipping duplicate tile for %r", tile.key)
                continue
            seen.add(tile.key)
            tiles.append(tile)

        now = time.time()
        return cls(
            name=str(data["name"]),
            tiles=tiles,
            columns=columns,
            row_height=_clamp(int(data.get("row_height", DEFAULT_ROW_HEIGHT)), 8, 400),
            window_seconds=float(data.get("window_seconds", 900.0)),
            interval=float(data.get("interval", 1.0)),
            created_ts=float(data.get("created_ts", now)),
            updated_ts=float(data.get("updated_ts", now)),
        )


def _opt_float(value: Any) -> float | None:
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, value))


def valid_name(name: str) -> bool:
    return bool(NAME_PATTERN.match(name))


# ---------------------------------------------------------------------------
# persistence
# ---------------------------------------------------------------------------

class LayoutStore:
    """Layouts on disk, guarded by a lock and replaced atomically.

    Deliberately the same shape as ``RuleStore``: one small JSON document, one
    lock, and ``os.replace`` so a reader never sees a half-written file and a
    crash mid-write cannot leave a truncated one.

    **Last write wins, and that is a decision rather than an oversight.** Two
    browser tabs open on the same view will overwrite each other's geometry.
    Guarding that would mean an ``If-Match`` on ``updated_ts`` and a 409 path in
    the client, for a single-operator dashboard on one machine — a code path
    that would almost never execute and would therefore almost never be right.
    The cost of getting it wrong here is a dashboard that has to be rearranged
    again, which is not the class of loss worth ceremony.
    """

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._lock = threading.Lock()
        self._layouts: dict[str, Layout] = {}
        self.load_error: str | None = None

    # --- io ---------------------------------------------------------------

    def load(self) -> None:
        with self._lock:
            if not self.path.exists():
                # Not an error and not seeded. See the module docstring: an
                # absent layout is what tells the client to derive one from the
                # hardware it can actually see.
                return
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                # A corrupt layout file must not take the backend down, and it
                # must not silently read as "no layouts" either — that is the
                # state the client treats as permission to start fresh.
                self.load_error = f"{type(exc).__name__}: {exc}"
                log.error("could not read %s: %s", self.path, exc)
                return
            layouts: dict[str, Layout] = {}
            for item in raw.get("layouts", []):
                try:
                    layout = Layout.from_dict(item)
                except Exception as exc:  # noqa: BLE001 - one bad layout, keep the rest
                    log.error("skipping unreadable layout %r: %s", item.get("name"), exc)
                    continue
                if not valid_name(layout.name):
                    log.error("skipping layout with unusable name %r", layout.name)
                    continue
                layouts[layout.name] = layout
            self._layouts = layouts
            log.info("loaded %d layout(s) from %s", len(layouts), self.path)

    def _payload_unlocked(self) -> dict[str, Any]:
        return {
            "version": 1,
            "layouts": [layout.to_dict() for layout in self._layouts.values()],
        }

    def _write_unlocked(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._payload_unlocked(), indent=2), encoding="utf-8")
        os.replace(tmp, self.path)

    # --- access -----------------------------------------------------------

    def all(self) -> list[Layout]:
        with self._lock:
            return list(self._layouts.values())

    def get(self, name: str) -> Layout | None:
        with self._lock:
            return self._layouts.get(name)

    def put(self, layout: Layout) -> Layout:
        """Store a layout, skipping the write when nothing actually changed.

        A dashboard that saves on every gesture will re-send an identical
        document more often than it sends a changed one — a drag that ends
        where it started, a resize snapped back to the same cells. Comparing
        before writing keeps those free, and keeps the file's ``updated_ts``
        meaning "when this layout last changed" rather than "when a browser
        last had it open".
        """
        with self._lock:
            existing = self._layouts.get(layout.name)
            if existing is not None:
                layout.created_ts = existing.created_ts
                before = existing.to_dict()
                after = layout.to_dict()
                before.pop("updated_ts")
                after.pop("updated_ts")
                if before == after:
                    return existing
            self._layouts[layout.name] = layout
            self._write_unlocked()
        return layout

    def delete(self, name: str) -> bool:
        with self._lock:
            if name not in self._layouts:
                return False
            del self._layouts[name]
            self._write_unlocked()
        return True

    def sensor_keys(self, name: str | None = None) -> set[str]:
        """Every sensor any layout puts on screen.

        Not used by the dashboard, which knows its own tiles. It is here for
        step 6: the phone route needs to know what to subscribe to before it
        has rendered anything.
        """
        layouts = self.all() if name is None else [l for l in self.all() if l.name == name]
        return {tile.key for layout in layouts for tile in layout.tiles}
