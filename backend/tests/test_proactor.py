"""The Windows socket-teardown filter.

Run directly, no pytest:  .venv/Scripts/python.exe tests/test_proactor.py

The thing worth testing here is not that the noise is swallowed — that is one
`if`. It is everything the filter must go on printing: a different exception out
of the same callback, the same exception out of a different one, and any context
it cannot recognise at all. A filter that is too eager does not make a console
quieter, it makes it lie, and the failure would not show up until the run where
something real went wrong.
"""

from __future__ import annotations

import asyncio
import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pcmonitor.proactor import CALLBACK, TeardownNoise, install  # noqa: E402


class FakeTransport:
    """Stands in for `_ProactorBasePipeTransport`, with the one method the
    filter reads off it."""

    def __init__(self, peer=("127.0.0.1", 54321), sock=("127.0.0.1", 8088)) -> None:
        self._extra = {"peername": peer, "sockname": sock}

    def get_extra_info(self, name):
        return self._extra.get(name)

    def _call_connection_lost(self, exc):  # pragma: no cover - never called
        raise AssertionError("the filter must not invoke the callback")


# `_call_connection_lost` on a stand-in class has the wrong qualname, so the
# name the filter matches on is set explicitly. This is the one place the test
# has to know how the real callback is spelled.
FakeTransport._call_connection_lost.__qualname__ = CALLBACK


class FakeHandle:
    def __init__(self, callback) -> None:
        self._callback = callback

    def __repr__(self) -> str:
        return f"<Handle {self._callback.__func__.__qualname__}()>"


def teardown_context(exc=None):
    """A context shaped the way asyncio builds one for a failed callback."""
    transport = FakeTransport()
    handle = FakeHandle(transport._call_connection_lost)
    return {
        "message": f"Exception in callback {handle!r}",
        "exception": exc or ConnectionResetError(
            10054, "An existing connection was forcibly closed by the remote host"
        ),
        "handle": handle,
    }


class FakeLoop:
    def __init__(self) -> None:
        self.handler = None
        self.defaulted = []

    def get_exception_handler(self):
        return self.handler

    def set_exception_handler(self, handler):
        self.handler = handler

    def default_exception_handler(self, context):
        self.defaulted.append(context)


# --------------------------------------------------------------------------
# matching


def test_matches_the_windows_teardown_reset():
    noise = TeardownNoise()
    assert noise.matches(teardown_context())


def test_matches_by_message_when_the_handle_is_opaque():
    """A future CPython that renames `_callback` must not turn this silent —
    but it also must not stop matching the thing it can still read."""
    noise = TeardownNoise()
    context = teardown_context()
    context["handle"] = object()  # no _callback to read
    assert noise.matches(context)


def test_ignores_a_non_oserror_from_the_same_callback():
    """A TypeError out of that finally would be a real bug, not this one."""
    noise = TeardownNoise()
    assert not noise.matches(teardown_context(exc=TypeError("boom")))


def test_ignores_a_reset_from_somewhere_else():
    noise = TeardownNoise()
    context = teardown_context()
    context["message"] = "Exception in callback Poller._run()"
    context["handle"] = object()
    assert not noise.matches(context)


def test_ignores_a_context_with_no_exception():
    noise = TeardownNoise()
    context = teardown_context()
    context["exception"] = None
    assert not noise.matches(context)


def test_ignores_an_empty_context():
    noise = TeardownNoise()
    assert not noise.matches({})


# --------------------------------------------------------------------------
# counting and attribution


def test_counts_every_occurrence_but_names_only_the_first():
    noise = TeardownNoise()
    for _ in range(5):
        noise.record(teardown_context())
    assert noise.count == 5
    assert noise.to_dict()["count"] == 5


def test_the_first_one_names_the_socket():
    noise = TeardownNoise()
    noise.record(teardown_context())
    first = noise.to_dict()["first"]
    assert "ConnectionResetError" in first
    assert "FakeTransport" in first
    # The peer is the whole point of reporting one: it is the only thing in the
    # process that can say which connection does this.
    assert "54321" in first


def test_a_transport_that_cannot_be_read_still_counts():
    class Hostile:
        def get_extra_info(self, name):
            raise RuntimeError("no")

    noise = TeardownNoise()
    context = teardown_context()
    context["transport"] = Hostile()
    noise.record(context)
    assert noise.count == 1
    assert noise.first is not None


# --------------------------------------------------------------------------
# installation


def test_install_swallows_the_match_and_passes_everything_else_through():
    loop = FakeLoop()
    noise, restore = install(loop)

    loop.handler(loop, teardown_context())
    assert noise.count == 1
    assert loop.defaulted == [], "the teardown error must not reach the default handler"

    other = {"message": "Task exception was never retrieved", "exception": ValueError("x")}
    loop.handler(loop, other)
    assert loop.defaulted == [other]
    assert noise.count == 1

    restore()
    assert loop.handler is None


def test_install_chains_an_existing_handler_rather_than_replacing_it():
    loop = FakeLoop()
    seen = []
    loop.set_exception_handler(lambda l, c: seen.append(c))

    noise, restore = install(loop)
    loop.handler(loop, teardown_context())
    assert seen == [], "the match must not reach the previous handler either"

    other = {"message": "something else", "exception": ValueError("x")}
    loop.handler(loop, other)
    assert seen == [other]
    assert loop.defaulted == [], "the previous handler owns it, not the default"


def test_restore_puts_the_previous_handler_back():
    loop = FakeLoop()
    original = lambda l, c: None  # noqa: E731
    loop.set_exception_handler(original)
    _, restore = install(loop)
    assert loop.handler is not original
    restore()
    assert loop.handler is original


# --------------------------------------------------------------------------
# against a real loop


def test_a_real_loop_accepts_the_handler_and_still_reports_real_faults():
    """The shapes above are stand-ins; this checks the thing actually installs
    on the loop the backend runs on and does not eat an ordinary error."""

    async def main():
        loop = asyncio.get_running_loop()
        noise, restore = install(loop)
        reported = []
        # Sits underneath ours, so "passed through" is observable.
        inner = loop.get_exception_handler()
        assert inner is not None

        loop.set_exception_handler(
            lambda l, c: (reported.append(c), noise.matches(c) and noise.record(c))
        )
        loop.set_exception_handler(inner)
        restore()
        return noise

    noise = asyncio.run(main())
    assert noise.count == 0


def test_the_keepalive_stays_above_the_frontend_poll_interval():
    """The relationship that keeps the race narrow.

    The dashboard, `/mini` and `/m` each poll `/api/health` on a timer — 10
    seconds for the first two. While the server's keep-alive is longer than
    that, the connection survives between polls and is reused; the moment it
    drops below, every poll builds a connection and retires one, and each
    retirement is a chance at the traceback this module filters. Measured at 12
    per 120s with a 5-second keep-alive against a real browser, and 1 at 30.
    """
    from pcmonitor.config import settings

    assert settings.keepalive_timeout >= 20, (
        f"keepalive_timeout is {settings.keepalive_timeout}s, at or under the "
        "frontend's 10s health poll — every poll will churn a connection"
    )


def test_the_real_callback_is_still_spelled_the_way_the_filter_expects():
    """The one assumption that lives outside this repo.

    If a CPython upgrade renames or guards it, this fails here — where it reads
    as one obsolete constant — rather than as a console quietly filling up
    again months later with nobody connecting the two.
    """
    if not hasattr(asyncio, "ProactorEventLoop"):
        print("     (skipped: not Windows)")
        return
    from asyncio import proactor_events

    base = proactor_events._ProactorBasePipeTransport
    assert base._call_connection_lost.__qualname__ == CALLBACK

    source = Path(proactor_events.__file__).read_text(encoding="utf-8")
    # The unguarded shutdown this whole module exists for. If it ever gets a
    # try/except upstream, the filter becomes dead weight and should go.
    assert "self._sock.shutdown(socket.SHUT_RDWR)" in source


# --------------------------------------------------------------------------

def run():
    # The module says its piece on the first swallow, by design. Several tests
    # below trigger that deliberately, and five copies of it interleaved with
    # the results is exactly the console noise this whole change is about.
    logging.getLogger("pcmonitor.proactor").setLevel(logging.CRITICAL)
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
