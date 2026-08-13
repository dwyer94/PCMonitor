"""Parsing LHM's display-formatted sensor values.

LHM does not expose raw numbers. `/data.json` carries strings that have already
been rendered for a human in the server's culture, e.g.::

    "45.0 °C"    "1234 RPM"    "12.3 %"    "1.325 V"    "88.4 W"
    "4.725,3 MHz"     (de-DE)
    "45,0 °C"    (de-DE)

so the separator convention is not knowable up front, and the space before the
degree sign is usually U+00A0. Everything here is about surviving that.
"""

from __future__ import annotations

import re

from .models import Unit

# LHM (and .NET number formatting generally) uses non-breaking and thin spaces
# as group separators and before unit suffixes.
_SPACE_CHARS = "     "
_SPACE_TABLE = {ord(c): " " for c in _SPACE_CHARS}

# Leading number: must start with a digit (after an optional sign), then any run
# of digits, separators and grouping spaces. Everything after is the unit.
_NUM_RE = re.compile(r"^\s*([+-]?\d[\d.,'\s]*?)\s*([^\d]*)$")

_UNIT_ALIASES: dict[str, Unit] = {
    "°c": Unit.CELSIUS,
    "c": Unit.CELSIUS,
    "rpm": Unit.RPM,
    "%": Unit.PERCENT,
    "v": Unit.VOLT,
    "w": Unit.WATT,
    "a": Unit.AMP,
    "mhz": Unit.MHZ,
    "gb": Unit.GB,
    "mb": Unit.MB,
    "kb/s": Unit.KBPS,
    "mb/s": Unit.MBPS,
    "gt/s": Unit.GTPS,
    "fps": Unit.FPS,
    "x": Unit.FACTOR,
}

# Units LHM only ever renders as whole numbers. For these, a single separator
# followed by exactly three digits is a thousands group, not a decimal point —
# this is what stops "1,325 RPM" being read as 1.325 RPM.
_INTEGRAL_UNITS = frozenset({Unit.RPM})


def parse_unit(raw: str) -> Unit:
    token = raw.translate(_SPACE_TABLE).strip().lower()
    if not token:
        return Unit.UNKNOWN
    # Normalise the several degree-sign spellings that show up in the wild.
    token = token.replace("℃", "°c").replace("º", "°")
    return _UNIT_ALIASES.get(token, Unit.UNKNOWN)


def _to_float(num: str, unit: Unit) -> float | None:
    """Resolve separators to a float.

    Rules, in order:
      * both ``.`` and ``,`` present -> the rightmost one is the decimal mark
      * one separator, repeated -> all are thousands groups
      * one separator followed by exactly 3 digits -> ambiguous; thousands only
        when the unit is always integral, decimal otherwise (voltages are the
        common "1.325" case)
      * anything else -> decimal
    """
    cleaned = num.translate(_SPACE_TABLE).replace(" ", "").replace("'", "")
    if not cleaned:
        return None

    dot = cleaned.rfind(".")
    comma = cleaned.rfind(",")

    if dot >= 0 and comma >= 0:
        if dot > comma:
            cleaned = cleaned.replace(",", "")
        else:
            cleaned = cleaned.replace(".", "").replace(",", ".")
    elif dot >= 0 or comma >= 0:
        sep = "." if dot >= 0 else ","
        parts = cleaned.split(sep)
        frac = parts[-1]
        if len(parts) > 2 or (len(frac) == 3 and unit in _INTEGRAL_UNITS):
            cleaned = cleaned.replace(sep, "")
        else:
            cleaned = cleaned.replace(sep, ".")

    try:
        return float(cleaned)
    except ValueError:
        return None


def parse_value(raw: str | None) -> tuple[float | None, Unit]:
    """Turn one LHM value string into ``(value, unit)``.

    Returns ``(None, ...)`` for blanks and placeholders — LHM emits an empty
    string or a dash for a sensor that exists but has no current reading, and
    that is meaningfully different from zero.
    """
    if raw is None:
        return None, Unit.UNKNOWN

    text = raw.translate(_SPACE_TABLE).strip()
    if not text or text in {"-", "--", "—", "n/a", "N/A"}:
        return None, Unit.UNKNOWN

    match = _NUM_RE.match(text)
    if not match:
        # No leading number at all: might still name a unit we recognise.
        return None, parse_unit(text)

    num_raw, unit_raw = match.group(1), match.group(2)
    unit = parse_unit(unit_raw)
    return _to_float(num_raw, unit), unit
