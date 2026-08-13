"""Replay source.

Reads a capture produced by `Recorder` and re-emits it through the same
parsers that handled it live, so replaying a real thermal event tests the
actual code path rather than a stand-in.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from ..models import Reading
from .base import Source
from .lhm import LHMSource
from .nvml import NVMLSource
from .synthetic import SyntheticSource


class ReplaySource(Source):
    """Composite source: stands in for the entire live source set."""

    name = "replay"

    def __init__(self, path: Path, speed: float = 1.0, loop: bool = True) -> None:
        self.path = path
        self.speed = speed
        self.loop = loop
        self.frames: list[dict[str, Any]] = []
        self.index = 0
        self.exhausted = False
        # Parsers only — none of these are opened, so no hardware is touched.
        self._parsers: dict[str, Source] = {
            "lhm": LHMSource(url=""),
            "nvml": NVMLSource(),
            "synthetic": SyntheticSource(),
        }

    async def open(self) -> None:
        if not self.path.exists():
            raise FileNotFoundError(f"no capture to replay at {self.path}")
        with self.path.open("r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    self.frames.append(json.loads(line))
                except json.JSONDecodeError:
                    # A capture truncated mid-write by the crash it recorded is
                    # expected. Keep everything up to the damage.
                    break
        if not self.frames:
            raise ValueError(f"capture at {self.path} contains no frames")

    async def fetch(self) -> Any:
        if not self.frames:
            return {"sources": {}}
        if self.index >= len(self.frames):
            if not self.loop:
                self.exhausted = True
                return self.frames[-1]
            self.index = 0
        # `speed` advances more than one recorded frame per tick when > 1.
        frame = self.frames[self.index]
        self.index += max(1, int(self.speed))
        return frame

    def parse(self, raw: Any) -> list[Reading]:
        out: list[Reading] = []
        for source_name, payload in (raw.get("sources") or {}).items():
            parser = self._parsers.get(source_name)
            if parser is None or payload is None:
                continue
            try:
                out.extend(parser.parse(payload))
            except Exception:  # noqa: BLE001 - one bad payload must not kill the frame
                continue
        return out

    @property
    def progress(self) -> str:
        return f"{min(self.index, len(self.frames))}/{len(self.frames)}"
