"""Source resolution, and what a fabricated source is allowed to write.

Run directly, no pytest:  .venv/Scripts/python.exe tests/test_sources.py

Both halves of this file exist because of the same property: `auto` resolves
**once**, at startup, and never revisits the answer. That makes a single failed
probe permanent for the session, and it makes the fallback's output permanent
in the history database. Neither failure announces itself — the dashboard looks
entirely normal while synthetic frames are written under this machine's real
sensor keys, which is precisely the shape of data the baseline drift rules take
a 30-day median of.

So: the probe must survive LHM starting slowly (it is launched by a
logon-triggered scheduled task and builds its whole hardware tree before it
listens, while the backend only has to bind a port), and a fabricated source
must not reach the recorder even if it does win the race.
"""

from __future__ import annotations

import asyncio
import socket
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pcmonitor.app import _lhm_reachable, build_sources, records_history  # noqa: E402
from pcmonitor.config import settings  # noqa: E402
from pcmonitor.models import Frame  # noqa: E402
from pcmonitor.sources.lhm import LHMSource, flatten  # noqa: E402
from pcmonitor.sources.nvml import NVMLSource  # noqa: E402
from pcmonitor.sources.replay import ReplaySource  # noqa: E402
from pcmonitor.sources.synthetic import SyntheticSource  # noqa: E402

def _free_port() -> int:
    """A port nothing is listening on.

    Not a hardcoded low port: 127.0.0.1:1 does not answer with a refusal on
    this machine, it black-holes and costs the full `lhm_timeout`, which turned
    a retry-count assertion into a measurement of the timeout. An ephemeral
    port that was just bound and released is genuinely refused, promptly.
    """
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


DEAD_URL = f"http://127.0.0.1:{_free_port()}/data.json"


class _Settings:
    """Restore every touched setting, so test order cannot matter."""

    def __init__(self, **values):
        self.values = values
        self.saved = {}

    def __enter__(self):
        for key, value in self.values.items():
            self.saved[key] = getattr(settings, key)
            setattr(settings, key, value)
        return settings

    def __exit__(self, *exc):
        for key, value in self.saved.items():
            setattr(settings, key, value)
        return False


class _Fetch:
    """Stand in for LHMSource.fetch, failing the first `fail` calls."""

    def __init__(self, fail: int):
        self.fail = fail
        self.calls = 0

    def install(self):
        outer = self

        async def fetch(self):  # noqa: ANN001
            outer.calls += 1
            if outer.calls <= outer.fail:
                raise ConnectionError("refused")
            return {"Children": []}

        self.original = LHMSource.fetch
        LHMSource.fetch = fetch
        return self

    def __enter__(self):
        return self.install()

    def __exit__(self, *exc):
        LHMSource.fetch = self.original
        return False


def _replay_source() -> ReplaySource:
    return ReplaySource(Path("nonexistent-capture.jsonl"), 1.0, True)


# --- records_history --------------------------------------------------------


def test_records_history_allows_a_real_source():
    assert records_history([LHMSource(DEAD_URL), NVMLSource()]) is True


def test_records_history_blocks_synthetic():
    assert records_history([SyntheticSource("idle")]) is False


def test_records_history_blocks_replay():
    assert records_history([_replay_source()]) is False


def test_records_history_blocks_synthetic_beside_nvml():
    """The real fallback shape, and the one a naive check gets wrong.

    `auto` appends NVML *after* the fallback, so the source list is two long
    with the synthetic source first. Anything testing `len(sources) == 1`, or
    the last element, or the resolved label's exact spelling, passes the three
    tests above and still records a forgery here.
    """
    assert records_history([SyntheticSource("idle"), NVMLSource()]) is False


def test_records_history_override_is_opt_in():
    with _Settings(history_allow_fake=True):
        assert records_history([SyntheticSource("idle")]) is True
        assert records_history([_replay_source()]) is True


def test_records_history_override_does_not_leak():
    """The setting is restored — the block is back on after the override test."""
    assert settings.history_allow_fake is False
    assert records_history([SyntheticSource("idle")]) is False


# --- the probe --------------------------------------------------------------


def test_probe_does_not_retry_at_zero_wait():
    """A dev machine with no LHM must not pay the startup wait to find out.

    Asserted on the attempt count, not on elapsed time: how long one failed
    attempt takes is a property of the network stack, not of this code.
    """
    with _Settings(lhm_url=DEAD_URL), _Fetch(fail=10_000) as f:
        assert asyncio.run(_lhm_reachable(0.0)) is False
    assert f.calls == 1


def test_probe_reaches_a_dead_port_and_reports_it():
    """The same answer over the real network path, with fetch unpatched."""
    with _Settings(lhm_url=DEAD_URL):
        assert asyncio.run(_lhm_reachable(0.0)) is False


def test_probe_succeeds_first_time_without_retrying():
    with _Settings(lhm_url=DEAD_URL), _Fetch(fail=0) as f:
        assert asyncio.run(_lhm_reachable(5.0)) is True
    assert f.calls == 1


def test_probe_waits_out_a_slow_start():
    """The race this whole change is about: LHM answers on the third attempt."""
    with _Settings(lhm_url=DEAD_URL), _Fetch(fail=2) as f:
        assert asyncio.run(_lhm_reachable(5.0, retry_interval=0.05)) is True
    assert f.calls == 3


def test_probe_gives_up_after_the_deadline():
    with _Settings(lhm_url=DEAD_URL), _Fetch(fail=10_000) as f:
        started = time.monotonic()
        ok = asyncio.run(_lhm_reachable(0.3, retry_interval=0.05))
        elapsed = time.monotonic() - started
    assert ok is False
    assert elapsed >= 0.3, f"gave up after {elapsed:.2f}s, before the deadline"
    assert f.calls > 1, "never retried at all"


# --- build_sources ----------------------------------------------------------


def test_auto_prefers_lhm_when_it_answers():
    with _Settings(lhm_url=DEAD_URL, source="auto", enable_nvml=False), _Fetch(fail=0):
        sources, resolved = asyncio.run(build_sources())
    assert resolved == "lhm"
    assert isinstance(sources[0], LHMSource)
    assert records_history(sources) is True


def test_auto_falls_back_to_synthetic_and_that_is_not_recorded():
    with _Settings(lhm_url=DEAD_URL, source="auto", enable_nvml=False, lhm_startup_wait=0.0):
        sources, resolved = asyncio.run(build_sources())
    assert isinstance(sources[0], SyntheticSource)
    assert resolved.startswith("synthetic")
    assert records_history(sources) is False


def test_explicit_synthetic_is_not_recorded_either():
    """`--source synthetic` with PCMON_HISTORY_PATH forgotten is the older
    hazard, and it is the same hazard. It gets the same answer."""
    with _Settings(source="synthetic", enable_nvml=False):
        sources, resolved = asyncio.run(build_sources())
    assert resolved == "synthetic"
    assert records_history(sources) is False


def test_explicit_replay_is_not_recorded_either():
    with _Settings(source="replay", enable_nvml=False):
        sources, resolved = asyncio.run(build_sources())
    assert resolved == "replay"
    assert records_history(sources) is False


def test_explicit_lhm_mode_does_not_probe_at_all():
    """`--source lhm` is an instruction, not a preference — it must not fall
    back, and must not spend the startup wait discovering that."""
    with _Settings(lhm_url=DEAD_URL, source="lhm", enable_nvml=False), _Fetch(fail=10_000) as f:
        started = time.monotonic()
        sources, resolved = asyncio.run(build_sources())
        elapsed = time.monotonic() - started
    assert resolved == "lhm"
    assert isinstance(sources[0], LHMSource)
    assert f.calls == 0, "probed despite an explicit source"
    assert elapsed < 1.0


# --------------------------------------------------------------------------
# flatten: hardware attribution
# --------------------------------------------------------------------------

def _node(text, icon, children=(), sensor_id=None, value=None, typ=None):
    node = {"Text": text, "ImageURL": icon, "Children": list(children)}
    if sensor_id is not None:
        node["SensorId"] = sensor_id
        node["Value"] = value
        node["Type"] = typ
    return node


def _two_chip_board():
    """The shape this board actually serves: two SuperIO chips, each with a
    `Fans` child, each numbering its headers from #1."""
    def chip(name, fans):
        return _node(name, "images_icon/chip.png", [
            _node("Fans", "images_icon/fan.png", [
                _node(f"Fan #{i}", "images/transparent.png",
                      sensor_id=f"/{name}/fan/{i}", value=f"{rpm} RPM", typ="Fan")
                for i, rpm in enumerate(fans, start=1)
            ]),
        ])

    return _node("Sensor", "", [
        _node("CHRISTIANS-PC", "images_icon/computer.png", [
            _node("Gigabyte X870E", "images_icon/mainboard.png", [
                chip("ITE IT8696E", [1129, 1236, 0]),
                chip("ITE IT87952E", [0, 0, 987]),
            ]),
            _node("NVIDIA GeForce RTX 5080", "images_icon/nvidia.png", [
                _node("Fans", "images_icon/fan.png", [
                    _node("GPU Fan 1", "images/transparent.png",
                          sensor_id="/gpu/fan/1", value="1198 RPM", typ="Fan"),
                ]),
            ]),
        ]),
    ])


def test_two_chips_do_not_share_one_fan_namespace():
    """The bug that made the fan alarms meaningless.

    `Fans` is a category, but LHM draws it with `fan.png` — a hardware icon —
    so it used to be picked as the hardware for every fan under it. Both chips
    own a `Fans`, so `Fan #1` from one silently overwrote `Fan #1` from the
    other, and the survivor here is the unpopulated header reading 0 RPM while
    a fan turns at 1129.
    """
    readings = flatten(_two_chip_board())
    keys = [r.key for r in readings]
    assert len(keys) == len(set(keys)), f"colliding keys: {keys}"

    by_key = {r.key: r.value for r in readings}
    assert by_key["ITE IT8696E|Fan|Fan #1"] == 1129.0, by_key
    assert by_key["ITE IT87952E|Fan|Fan #1"] == 0.0, by_key
    assert by_key["NVIDIA GeForce RTX 5080|Fan|GPU Fan 1"] == 1198.0, by_key


def test_a_sensor_is_attributed_to_its_chip_not_its_category():
    """Every sensor's hardware is the owning device, never the category node
    directly above it — the property the fan collision violated."""
    for r in flatten(_two_chip_board()):
        assert r.hardware != "Fans", r.key
        assert r.hardware_path.endswith(r.hardware), (r.hardware, r.hardware_path)


def _gpu_with_repeated_engines():
    """The RTX 5080's `Load` category as LHM actually serves it: six copy
    engines and two decoders, every one of them named identically, told apart
    only by the trailing number in a `SensorId` that is not stable."""
    def load(text, index, value):
        return _node(text, "images/transparent.png",
                     sensor_id=f"/gpu-nvidia/0/load/{index}", value=f"{value} %", typ="Load")

    return _node("Sensor", "", [
        _node("CHRISTIANS-PC", "images_icon/computer.png", [
            _node("NVIDIA GeForce RTX 5080", "images_icon/nvidia.png", [
                _node("Load", "images/transparent.png", [
                    load("GPU Core", 0, 36.0),
                    load("D3D 3D", 7, 36.7),
                    load("D3D Copy", 8, 0.0),
                    load("D3D Copy", 9, 0.1),
                    load("D3D Copy", 10, 5.9),
                    load("D3D Copy", 11, 0.0),
                    load("D3D Copy", 12, 0.0),
                    load("D3D Copy", 13, 0.0),
                    load("D3D Video Decode", 17, 1.0),
                    load("D3D Video Decode", 18, 0.0),
                ]),
            ]),
        ]),
    ])


def test_repeated_engine_sensors_get_distinct_keys():
    """Six sensors named `D3D Copy` are six copy engines, not one seen six
    times. Unnumbered they were a dict assignment, so five of the six had never
    been visible — and the survivor was the *last* one walked, which sits at a
    constant 0.0 while the engine at position 3 spikes to 5.9."""
    readings = flatten(_gpu_with_repeated_engines())
    keys = [r.key for r in readings]
    assert len(keys) == len(set(keys)), f"colliding keys: {keys}"

    by_key = {r.key: r.value for r in readings}
    gpu = "NVIDIA GeForce RTX 5080|Load"
    assert by_key[f"{gpu}|D3D Copy #1"] == 0.0, by_key
    assert by_key[f"{gpu}|D3D Copy #2"] == 0.1, by_key
    assert by_key[f"{gpu}|D3D Copy #3"] == 5.9, by_key
    assert by_key[f"{gpu}|D3D Copy #6"] == 0.0, by_key
    assert by_key[f"{gpu}|D3D Video Decode #1"] == 1.0, by_key
    assert by_key[f"{gpu}|D3D Video Decode #2"] == 0.0, by_key


def test_a_uniquely_named_sensor_is_never_numbered():
    """The ordinal appears only where a name is ambiguous. Numbering everything
    would rename all 259 keys on this machine and retire every layout and rule
    that names one."""
    by_key = {r.key: r.value for r in flatten(_gpu_with_repeated_engines())}
    gpu = "NVIDIA GeForce RTX 5080|Load"
    assert by_key[f"{gpu}|GPU Core"] == 36.0, by_key
    assert by_key[f"{gpu}|D3D 3D"] == 36.7, by_key
    assert not any(k.endswith("#1") for k in (f"{gpu}|GPU Core", f"{gpu}|D3D 3D"))


def test_the_ordinal_follows_tree_position_not_the_sensor_id():
    """LHM's numeric ids are not stable across restarts, so the ordinal counts
    peers rather than reading the id. Renumbering every `SensorId` — what a
    driver update that adds one load sensor ahead of the group does — must not
    move a single key."""
    tree = _gpu_with_repeated_engines()
    before = [r.key for r in flatten(tree)]

    category = tree["Children"][0]["Children"][0]["Children"][0]
    for child in category["Children"]:
        index = int(child["SensorId"].rsplit("/", 1)[1])
        child["SensorId"] = f"/gpu-nvidia/0/load/{index + 100}"

    assert [r.key for r in flatten(tree)] == before


def test_a_repeated_name_across_two_parents_still_collides():
    """The sibling rule must not swallow the fan bug. Two chips each exposing
    `Fan #1` is a misattribution — the tree saying the hardware was resolved
    wrongly — and numbering those would have hidden the exact defect that made
    the fan alarms meaningless. Only true siblings are numbered."""
    readings = flatten(_two_chip_board())
    fans = [r.key for r in readings if r.sensor.startswith("Fan #")]
    assert all(" #1 #" not in k and " #2 #" not in k for k in fans), fans
    assert "ITE IT8696E|Fan|Fan #1" in fans, fans
    assert "ITE IT87952E|Fan|Fan #1" in fans, fans


def test_a_collision_is_recorded_rather_than_swallowed():
    """One of the two has to win, but the loss must be visible."""
    frame = Frame(ts=0.0)
    for r in flatten(_two_chip_board()):
        frame.add(r, "lhm")
    assert frame.collisions == []

    duplicate = next(iter(frame.readings.values()))
    frame.add(duplicate, "lhm")
    assert frame.collisions == [duplicate.key], frame.collisions


def test_nvml_overriding_lhm_is_not_a_collision():
    """NVML is appended last precisely so it wins on GPU sensors. That is the
    design, not a fault — counting it would bury the real thing under ten
    expected entries a second."""
    frame = Frame(ts=0.0)
    lhm_gpu = next(r for r in flatten(_two_chip_board()) if r.hardware.startswith("NVIDIA"))
    frame.add(lhm_gpu, "lhm")
    frame.add(lhm_gpu, "nvml")
    assert frame.collisions == [], frame.collisions
    # ...but a second source colliding with itself still counts.
    frame.add(lhm_gpu, "nvml")
    assert frame.collisions == [lhm_gpu.key], frame.collisions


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
