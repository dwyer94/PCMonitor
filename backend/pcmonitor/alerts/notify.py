"""ntfy push.

The whole point of alerting is that it reaches a phone whether or not anything
is open on the PC, so this is the delivery path that matters most and the one
most likely to fail — it is the only part of the pipeline that depends on a
network and a third party.

Two properties follow from that:

* **It never runs on the poll loop.** Sending is an awaited coroutine driven by
  the alert worker task, so a ten-second ntfy timeout delays a notification and
  nothing else. Sampling and history keep running.
* **A failed push is not a lost alert.** The SQLite event is written regardless
  and by a different path, so a dead network costs the notification, never the
  record.

No topic is configured by default. On the public server a topic is a shared
secret in the weakest sense — anyone who guesses it can read the alerts — so
inventing one on the user's behalf would be quietly publishing their telemetry.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx

log = logging.getLogger("pcmonitor.alerts.notify")

#: ntfy priorities: 1 min, 3 default, 5 max. Max deliberately bypasses a phone's
#: do-not-disturb — a thermal runaway at 3am is exactly that case.
_PRIORITY = {"info": "2", "warning": "4", "critical": "5"}
_TAGS = {
    "info": "information_source",
    "warning": "warning",
    "critical": "rotating_light",
}


def _header_safe(text: str) -> str:
    """ntfy carries the title in an HTTP header, which is not UTF-8.

    Titles here are full of degree signs, so anything outside latin-1 is folded
    away rather than allowed to raise mid-send. The body is a normal UTF-8
    request body and keeps the real text.
    """
    return text.encode("latin-1", "replace").decode("latin-1")


class NtfyNotifier:
    def __init__(
        self,
        url: str = "https://ntfy.sh",
        topic: str | None = None,
        token: str | None = None,
        timeout: float = 10.0,
        retries: int = 3,
    ) -> None:
        self.url = url.rstrip("/")
        self.topic = topic
        self.token = token
        self.timeout = timeout
        self.retries = max(1, retries)
        self._client: httpx.AsyncClient | None = None
        self.sent = 0
        self.failed = 0
        self.last_error: str | None = None

    @property
    def enabled(self) -> bool:
        return bool(self.topic)

    async def open(self) -> None:
        if self.enabled and self._client is None:
            self._client = httpx.AsyncClient(timeout=self.timeout)

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def send(
        self,
        title: str,
        message: str,
        severity: str = "warning",
        tags: str | None = None,
    ) -> bool:
        if not self.enabled:
            return False
        if self._client is None:
            await self.open()
        assert self._client is not None

        headers = {
            "Title": _header_safe(title),
            "Priority": _PRIORITY.get(severity, "3"),
            "Tags": tags or _TAGS.get(severity, "warning"),
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"

        target = f"{self.url}/{self.topic}"
        delay = 1.0
        for attempt in range(1, self.retries + 1):
            try:
                response = await self._client.post(
                    target, content=message.encode("utf-8"), headers=headers
                )
                response.raise_for_status()
                self.sent += 1
                self.last_error = None
                return True
            except Exception as exc:  # noqa: BLE001 - httpx raises a family of these
                self.last_error = f"{type(exc).__name__}: {exc}"
                if attempt == self.retries:
                    break
                await asyncio.sleep(delay)
                delay *= 2

        self.failed += 1
        log.warning("ntfy push failed after %d attempts: %s", self.retries, self.last_error)
        return False

    def status(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "url": self.url if self.enabled else None,
            # The topic is the only secret protecting a public-server feed, so
            # it is not echoed back out of the API.
            "topic_configured": bool(self.topic),
            "sent": self.sent,
            "failed": self.failed,
            "last_error": self.last_error,
        }
