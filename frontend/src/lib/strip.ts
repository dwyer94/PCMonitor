import type { SensorMeta, Unit } from "../api/types";
// The extension is load-bearing: `tests/test_strip.ts` is run by plain Node,
// which strips types but performs no extension rewriting, so a *value* import
// between two files under `src` has to name the file. See the note in
// docs/traps.md — `./sensors.js` fails here too.
import { groupByHardware } from "./sensors.ts";

/** The strip chart: what it carries, and what a height on it means.
 *
 * The brief calls this the signature element — "a continuous strip-chart across
 * the bottom edge, scrolling right to left, last 60 minutes of every tracked
 * sensor as thin overlaid traces. Ambient rather than precise; it makes slow
 * drift visible without anyone reading a number." Three decisions turn that
 * sentence into something drawable, and all three are here rather than in the
 * component, because they are the parts that can be wrong.
 *
 * ## 1. "Every tracked sensor" is 261 sensors, and drawing them would hide the
 * thing this is for.
 *
 * The strip carries **every non-static Temperature and Fan**, and nothing else.
 * Those are the two quantities that move when the *machine's condition*
 * changes: a pump losing flow shows up as temperature climbing and fans
 * ramping to chase it, which is the failure this project was built after.
 *
 * Load, Clock, Voltage and Power were considered and left out on purpose. They
 * move with whatever the machine happens to be *doing*, not with what state it
 * is in — this machine reports 35 non-static Load sensors alone, 18 of them
 * per-core, and eighteen traces slamming between 0 and 100% would fill the
 * strip with workload noise and bury a two-degree drift completely. Power is
 * the same argument one step removed: it is what drives the temperature, and
 * the temperature is already here.
 *
 * `static` does real work in this filter and is not just tidiness. LHM reports
 * `Thermal Sensor Critical High Limit`, `Warning Temperature` and
 * `Temperature Sensor Resolution` as temperature sensors; they are datasheet
 * constants, and eleven flat lines from the DIMM and SSD SPD blocks would be
 * eleven traces that can never carry information. Note the consequence, which
 * is deliberate: a fan that has read a constant 0 RPM for the whole
 * classification window is dropped from the strip. That is *not* a hole in the
 * fan alarm — the fan alarm is a backend rule evaluated against the live frame
 * (see the static/threshold note in docs/traps.md), and this is an ambient trend
 * display with no alarm in it. A fan that *stops* while the strip is watching
 * has changed, is therefore not static, and draws the cliff.
 *
 * ## 2. Overlaid traces, and the palette has no colour to tell them apart.
 *
 * `/history` gave each sensor a lane; a strip has no room for lanes and the
 * brief asks for overlay. So the traces are not distinguished at all — they are
 * one weight, one colour, at low opacity. What makes that readable is that
 * every trace is drawn as **departure from its own median over the window**, on
 * a fixed scale for its unit:
 *
 *     y = centre - (value - median) / band
 *
 * so the picture is not "twenty sensors' values", which would be meaningless
 * with °C and RPM on one axis. It is *"how far each sensor is from its own
 * normal for the last hour"* — a quiet machine is a tight band along the centre
 * line, and anything drifting peels out of it. That is the one thing a reader
 * is meant to be able to conclude, it needs no y axis because vertical position
 * is a difference rather than a value, and it is why no trace needs a label.
 *
 * The scale is **fixed by unit and never derived from the data**. A chart that
 * rescales itself to whatever it currently holds draws a 0.2 °C wobble and a
 * 20 °C climb identically, which is the exact opposite of the requirement.
 *
 * ## 3. It runs forever, on a dashboard that is up all day.
 *
 * Handled by the bucket ring at the bottom of this file rather than by an
 * animation strategy: one point per 10 seconds per sensor caps the whole chart
 * at ~360 points a trace no matter how long it has been open, and at a
 * 60-minute window across a typical screen one second of time is under half a
 * pixel — so there is nothing for an animation to interpolate and the scroll is
 * just the redraw. Nothing here uses `requestAnimationFrame`, which is as well:
 * it never fires in a browser pane that is not on screen.
 *
 * **Measured on this machine**, building paths through the real `segments()`:
 * 22 traces of 360 bucketed points cost 2.5 ms and 285 KB of path string, which
 * at one redraw every two seconds is 0.12% of a core sustained. The naive shape
 * — the same sensors kept at the 1 Hz the socket delivers, redrawn every
 * frame — costs 24 ms and 2.8 MB, or 2.4% of a core and 2.8 MB/s of string
 * churn, forever. Twenty times the cost for detail no screen can draw is what
 * the ring is for, and 48 traces bucketed still only costs 4.2 ms.
 */

/** 60 minutes, from the brief, and not adjustable.
 *
 * The dashboard's `span` control belongs to the sparklines. Giving the strip
 * its own would be a persisted setting, and a persisted setting is a layout
 * document — see the note on `stripChannels` for why this view deliberately
 * has neither. */
export const STRIP_WINDOW_SECONDS = 3600;

/** One point per 10 seconds. Two jobs at once: it bounds the redraw at ~360
 *  points a trace forever, and it is the coarsest tier `/api/history` will
 *  return for an hour, so the seeded past and the live tail land on the same
 *  grid instead of the seam between them reading as a change of sample rate. */
export const STRIP_BUCKET_SECONDS = 10;

/** Sensor types the strip carries. See the argument at the top of the file. */
export const STRIP_TYPES = new Set(["Temperature", "Fan"]);

/** A ceiling, not a target. This machine offers 22 and the number is stable,
 *  but a board with a hundred thermistors should not be able to turn the strip
 *  into a grey block — and past a few dozen hairlines nothing further is
 *  legible anyway. Ordering is by hardware, so the cap drops the least
 *  interesting hardware last. */
const MAX_CHANNELS = 48;

export interface StripChannel {
  key: string;
  hardware: string;
  sensor: string;
  sensorType: string;
  unit: Unit;
}

/** Which sensors the strip draws, derived from the live catalog every time.
 *
 * **Derived, never persisted, and that is the decision rather than an
 * omission.** Every other view here owns a layout document because the operator
 * arranges it; the strip has nothing to arrange — no order (the traces are
 * overlaid), no size, no span (60 minutes is in the brief). "If it gets its own
 * persisted anything, it gets a layout document" cuts both ways, and the
 * cheaper side of it is to give it nothing to persist.
 *
 * Deriving it live also fixes a real failure a saved set would have. Static
 * classification is *provisional and reverts*: seconds after a backend restart
 * this machine reports 162 sensors static, settling to ~100 once they have been
 * seen to move. A set chosen once and written down would freeze whichever
 * moment it was first opened in — and would keep doing so after a CPU swap, for
 * the same reason `lib/starter.ts` selects by type rather than naming sensors.
 */
export function stripChannels(catalog: SensorMeta[]): StripChannel[] {
  const wanted = catalog.filter((s) => !s.static && STRIP_TYPES.has(s.sensor_type));
  // Ordered by the picker's rule rather than a second one: hardware rank, then
  // sensor type, then name. Overlaid traces have no visible order, but the cap
  // does, and a cap that dropped a different sensor on every poll would make
  // traces flicker in and out.
  const channels: StripChannel[] = [];
  for (const group of groupByHardware(wanted)) {
    for (const sensor of group.sensors) {
      channels.push({
        key: sensor.key,
        hardware: sensor.hardware,
        sensor: sensor.sensor,
        sensorType: sensor.sensor_type,
        unit: sensor.unit,
      });
    }
  }
  return channels.slice(0, MAX_CHANNELS);
}

/** Half the strip's linear height, in the sensor's own unit.
 *
 * **Measured, not guessed.** Over a real in-use hour and a real idle hour on
 * this machine, the 95th percentile of |value - hour median| came out at 0.5 to
 * 11 °C across the sixteen temperatures (most under 4) and 42 to 77 RPM on the
 * two populated fan headers. So ±10 °C leaves an ordinary wobble as a calm line
 * near the centre and still has room above it for a CPU under load, and ±400
 * RPM keeps a fan curve legible while putting the GPU's 0 → 1200 RPM
 * spin-up — which is a step, not a drift — hard against the edge where it
 * belongs.
 *
 * The fallback exists only so a machine reporting a temperature in some other
 * unit draws *something*; if `STRIP_TYPES` ever grows, its units belong in this
 * table with their own measurement behind them.
 */
export function bandFor(unit: Unit): number {
  switch (unit) {
    case "°C":
      return 10;
    case "RPM":
      return 400;
    default:
      return 10;
  }
}

/** What the strip treats as this sensor's normal for the window.
 *
 * The median, and not the mean or the first sample. The first sample is
 * whatever the machine happened to be doing 60 minutes ago and it changes every
 * bucket as the window scrolls, which would make every trace twitch vertically
 * once a bucket for no reason at all. The mean is dragged by exactly the load
 * spikes the strip is trying to see past. A median moves slowly and is not
 * moved by an excursion, which is the whole requirement.
 *
 * Null when there is nothing real to take a median of — a sensor absent for the
 * whole window has no normal, and gets no trace rather than a trace at zero.
 */
export function centreOf(values: (number | null)[]): number | null {
  const real: number[] = [];
  for (const value of values) {
    if (value === null || value === undefined || !Number.isFinite(value)) continue;
    real.push(value);
  }
  if (real.length === 0) return null;
  real.sort((a, b) => a - b);
  return real[real.length >> 1]!;
}

/** Where a reading sits on the strip: 0 at the top, 100 at the bottom.
 *
 * Linear inside the band, which is the part that is a measurement, and
 * **compressed outside it** rather than clipped or clamped. All three were
 * considered and the other two are worse in ways that matter:
 *
 * - Clipping removes the trace from the chart. A sensor that has gone far out
 *   of range is the one thing here that must not become invisible.
 * - Clamping pins it flat against the edge, where it is indistinguishable from
 *   a calm sensor that happens to sit high. Two opposite states, one shape.
 *
 * The compression `2 - 1/u` is continuous in value *and* slope at the band edge
 * (both are 1 there) and approaches 2 without reaching it, so an excursion of
 * any size stays on the chart, keeps moving when it moves, and can never be
 * mistaken for a flat line. The plot is therefore two bands tall and the
 * hairlines at ±1 band mark where the scale stops being linear.
 */
export function plotY(value: number, centre: number, band: number): number {
  const u = (value - centre) / (band || 1);
  const magnitude = Math.abs(u);
  const scaled = magnitude <= 1 ? magnitude : 2 - 1 / magnitude;
  return 50 - Math.sign(u) * scaled * 25;
}

/** The y of the ±1 band hairlines, in the same coordinates as `plotY`. */
export const BAND_EDGES = [25, 75] as const;

/** What the fixed scale is, for the one label the strip carries.
 *
 * A chart with no axis has to say what a height means somewhere, or it is
 * decoration. One line of it: `±10 °C · ±400 RPM`, built from the units
 * actually on screen so it never advertises a scale for a sensor this machine
 * does not have. */
export function bandLegend(channels: StripChannel[]): string[] {
  const units: Unit[] = [];
  for (const channel of channels) {
    if (!units.includes(channel.unit)) units.push(channel.unit);
  }
  return units.map((unit) => `±${bandFor(unit)}${unit ? ` ${unit}` : ""}`);
}

// --------------------------------------------------------------- the ring
//
// A bucket ring rather than the raw 1 Hz buffer `useSeries` keeps. Three
// reasons, and the third is the one that makes it necessary rather than merely
// cheaper:
//
//  1. Cost. Twenty-two sensors at 1 Hz over an hour is 79,200 points to rebuild
//     into path strings on every redraw, forever, on a dashboard that lives on
//     a second monitor. Bucketed it is 7,920, and it stays there.
//  2. Resolution. Nothing on this chart can show a one-second event: an hour
//     across a wide screen is under half a pixel per second.
//  3. **A uniform time axis.** `/api/history` answers an hour-long request from
//     the 10-second tier, so a buffer seeded from history and then extended at
//     1 Hz has a 10s step in its old half and a 1s step in its new one. The
//     median step — which is what `maxStepFor` uses to decide what counts as a
//     hole — flips from 10 to 1 as the live half grows, and at that moment
//     every seeded 10s step becomes "a hole" and the whole recorded past
//     shatters into 360 fragments. Bucketing the seed through the same grid as
//     the live tail removes the seam rather than tuning around it.

export interface Bucket {
  /** Start of the bucket. Quantised, so the axis is uniform by construction. */
  t: number;
  sum: number;
  /** Real samples folded in. Zero means the sensor was absent for all of them,
   *  which is absence and not a reading of zero. */
  n: number;
}

export function bucketStart(ts: number, bucketSeconds: number): number {
  return Math.floor(ts / bucketSeconds) * bucketSeconds;
}

/** Fold one sample into the ring, in place. Samples must arrive in time order.
 *
 * A `null` still opens a bucket. That is the distinction the whole chart rests
 * on: a bucket with no real samples is *absence* — the frame was recorded and
 * the sensor was not in it — and breaks the trace as a null. A stretch with no
 * bucket at all is time that was never recorded, and breaks the trace through
 * `maxStep`. Dropping nulls would turn the first into the second and claim the
 * backend was down when it was running perfectly.
 */
export function addSample(
  buckets: Bucket[],
  ts: number,
  value: number | null,
  bucketSeconds: number,
): void {
  const real = value !== null && value !== undefined && Number.isFinite(value);
  const t = bucketStart(ts, bucketSeconds);
  const last = buckets[buckets.length - 1];
  if (last && last.t === t) {
    if (real) {
      last.sum += value as number;
      last.n += 1;
    }
    return;
  }
  // Out of order, which happens for one frame after a reseed: the socket keeps
  // delivering while the history fetch is in flight. Discarded rather than
  // appended, because appending would put the axis out of order and every
  // consumer here assumes it is not.
  if (last && t < last.t) return;
  buckets.push({ t, sum: real ? (value as number) : 0, n: real ? 1 : 0 });
}

/** Drop buckets that have scrolled off the left edge. In place, from the front. */
export function trimBuckets(buckets: Bucket[], cutoff: number): void {
  let drop = 0;
  while (drop < buckets.length && buckets[drop]!.t < cutoff) drop++;
  if (drop > 0) buckets.splice(0, drop);
}

/** The ring as a series the shared chart rules can take.
 *
 * The bucket's value is the mean of the real samples in it and absent buckets
 * come back as `null` — the same rule the backend's own downsampling uses, so a
 * 10-second point on the strip means what a 10-second point in the 10s tier
 * means rather than something subtly different drawn beside it. */
export function bucketSeries(buckets: Bucket[]): { ts: number[]; values: (number | null)[] } {
  const ts: number[] = [];
  const values: (number | null)[] = [];
  for (const bucket of buckets) {
    ts.push(bucket.t);
    values.push(bucket.n > 0 ? bucket.sum / bucket.n : null);
  }
  return { ts, values };
}
