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
from pcmonitor.sources.lhm import LHMSource  # noqa: E402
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
