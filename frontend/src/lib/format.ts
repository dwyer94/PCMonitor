import type { Unit } from "../api/types";

/** Decimal places are a property of the unit, never of the current magnitude.
 *
 * This is the rule the brief singles out: a fan that reads `841.0` and then
 * `1201` as it crosses a power of ten is jittering its own column width, which
 * reads as cheap and — worse on an instrument — makes two readings hard to
 * compare at a glance. Every value of a given unit gets the same number of
 * places forever, whatever it currently happens to be.
 */
const UNIT_DECIMALS: Record<Unit, number> = {
  "°C": 1,
  RPM: 0,
  "%": 1,
  V: 3,
  W: 1,
  A: 2,
  MHz: 0,
  GB: 2,
  MB: 0,
  "KB/s": 1,
  "MB/s": 2,
  "GT/s": 1,
  FPS: 0,
  x: 2,
  "": 1,
};

/** 44 sensors here report an empty unit, and they are not all the same kind of
 *  number: `Factor|Core #1` is 52.25 and wants two places, a fan `Control` is
 *  a percentage. Where the unit cannot answer, the sensor type can. */
const TYPE_DECIMALS: Record<string, number> = {
  Factor: 2,
  Control: 0,
  Level: 1,
};

export function decimalsFor(unit: Unit, sensorType?: string): number {
  if (unit === "" && sensorType && sensorType in TYPE_DECIMALS) {
    return TYPE_DECIMALS[sensorType]!;
  }
  return UNIT_DECIMALS[unit] ?? 1;
}

/** The em-dash is deliberate and load-bearing: a sensor that did not report is
 *  shown as *nothing*, never as 0. A fan at 0 RPM is an alarm; a fan that LHM
 *  dropped for one poll is not, and the two must never look alike. */
export const ABSENT = "—";

export function formatValue(
  value: number | null | undefined,
  unit: Unit,
  sensorType?: string,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ABSENT;
  return value.toFixed(decimalsFor(unit, sensorType));
}

/** Axis labels on a sparkline, where a fixed unit width would waste space that
 *  the trace needs. Still never magnitude-dependent within one chart: the
 *  caller passes the same `places` for both ends of the scale. */
export function formatAxis(value: number, places: number): string {
  return value.toFixed(places);
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return ABSENT;
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

export function formatClock(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** Tile channel numbers, chart-recorder style: CH 01, CH 02. Zero-padded so
 *  the column does not shuffle when the eleventh tile is added. */
export function channelNumber(index: number): string {
  return String(index + 1).padStart(2, "0");
}
