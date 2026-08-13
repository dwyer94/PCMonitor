import type { Thresholds } from "./thresholds";

/** The two rules every chart in this app obeys, in one place.
 *
 * They were written for the live sparkline and are now shared with the history
 * view, which needs them more: a post-mortem is read *because* something went
 * wrong, so a line drawn through time a sensor was not reporting is not a
 * cosmetic flaw there — it is a fabricated measurement in the one document
 * anybody will look at afterwards.
 */

export interface Scale {
  min: number;
  max: number;
}

/** Contiguous runs of real readings.
 *
 * **Two things end a run, and the second one was found in the wild.**
 *
 * A `null` is a hole: the sensor was absent from a frame that was recorded.
 * Joining across it would draw a straight line through time the sensor was not
 * reporting, and on a temperature that invented line is indistinguishable from
 * a real one.
 *
 * A **jump in time** is the other hole, and it leaves no null behind to mark
 * it: when the backend was not running there is no frame at all, so the series
 * simply skips from 20:23 to 20:24 with two perfectly good readings either
 * side. Drawn naively that is a clean line straight across a gap the view is
 * simultaneously hatching as an unclean shutdown — the chart contradicting its
 * own marker. `maxStep` is what stops it; see `maxStepFor` for where the number
 * comes from. It defaults to Infinity so a caller that has no time base (and
 * there is none) keeps the old behaviour rather than guessing.
 */
export function segments(
  ts: number[],
  values: (number | null)[],
  maxStep = Infinity,
): Array<Array<[number, number]>> {
  const runs: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  for (let i = 0; i < ts.length; i++) {
    const value = values[i];
    if (value === null || value === undefined || !Number.isFinite(value)) {
      if (current.length > 0) runs.push(current);
      current = [];
      continue;
    }
    if (current.length > 0 && ts[i]! - ts[i - 1]! > maxStep) {
      runs.push(current);
      current = [];
    }
    current.push([ts[i]!, value]);
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

/** The interval this series is actually sampled at.
 *
 * The median rather than the mean, because the mean is exactly what a gap
 * inflates — and a gap is what this is being used to find. Null below three
 * points: two samples an hour apart could be a 1 Hz series with a gap in it or
 * a series sampled hourly, and nothing in the data says which. */
export function typicalStep(ts: number[]): number | null {
  if (ts.length < 3) return null;
  const diffs: number[] = [];
  for (let i = 1; i < ts.length; i++) {
    const diff = ts[i]! - ts[i - 1]!;
    if (diff > 0) diffs.push(diff);
  }
  if (diffs.length === 0) return null;
  diffs.sort((a, b) => a - b);
  return diffs[diffs.length >> 1]!;
}

/** How big a step has to be before it is a hole rather than a slow poll.
 *
 * Three times the sampling interval, taken from the data itself and floored at
 * the tier's bucket where one is known. Three is deliberately loose: a poll
 * that ran long, a stride, or an interval the operator changed mid-window must
 * not shatter a trace into fragments, while the smallest gap the backend will
 * even record as an event is fifteen times the poll interval. */
export function maxStepFor(ts: number[], bucketSeconds?: number | null): number {
  const step = typicalStep(ts);
  const base = Math.max(step ?? 0, bucketSeconds ?? 0);
  return base > 0 ? base * 3 : Infinity;
}

/** The band a trace is drawn in, from the data and — cautiously — the limits. */
export function scaleFor(values: (number | null)[], thresholds: Thresholds): Scale {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (value === null || value === undefined || !Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (min === Infinity) return { min: 0, max: 1 };

  // A flat trace still needs a band to sit in, or every point lands on one
  // row and the divide below is by zero.
  if (max - min < 1e-9) {
    const pad = Math.max(Math.abs(max) * 0.05, 0.5);
    return { min: min - pad, max: max + pad };
  }

  const pad = (max - min) * 0.12;
  let lo = min - pad;
  let hi = max + pad;

  // A threshold line is drawn only when it already falls near the data. If an
  // 85 degree critical limit forced the scale on a sensor sitting at 45, the
  // trace would be squashed into the bottom third and the drift this whole
  // project exists to notice would become invisible.
  for (const limit of [thresholds.warm, thresholds.critical]) {
    if (limit === null) continue;
    if (limit > min - pad * 2 && limit < max + pad * 2) {
      lo = Math.min(lo, limit - pad * 0.3);
      hi = Math.max(hi, limit + pad * 0.3);
    }
  }
  return { min: lo, max: hi };
}

/** Extremes and the count of real samples, for a lane header.
 *
 * Absence is skipped rather than counted, so "0 of 900" is a sensor that was
 * not reporting for the whole range — which is a different fact from a sensor
 * that read zero, and the header says which. */
export function summarise(values: (number | null)[]): {
  min: number | null;
  max: number | null;
  last: number | null;
  samples: number;
} {
  let min: number | null = null;
  let max: number | null = null;
  let last: number | null = null;
  let samples = 0;
  for (const value of values) {
    if (value === null || value === undefined || !Number.isFinite(value)) continue;
    samples++;
    last = value;
    if (min === null || value < min) min = value;
    if (max === null || value > max) max = value;
  }
  return { min, max, last, samples };
}

/** Index of the sample at or just before `t`, or -1 before the series starts.
 *
 * Binary search over the shared time axis: the crosshair asks this once per
 * lane per pointer move, over as many as 2,000 points. Never interpolates —
 * a crosshair reads out a sample that exists, or reads out nothing. */
export function indexAt(ts: number[], t: number): number {
  if (ts.length === 0 || t < ts[0]!) return -1;
  let lo = 0;
  let hi = ts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ts[mid]! <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
