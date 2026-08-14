"""Layout store and layout API model tests.

Run directly, no pytest:  .venv/Scripts/python.exe tests/test_layout.py

A layout is not telemetry, so most of what could go wrong here is not "a number
is slightly off" but "the operator's dashboard quietly became a different
dashboard". That is what these test:

* the tri-state on per-tile limits surviving a round trip, because collapsing
  "use the type default" into "no limits" hands a default back to someone who
  just refused it;
* an unreadable file reporting itself as unreadable rather than as *empty* —
  empty is the state the client treats as permission to start fresh;
* an identical save not rewriting the file, because this document is written on
  every gesture rather than a few times a year;
* a hand-edited file being clamped tile by tile while an out-of-bounds rectangle
  arriving over HTTP is rejected outright.
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pcmonitor.app import LayoutModel, TileModel  # noqa: E402
from pcmonitor.layout import (  # noqa: E402
    Layout,
    LayoutStore,
    Thresholds,
    Tile,
    valid_name,
)

CPU_KEY = "AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)"
GPU_KEY = "NVIDIA GeForce RTX 5080|Temperature|GPU Core"
FAN_KEY = "ITE IT8696E|Fan|Fan #1"


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

class scratch:
    """A disposable data directory."""

    def __enter__(self) -> Path:
        self.dir = Path(tempfile.mkdtemp(prefix="pcmon-layout-"))
        return self.dir / "layouts.json"

    def __exit__(self, *exc: object) -> None:
        shutil.rmtree(self.dir, ignore_errors=True)


def a_layout(**kwargs: object) -> Layout:
    defaults: dict = {
        "name": "dashboard",
        "tiles": [
            Tile(key=CPU_KEY, mode="sparkline", x=0, y=0, w=6, h=4,
                 thresholds=Thresholds(warm=70.0, critical=85.0)),
            Tile(key=GPU_KEY, mode="readout", x=6, y=0, w=3, h=4),
        ],
    }
    defaults.update(kwargs)
    return Layout(**defaults)  # type: ignore[arg-type]


# --------------------------------------------------------------------------
# round trip
# --------------------------------------------------------------------------

def test_round_trip_preserves_geometry():
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(a_layout())

        reopened = LayoutStore(path)
        reopened.load()
        got = reopened.get("dashboard")
        assert got is not None, "layout did not survive a reload"
        assert [(t.key, t.x, t.y, t.w, t.h, t.mode) for t in got.tiles] == [
            (CPU_KEY, 0, 0, 6, 4, "sparkline"),
            (GPU_KEY, 6, 0, 3, 4, "readout"),
        ], f"geometry changed on the way through disk: {got.tiles}"


def test_columns_and_row_height_are_stored():
    # They are the denominators of every rectangle above. Left implicit, a
    # later change to the grid's column count would silently rescale every
    # saved layout on this machine.
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(a_layout(columns=24, row_height=32))

        reopened = LayoutStore(path)
        reopened.load()
        got = reopened.get("dashboard")
        assert got is not None
        assert got.columns == 24, got.columns
        assert got.row_height == 32, got.row_height


def test_view_scoped_stream_settings_survive():
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(a_layout(window_seconds=3600.0, interval=5.0))
        reopened = LayoutStore(path)
        reopened.load()
        got = reopened.get("dashboard")
        assert got is not None
        assert got.window_seconds == 3600.0
        assert got.interval == 5.0


def test_layouts_are_independent_documents():
    # Step 6's phone route and step 7's /mini each get their own persisted
    # selection, per the brief. One shared document could not express that.
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(a_layout(name="dashboard"))
        store.put(a_layout(name="m", tiles=[Tile(key=FAN_KEY, w=12, h=3)]))

        reopened = LayoutStore(path)
        reopened.load()
        assert len(reopened.all()) == 2
        phone = reopened.get("m")
        assert phone is not None
        assert [t.key for t in phone.tiles] == [FAN_KEY]
        desk = reopened.get("dashboard")
        assert desk is not None and len(desk.tiles) == 2


# --------------------------------------------------------------------------
# the tri-state on limits
# --------------------------------------------------------------------------

def test_threshold_tristate_survives_a_round_trip():
    """`null` and `{null, null}` are different answers and stay different.

    `None` means "whatever this sensor type defaults to". A Thresholds with
    both fields None means the operator deliberately turned colour off on this
    tile. Collapse them and a temperature tile someone explicitly de-coloured
    comes back amber after a reload.
    """
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(
            a_layout(
                tiles=[
                    Tile(key=CPU_KEY, thresholds=None),
                    Tile(key=GPU_KEY, x=3, thresholds=Thresholds(warm=None, critical=None)),
                    Tile(key=FAN_KEY, x=6, thresholds=Thresholds(warm=800.0, critical=None)),
                ]
            )
        )

        reopened = LayoutStore(path)
        reopened.load()
        got = reopened.get("dashboard")
        assert got is not None
        default, none, partial = got.tiles
        assert default.thresholds is None, "type-default tile came back with limits"
        assert none.thresholds == Thresholds(None, None), (
            f"deliberately un-coloured tile collapsed to the type default: {none.thresholds}"
        )
        assert partial.thresholds == Thresholds(800.0, None), partial.thresholds


def test_threshold_tristate_survives_the_api_model():
    tiles = [
        TileModel(key=CPU_KEY),
        TileModel(key=GPU_KEY, x=3, thresholds={"warm": None, "critical": None}),
    ]
    model = LayoutModel(tiles=tiles)
    layout = model.to_layout("dashboard")
    assert layout.tiles[0].thresholds is None
    assert layout.tiles[1].thresholds == Thresholds(None, None)
    # And back out over the wire in the same three-valued shape.
    wire = layout.to_dict()["tiles"]
    assert wire[0]["thresholds"] is None
    assert wire[1]["thresholds"] == {"warm": None, "critical": None}


# --------------------------------------------------------------------------
# writing
# --------------------------------------------------------------------------

def test_identical_put_does_not_rewrite_the_file():
    """A dashboard that saves per gesture re-sends unchanged documents often.

    A drag that ends where it started, a resize that snaps back to the same
    cells: each of those is a PUT carrying exactly what is already stored.
    Proven by planting a marker in the file that a rewrite would destroy.
    """
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(a_layout())
        first = store.get("dashboard")
        assert first is not None

        path.write_text(json.dumps({"marker": "untouched"}), encoding="utf-8")
        store.put(a_layout())

        after = json.loads(path.read_text(encoding="utf-8"))
        assert after == {"marker": "untouched"}, "an identical layout rewrote the file"
        assert store.get("dashboard") is first, "an identical layout replaced the stored object"


def test_a_real_change_does_rewrite():
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(a_layout())
        path.write_text(json.dumps({"marker": "untouched"}), encoding="utf-8")

        moved = a_layout()
        moved.tiles[0].x = 3
        store.put(moved)

        after = json.loads(path.read_text(encoding="utf-8"))
        assert "layouts" in after, "a moved tile did not reach disk"
        assert after["layouts"][0]["tiles"][0]["x"] == 3


def test_created_ts_survives_replacement():
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        original = store.put(a_layout())
        created = original.created_ts

        replacement = a_layout()
        replacement.created_ts = 0.0
        replacement.tiles[0].w = 4
        stored = store.put(replacement)
        assert stored.created_ts == created, (
            "rearranging a dashboard reset the date it was created"
        )


def test_delete_removes_only_the_named_layout():
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(a_layout(name="dashboard"))
        store.put(a_layout(name="mini"))

        assert store.delete("mini") is True
        assert store.delete("mini") is False, "deleting a missing layout claimed success"

        reopened = LayoutStore(path)
        reopened.load()
        assert [l.name for l in reopened.all()] == ["dashboard"]


# --------------------------------------------------------------------------
# reading a file a human touched
# --------------------------------------------------------------------------

def test_unreadable_file_is_an_error_not_an_empty_set():
    """The difference decides whether a dashboard survives a bad read.

    `no layouts` is what tells the client it may start fresh. A corrupt file
    reporting itself as empty would turn one unparseable character into a
    silently replaced dashboard, so the store records the failure and the API
    503s on it rather than 404ing.
    """
    with scratch() as path:
        path.write_text("{ this is not json", encoding="utf-8")
        store = LayoutStore(path)
        store.load()
        assert store.load_error is not None, "a corrupt file loaded as an empty set"
        assert store.all() == []


def test_absent_file_is_not_an_error():
    # First run. 404 rather than 503, because the client is meant to act on it.
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        assert store.load_error is None
        assert store.get("dashboard") is None


def test_hand_edited_geometry_is_clamped_per_tile():
    with scratch() as path:
        path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "layouts": [
                        {
                            "name": "dashboard",
                            "columns": 12,
                            "tiles": [
                                {"key": CPU_KEY, "x": -4, "y": -1, "w": 99, "h": 0},
                                {"key": GPU_KEY, "x": 11, "w": 6, "mode": "hologram"},
                            ],
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        store = LayoutStore(path)
        store.load()
        got = store.get("dashboard")
        assert got is not None, "one bad rectangle took the whole layout down"
        wide, edge = got.tiles
        assert (wide.x, wide.y, wide.w, wide.h) == (0, 0, 12, 1), (wide.x, wide.y, wide.w, wide.h)
        # Width clamps to the grid, then x clamps to what is left of it.
        assert edge.x + edge.w <= 12, (edge.x, edge.w)
        assert edge.mode == "readout", f"unknown tile mode {edge.mode!r} was kept"


def test_duplicate_keys_are_dropped_on_load_and_rejected_by_the_api():
    with scratch() as path:
        path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "layouts": [
                        {
                            "name": "dashboard",
                            "tiles": [
                                {"key": CPU_KEY, "x": 0},
                                {"key": CPU_KEY, "x": 3},
                            ],
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        store = LayoutStore(path)
        store.load()
        got = store.get("dashboard")
        assert got is not None and len(got.tiles) == 1, "a sensor got two tiles"

    try:
        LayoutModel(tiles=[TileModel(key=CPU_KEY), TileModel(key=CPU_KEY, x=3)])
    except ValueError:
        pass
    else:
        raise AssertionError("the API accepted two tiles on one sensor key")


def test_a_layout_with_an_unusable_name_is_skipped():
    with scratch() as path:
        path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "layouts": [
                        {"name": "../../etc/passwd", "tiles": []},
                        {"name": "dashboard", "tiles": []},
                    ],
                }
            ),
            encoding="utf-8",
        )
        store = LayoutStore(path)
        store.load()
        assert [l.name for l in store.all()] == ["dashboard"]

    assert valid_name("dashboard") and valid_name("m") and valid_name("mini-2")
    assert not valid_name("")
    assert not valid_name("Dashboard")
    assert not valid_name("../x")
    assert not valid_name("a" * 33)


# --------------------------------------------------------------------------
# the API model
# --------------------------------------------------------------------------

def test_a_rectangle_past_the_grid_edge_is_rejected():
    # Clamped when read from a hand-edited file; rejected when it arrives over
    # HTTP, where it can only have come from the grid code being wrong.
    try:
        LayoutModel(columns=12, tiles=[TileModel(key=CPU_KEY, x=10, w=4)])
    except ValueError as exc:
        assert "past the 12-column grid" in str(exc), str(exc)
    else:
        raise AssertionError("a tile running off the grid was accepted")


def test_overlap_is_accepted_deliberately():
    """Resolving overlap is the client's packing algorithm.

    Reimplementing it here would put two versions of the same rules in the
    codebase, to disagree at the worst possible moment. An overlap is a
    rendering artefact, not a corrupt document.
    """
    model = LayoutModel(
        columns=12,
        tiles=[TileModel(key=CPU_KEY, x=0, y=0, w=6, h=4),
               TileModel(key=GPU_KEY, x=3, y=0, w=6, h=4)],
    )
    assert len(model.tiles) == 2


def test_a_tile_on_a_sensor_that_is_not_reporting_is_still_saved():
    """Same reasoning as alert rules, which warn rather than refuse.

    LHM drops a sensor for a poll or two routinely, and a tile is how the
    operator finds out a sensor has stopped reporting at all. Refusing to save
    one would refuse on evidence that may not survive the next minute — and
    would delete the tile that carried the news.
    """
    model = LayoutModel(tiles=[TileModel(key="Ghost|Temperature|Nothing At All")])
    layout = model.to_layout("dashboard")
    assert layout.tiles[0].key == "Ghost|Temperature|Nothing At All"


def test_sensor_keys_collects_what_a_view_shows():
    with scratch() as path:
        store = LayoutStore(path)
        store.load()
        store.put(a_layout(name="dashboard"))
        store.put(a_layout(name="m", tiles=[Tile(key=FAN_KEY)]))
        assert store.sensor_keys("m") == {FAN_KEY}
        assert store.sensor_keys() == {CPU_KEY, GPU_KEY, FAN_KEY}


# --------------------------------------------------------------------------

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
