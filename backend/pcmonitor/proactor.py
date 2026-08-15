"""The Windows socket-teardown traceback, and why it is swallowed.

**What the console was full of.** Once every few seconds, between two perfectly
ordinary polls::

    ERROR asyncio  Exception in callback _ProactorBasePipeTransport._call_connection_lost()
    handle: <Handle _ProactorBasePipeTransport._call_connection_lost()>
    Traceback (most recent call last):
      ...
      File "...\\asyncio\\proactor_events.py", line 165, in _call_connection_lost
        self._sock.shutdown(socket.SHUT_RDWR)
    ConnectionResetError: [WinError 10054] An existing connection was forcibly closed by the remote host

**It is not the sensor poll.** The obvious reading is that the LHM connection is
dying, because the two log lines above it are always
`GET http://127.0.0.1:8087/data.json "200 OK"`. Measured, and it is wrong: 89
consecutive polls of LHM on a bare Proactor loop, no uvicorn in the process,
held one keep-alive connection and produced zero of these. Those `httpx` lines
are the one-per-second backdrop everything else gets logged against, which is
exactly what makes them look causal.

**It is the dashboard's own health poll retiring a connection.** Every view
fetches `/api/health` every 10 seconds. Uvicorn's `timeout_keep_alive` defaulted
to 5, so the server retired each of those connections before the next poll could
reuse it, while Chromium was discarding the same socket from its own pool — and
the two closes raced. Measured against a real Chromium client on a disposable
backend: **12 in 120 seconds at a 5-second keep-alive, 1 at 30, and 0 with no
page attached at all**. The peer this module names on the first occurrence is a
loopback `_ProactorSocketTransport`, which is what pinned it down.

Two consequences worth keeping straight. The rate does *not* scale with the
number of windows — Chromium pools connections per origin, so two views on one
backend churn the same pool as one — which is why counting tabs was a dead end.
And the fix is upstream of this module: `settings.keepalive_timeout` is now 30,
above the poll interval, which removes the race rather than the noise. This
filter stays because the race is narrowed, not closed; a client that vanishes at
the wrong moment can still land on it, and the CPython bug below is unchanged.

A client reset on its own does not produce it — an aborted request surfaces as
`WinError 64` on the read and is handled cleanly. Neither does a hand-rolled
Python client closing at the keep-alive boundary; it took a real browser's pool
behaviour to reproduce it, which is worth remembering before concluding from a
synthetic client that a thing does not happen.

**Where it actually comes from.** CPython's Proactor transport, in the `finally`
of the callback that reports a lost connection::

    finally:
        if hasattr(self._sock, 'shutdown') and self._sock.fileno() != -1:
            self._sock.shutdown(socket.SHUT_RDWR)   # <- raises here
        self._sock.close()
        ...

`shutdown()` is not guarded. When the peer has *already* reset the socket and
our side then closes it in the ordinary way, that call raises `WinError 10054`,
the exception escapes the callback, and asyncio's default handler prints the
whole traceback at ERROR. Nothing above it is broken: `connection_lost` has
already been delivered to the protocol by the time the `finally` runs, so no
request, frame or reading is lost to it.

**What the raise does cost**, since it skips the two lines under it: the socket
is not closed there and the transport is not detached from the server. Neither
leaks permanently — `Server._clients` is a `WeakSet` and the transport's
`__del__` closes the socket — so the handle is released when the transport is
collected, one refcount later, with an "unclosed transport" `ResourceWarning`
for company. A deferred close and a spurious traceback is the whole of it.

**Why swallow it rather than leave it.** This backend's console is where an
operator looks when something is wrong with the machine, and a recurring ERROR
traceback that means nothing is worse than no output at all: it trains the eye
to skip exactly the place a real fault would appear. The alternative — raising
the asyncio logger's level — would take the genuine failures with it.

**What is deliberately not silenced.** The first occurrence is reported, once,
with the transport's type and peer, because *which* socket does this is a fact
worth having and one nothing else in the process can answer — it is what
attributed this in the first place. After that it is counted and `/api/health`
carries the count, so "is this still happening, and how often" stays an
answerable question rather than a silence. That counter is also the measuring
instrument the keep-alive setting was tuned with, and the way to notice if some
future poll interval drifts back under the timeout.

The match is narrow on purpose — this callback, an `OSError`, nothing else —
and every way it can fail to recognise a context falls through to asyncio's own
handler. If a future CPython renames the callback or guards the `shutdown`, the
worst case is that this stops matching and the console goes back to the way it
is today. Nothing is hidden by accident.
"""

from __future__ import annotations

import logging
from typing import Any, Callable

log = logging.getLogger("pcmonitor.proactor")

#: The one callback this module is allowed to swallow anything from. Matched
#: against the bound method's qualified name rather than the transport class,
#: because the concrete transport is a subclass (`_ProactorSocketTransport`,
#: `_ProactorDatagramTransport`, ...) while the offending `finally` lives on
#: the shared base.
CALLBACK = "_ProactorBasePipeTransport._call_connection_lost"


def _transport(context: dict[str, Any]) -> Any | None:
    """The transport the callback was bound to, if it can be reached."""
    if context.get("transport") is not None:
        return context["transport"]
    callback = getattr(context.get("handle"), "_callback", None)
    return getattr(callback, "__self__", None)


def _from_teardown_callback(context: dict[str, Any]) -> bool:
    """Whether this context came out of the teardown callback above.

    Two routes to the same answer. The first reads the handle's callback, which
    is exact but leans on a private attribute; the second reads the message
    asyncio composed, which is stable but stringly. Either is enough, and
    needing only one is what keeps a renamed internal from turning this into
    silence — it turns it back into noise.
    """
    callback = getattr(context.get("handle"), "_callback", None)
    func = getattr(callback, "__func__", callback)
    if getattr(func, "__qualname__", "") == CALLBACK:
        return True
    return CALLBACK in str(context.get("message", ""))


class TeardownNoise:
    """Counts the swallowed teardown errors, and reports the first one."""

    def __init__(self) -> None:
        self.count = 0
        #: What the first one was, kept for `/api/health` so the answer does
        #: not depend on the console still holding the line that named it.
        self.first: str | None = None

    def matches(self, context: dict[str, Any]) -> bool:
        exc = context.get("exception")
        # Only an OSError, and only from that callback. A `TypeError` out of
        # the same place would be a real bug and is left to be printed.
        return isinstance(exc, OSError) and _from_teardown_callback(context)

    def record(self, context: dict[str, Any]) -> None:
        self.count += 1
        if self.count > 1:
            return

        exc = context.get("exception")
        transport = _transport(context)
        peer = sock = None
        if transport is not None:
            try:
                peer = transport.get_extra_info("peername")
                sock = transport.get_extra_info("sockname")
            except Exception:  # noqa: BLE001 - a diagnostic must not add a fault
                pass
        self.first = (
            f"{type(exc).__name__} on {type(transport).__name__ if transport else '?'} "
            f"peer={peer} local={sock}"
        )
        log.warning(
            "swallowing a Windows socket-teardown error from asyncio (%s). "
            "The connection was already gone; nothing was lost. Further "
            "occurrences are counted in /api/health and not logged. See "
            "pcmonitor/proactor.py.",
            self.first,
        )

    def to_dict(self) -> dict[str, Any]:
        return {"count": self.count, "first": self.first}


def install(loop: Any) -> tuple[TeardownNoise, Callable[[], None]]:
    """Filter the loop's exception handler; return the counter and an undo.

    The previous handler is kept and everything unmatched is passed straight to
    it, so this narrows what is printed and never replaces the reporting. `None`
    means asyncio's built-in, which `default_exception_handler` is.
    """
    noise = TeardownNoise()
    previous = loop.get_exception_handler()

    def handler(loop_: Any, context: dict[str, Any]) -> None:
        if noise.matches(context):
            noise.record(context)
            return
        if previous is not None:
            previous(loop_, context)
        else:
            loop_.default_exception_handler(context)

    loop.set_exception_handler(handler)

    def restore() -> None:
        loop.set_exception_handler(previous)

    return noise, restore
