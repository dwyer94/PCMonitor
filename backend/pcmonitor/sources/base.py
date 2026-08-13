"""Source interface.

Deliberately split into ``fetch`` (get the raw payload) and ``parse`` (turn it
into readings). The recorder stores raw payloads, so replay re-runs the real
parsing code rather than a parallel implementation that can drift from it.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any

from ..models import Reading


@dataclass(slots=True)
class SourceResult:
    readings: list[Reading] = field(default_factory=list)
    raw: Any = None
    ok: bool = True
    error: str | None = None


class Source(ABC):
    #: Stable identifier, used as the key under which raw payloads are recorded.
    name: str = "source"

    async def open(self) -> None:
        """Acquire whatever the source needs. Safe to call once at startup."""

    @abstractmethod
    async def fetch(self) -> Any:
        """Return the raw, unparsed payload for this tick."""

    @abstractmethod
    def parse(self, raw: Any) -> list[Reading]:
        """Turn a raw payload into readings. Must be pure and side-effect free."""

    async def read(self) -> SourceResult:
        try:
            raw = await self.fetch()
        except Exception as exc:  # noqa: BLE001 - a dead source must not kill the loop
            return SourceResult(ok=False, error=f"{type(exc).__name__}: {exc}")
        try:
            return SourceResult(readings=self.parse(raw), raw=raw)
        except Exception as exc:  # noqa: BLE001
            return SourceResult(raw=raw, ok=False, error=f"parse failed: {exc}")

    async def close(self) -> None:
        """Release resources."""
