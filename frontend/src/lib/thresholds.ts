import type { Unit } from "../api/types";

export type Level = "nominal" | "warm" | "critical";

export interface Thresholds {
  warm: number | null;
  critical: number | null;
}

export const NO_THRESHOLDS: Thresholds = { warm: null, critical: null };

/** Defaults, and deliberately sparse ones.
 *
 * A default threshold is a claim about what healthy looks like, and inventing
 * that per unit would paint this dashboard in colour it has not earned. Two
 * sensor types have a defensible general answer; the rest get none until a
 * human sets one, and an unthresholded tile is simply never coloured.
 *
 * `Fan` is the pointed omission. Six sensors on this machine read 0 RPM
 * legitimately — three empty headers and a zero-fan GPU at idle — so any
 * default low-RPM band would light up six tiles red on a perfectly healthy
 * machine and teach the operator to ignore red. The backend's shipped rules
 * solve this by gating every zero-RPM rule on temperature; a tile has no such
 * gate, so it gets no default.
 */
export function defaultThresholds(sensorType: string, _unit: Unit): Thresholds {
  switch (sensorType) {
    case "Temperature":
      return { warm: 70, critical: 85 };
    case "Load":
      return { warm: 85, critical: 95 };
    default:
      return NO_THRESHOLDS;
  }
}

/** Ascending bands only, matching the brief's normal / warm / critical.
 *
 * An absent reading is `nominal` — it is not evidence of a breach, and the
 * tile shows it as `—` rather than as a value. Absence is rendered as absence
 * everywhere in this app; it is never coloured and never plotted. */
export function levelFor(value: number | null | undefined, thresholds: Thresholds): Level {
  if (value === null || value === undefined || !Number.isFinite(value)) return "nominal";
  if (thresholds.critical !== null && value >= thresholds.critical) return "critical";
  if (thresholds.warm !== null && value >= thresholds.warm) return "warm";
  return "nominal";
}

export function hasThresholds(thresholds: Thresholds): boolean {
  return thresholds.warm !== null || thresholds.critical !== null;
}
