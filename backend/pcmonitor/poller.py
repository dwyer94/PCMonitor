"""The poll loop.

One background task owns sampling, independent of whether any client is
connected: the history log matters most precisely when nobody is watching.

Two properties this loop must hold onto:

* **Polls never overlap.** A slow LHM response delays the next tick rather than
  stacking a second request on top of it.
* **Frozen is not the same as live.** LHM can wedge and keep serving its last
  values forever with a perfectly healthy HTTP 200. A dashboard that renders
  those as current readings is worse than one that admits it has lost the plot.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from dataclasses import asdict, dataclass, field
from typing import Any, Callable, Iterable

from .derived import compute_derived
from .models import Frame
from .recorder import Recorder
from .sources.base import Source

log = logging.getLogger("pcmonitor.poller")

FrameListener = Callable[[Frame, "Health"], None]


@dataclass
class SourceHealth:
    name: str
    ok: bool = False
    error: str | None = None
    last_ok_ts: float | None = None
    reading_count: int = 0
    identical_polls: int = 0
    frozen: bool = False
    diagnostic: dict[str, Any] | None = None


@dataclass
class Health:
    #: One of "starting", "live", "degraded", "frozen", "down".
    state: str = "starting"
    poll_count: int = 0
    last_poll_ts: float | None = None
    last_poll_duration_ms: float | None = None
    sources: dict[str, SourceHealth] = field(default_factory=dict)
    #: Keys that more than one reading claimed on the last frame. A reading is
    #: lost for every entry here, so this is reported even though it is not a
    #: state the poller can act on.
    collision_keys: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "state": self.state,
            "poll_count": self.poll_count,
            "last_poll_ts": self.last_poll_ts,
            "last_poll_duration_ms": self.last_poll_duration_ms,
            "sources": {name: asdict(sh) for name, sh in self.sources.items()},
            "collisions": len(self.collision_keys),
            "collision_keys": sorted(set(self.collision_keys)),
        }


def _signature(payload: Any) -> str:
    try:
        blob = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
    except (TypeError, ValueError):
        blob = repr(payload)
    return hashlib.blake2b(blob.encode("utf-8", "replace"), digest_size=16).hexdigest()


class Poller:
    def __init__(
        self,
        sources: Iterable[Source],
        interval: float = 1.0,
        stale_polls: int = 10,
        recorder: Recorder | None = None,
    ) -> None:
        self.sources = list(sources)
        self.interval = interval
        self.stale_polls = stale_polls
        self.recorder = recorder
        self.health = Health(sources={s.name: SourceHealth(name=s.name) for s in self.sources})
        self.latest: Frame | None = None
        self._signatures: dict[str, str] = {}
        self._collisions_logged: tuple[str, ...] = ()
        self._listeners: list[FrameListener] = []
        self._task: asyncio.Task[None] | None = None
        self._stopping = asyncio.Event()

    # --- listeners --------------------------------------------------------

    def add_listener(self, listener: FrameListener) -> None:
        self._listeners.append(listener)

    def remove_listener(self, listener: FrameListener) -> None:
        if listener in self._listeners:
            self._listeners.remove(listener)

    # --- lifecycle --------------------------------------------------------

    async def start(self) -> None:
        for source in self.sources:
            try:
                await source.open()
            except Exception as exc:  # noqa: BLE001
                sh = self.health.sources[source.name]
                sh.ok = False
                sh.error = f"open failed: {exc}"
                log.warning("source %s failed to open: %s", source.name, exc)
        if self.recorder is not None:
            self.recorder.open()
        self._task = asyncio.create_task(self._run(), name="pcmonitor-poller")

    async def stop(self) -> None:
        self._stopping.set()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        for source in self.sources:
            try:
                await source.close()
            except Exception:  # noqa: BLE001
                pass
        if self.recorder is not None:
            self.recorder.close()

    # --- the loop ---------------------------------------------------------

    async def _run(self) -> None:
        loop = asyncio.get_running_loop()
        next_tick = loop.time()
        while not self._stopping.is_set():
            started = loop.time()
            try:
                await self._poll_once()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - the loop outlives any single failure
                log.exception("poll failed")

            self.health.last_poll_duration_ms = round((loop.time() - started) * 1000, 2)

            # Fixed-rate schedule that skips missed slots instead of trying to
            # catch up in a burst.
            next_tick += self.interval
            now = loop.time()
            if next_tick <= now:
                next_tick = now + self.interval
            try:
                await asyncio.wait_for(self._stopping.wait(), timeout=next_tick - now)
            except (asyncio.TimeoutError, TimeoutError):
                pass

    async def _poll_once(self) -> None:
        frame = Frame(ts=time.time())
        payloads: dict[str, Any] = {}

        results = await asyncio.gather(*(source.read() for source in self.sources))

        for source, result in zip(self.sources, results):
            sh = self.health.sources[source.name]
            sh.ok = result.ok
            sh.error = result.error
            sh.reading_count = len(result.readings)
            sh.diagnostic = getattr(source, "diagnostic", None)

            if result.ok:
                sh.last_ok_ts = frame.ts
                payloads[source.name] = result.raw

                signature = _signature(result.raw)
                if self._signatures.get(source.name) == signature:
                    sh.identical_polls += 1
                else:
                    sh.identical_polls = 0
                self._signatures[source.name] = signature
                sh.frozen = sh.identical_polls >= self.stale_polls
            else:
                sh.frozen = False
                sh.identical_polls = 0

            for reading in result.readings:
                frame.add(reading, source.name)

        for reading in compute_derived(frame):
            frame.add(reading, "derived")

        self.health.poll_count += 1
        self.health.last_poll_ts = frame.ts
        self.health.state = self._evaluate_state()
        self.health.collision_keys = frame.collisions
        self.latest = frame

        # Logged only when the set changes, not every poll: a collision is a
        # property of the sensor tree, so it repeats identically once per
        # second until the tree itself changes.
        if frame.collisions:
            signature = tuple(sorted(set(frame.collisions)))
            if signature != self._collisions_logged:
                self._collisions_logged = signature
                log.warning(
                    "%d reading(s) discarded to duplicate sensor keys: %s",
                    len(frame.collisions),
                    ", ".join(signature),
                )
        elif self._collisions_logged:
            self._collisions_logged = ()
            log.info("duplicate sensor keys cleared")

        if self.recorder is not None and payloads:
            self.recorder.write(frame.ts, payloads)

        for listener in list(self._listeners):
            try:
                listener(frame, self.health)
            except Exception:  # noqa: BLE001 - a bad listener must not stop sampling
                log.exception("frame listener failed")

    def _evaluate_state(self) -> str:
        healths = list(self.health.sources.values())
        if not healths:
            return "down"
        live = [h for h in healths if h.ok]
        if not live:
            return "down"
        if any(h.frozen for h in live):
            return "frozen"
        if len(live) < len(healths):
            return "degraded"
        return "live"
