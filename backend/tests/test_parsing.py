"""Value-parsing tests.

These cover the formats LHM actually emits, including the locale variants that
would otherwise silently produce readings off by a factor of 1000.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from pcmonitor.models import Unit  # noqa: E402
from pcmonitor.parsing import parse_value  # noqa: E402


def check(raw, value, unit):
    got_value, got_unit = parse_value(raw)
    assert got_value == value, f"{raw!r}: expected value {value}, got {got_value}"
    assert got_unit is unit, f"{raw!r}: expected unit {unit}, got {got_unit}"


def test_en_us_formats():
    check("45.0 °C", 45.0, Unit.CELSIUS)
    check("1234 RPM", 1234.0, Unit.RPM)
    check("12.3 %", 12.3, Unit.PERCENT)
    check("1.325 V", 1.325, Unit.VOLT)
    check("88.4 W", 88.4, Unit.WATT)
    check("4725.3 MHz", 4725.3, Unit.MHZ)
    check("12.8 GB", 12.8, Unit.GB)


def test_non_breaking_space_before_degree():
    # This is the common real-world case: U+00A0 rather than a plain space.
    check("52.1°C", 52.1, Unit.CELSIUS)
    check("52.1 °C", 52.1, Unit.CELSIUS)


def test_de_de_formats():
    check("45,0 °C", 45.0, Unit.CELSIUS)
    check("4.725,3 MHz", 4725.3, Unit.MHZ)
    check("1,325 V", 1.325, Unit.VOLT)


def test_thousands_grouping_on_integral_units():
    # An RPM value never has decimals, so this must be 1325, not 1.325.
    check("1,325 RPM", 1325.0, Unit.RPM)
    check("1.325 RPM", 1325.0, Unit.RPM)
    check("1 325 RPM", 1325.0, Unit.RPM)
    check("1 325 RPM", 1325.0, Unit.RPM)


def test_missing_and_placeholder_values():
    for raw in (None, "", "   ", "-", "—"):
        value, _ = parse_value(raw)
        assert value is None, f"{raw!r} should parse as no reading, got {value}"

    # Zero is a real reading and must never collapse to None: a fan at 0 RPM is
    # the alert this project was built for.
    check("0 RPM", 0.0, Unit.RPM)


def test_negative_and_unusual_units():
    check("-5.5 °C", -5.5, Unit.CELSIUS)
    check("16.0 GT/s", 16.0, Unit.GTPS)
    check("1.25 x", 1.25, Unit.FACTOR)
    check("42 Furlongs", 42.0, Unit.UNKNOWN)


def run():
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    failures = 0
    for t in tests:
        try:
            t()
        except AssertionError as exc:
            failures += 1
            print(f"FAIL {t.__name__}: {exc}")
        else:
            print(f"ok   {t.__name__}")
    print(f"\n{len(tests) - failures}/{len(tests)} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(run())
