"""WebSocket fan-out.

Each client declares which sensors it wants and how often. The phone has no
business receiving 150 sensors at 1 Hz, and the mini window needs six of them.

Queues are depth-1 and drop the stale frame rather than the new one: if a
client cannot keep up, the correct thing to show it is the current reading, not
a backlog of old ones.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any, Callable

from .models import Frame
from .poller import Health


# eq=False keeps identity hashing: two clients requesting the same sensors at
# the same rate are still two clients, and the hub stores them in a set.
@dataclass(eq=False)
class Subscriber:
    queue: asyncio.Queue[dict[str, Any]] = field(
        default_factory=lambda: asyncio.Queue(maxsize=1)
    )
    #: Alerts, on their own queue. The frame queue is depth-1 and evicts the
    #: stale message, which is right for readings and catastrophic for an
    #: alert — the next frame is a tenth of a second away and would silently
    #: throw the alert out. Alerts are events, not samples: they queue up and
    #: wait rather than being replaced by something newer.
    priority: asyncio.Queue[dict[str, Any]] = field(
        default_factory=lambda: asyncio.Queue(maxsize=64)
    )
    #: None means "every sensor".
    sensors: set[str] | None = None
    interval: float = 1.0
    last_sent: float = 0.0
    dropped: int = 0
    alerts_dropped: int = 0

    def wants(self, now: float) -> bool:
        return (now - self.last_sent) >= self.interval - 1e-3

    def offer(self, message: dict[str, Any]) -> None:
        try:
            self.queue.put_nowait(message)
        except asyncio.QueueFull:
            try:
                self.queue.get_nowait()
                self.dropped += 1
            except asyncio.QueueEmpty:
                pass
            try:
                self.queue.put_nowait(message)
            except asyncio.QueueFull:
                pass

    def offer_priority(self, message: dict[str, Any]) -> None:
        """Queue an alert. Only a client 64 alerts behind can lose one."""
        try:
            self.priority.put_nowait(message)
        except asyncio.QueueFull:
            self.alerts_dropped += 1


def frame_values(frame: Frame, sensors: set[str] | None) -> dict[str, float | None]:
    if sensors is None:
        return {key: r.value for key, r in frame.readings.items()}
    return {key: frame.readings[key].value for key in sensors if key in frame.readings}


def snapshot_message(
    frame: Frame, health: Health, static_keys: frozenset[str] | set[str] = frozenset()
) -> dict[str, Any]:
    """Full metadata plus values. Sent once on connect and after a layout change.

    ``static`` marks configuration constants — ``Critical Temperature`` and
    friends — so the picker can hide them without every client having to
    rediscover which of the 242 sensors never move.
    """
    return {
        "type": "snapshot",
        "ts": frame.ts,
        "health": health.to_dict(),
        "sensors": [
            {
                "key": key,
                "hardware": r.hardware,
                "hardware_type": r.hardware_type.value,
                "hardware_path": r.hardware_path,
                "sensor": r.sensor,
                "sensor_type": r.sensor_type.value,
                "unit": r.unit.value,
                "value": r.value,
                "static": key in static_keys,
            }
            for key, r in frame.readings.items()
        ],
    }


class Hub:
    def __init__(self) -> None:
        self._subscribers: set[Subscriber] = set()
        #: Sensor key set of the last frame, to detect layout changes.
        self._last_keys: frozenset[str] = frozenset()
        self._last_state: str | None = None
        #: Supplies the static-sensor set for snapshots. A callable rather than
        #: a value because classification changes as the run goes on, and the
        #: hub must not hold a reference to the store.
        self.static_keys: Callable[[], frozenset[str]] = frozenset

    def subscribe(self, subscriber: Subscriber) -> None:
        self._subscribers.add(subscriber)

    def unsubscribe(self, subscriber: Subscriber) -> None:
        self._subscribers.discard(subscriber)

    @property
    def count(self) -> int:
        return len(self._subscribers)

    def broadcast(self, message: dict[str, Any]) -> None:
        """Send one message to every client now, ignoring rate and subset.

        Called synchronously from the alert engine, which is itself called from
        the poll loop, so this only ever touches in-memory queues. A client's
        chosen sensor subset does not apply: an alert is not a reading, and a
        phone watching six sensors still needs to hear that the CPU is on fire.
        """
        for subscriber in self._subscribers:
            subscriber.offer_priority(message)

    def publish(self, frame: Frame, health: Health) -> None:
        """Called synchronously from the poll loop — must not block."""
        now = frame.ts
        keys = frozenset(frame.readings)
        # A changed sensor set means clients hold stale metadata; a changed
        # health state must reach clients immediately rather than at their
        # next scheduled tick.
        layout_changed = keys != self._last_keys
        state_changed = health.state != self._last_state
        self._last_keys = keys
        self._last_state = health.state

        for subscriber in self._subscribers:
            if not (layout_changed or state_changed or subscriber.wants(now)):
                continue
            subscriber.last_sent = now
            if layout_changed:
                subscriber.offer(snapshot_message(frame, health, self.static_keys()))
            else:
                subscriber.offer(
                    {
                        "type": "frame",
                        "ts": frame.ts,
                        "state": health.state,
                        "values": frame_values(frame, subscriber.sensors),
                    }
                )
