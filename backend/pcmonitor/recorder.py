"""Raw payload recorder.

Writes one JSON line per poll containing every source's untouched payload.
Recording raw rather than parsed readings means a capture stays useful after
the parsers change, and lets replay exercise the real parsing path.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


class Recorder:
    def __init__(self, path: Path, enabled: bool = False) -> None:
        self.path = path
        self.enabled = enabled
        self._fh = None
        self.written = 0

    def open(self) -> None:
        if not self.enabled:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._fh = self.path.open("a", encoding="utf-8")

    def write(self, ts: float, payloads: dict[str, Any]) -> None:
        if not self.enabled or self._fh is None:
            return
        line = json.dumps({"ts": ts, "sources": payloads}, separators=(",", ":"))
        self._fh.write(line + "\n")
        # Flushed every tick: a capture that loses its tail loses the event it
        # was recording. One flush per second costs nothing.
        self._fh.flush()
        self.written += 1

    def close(self) -> None:
        if self._fh is not None:
            self._fh.close()
            self._fh = None
