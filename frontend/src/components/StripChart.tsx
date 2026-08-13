import { useMemo } from "react";
import { maxStepFor, segments } from "../lib/series";
import {
  BAND_EDGES,
  STRIP_BUCKET_SECONDS,
  STRIP_WINDOW_SECONDS,
  bandFor,
  bandLegend,
  centreOf,
  plotY,
} from "../lib/strip";
import type { Level } from "../lib/thresholds";
import { defaultThresholds, levelFor } from "../lib/thresholds";
import type { StripStore } from "../state/useStrip";

interface Props {
  store: StripStore;
  /** The feed is not current — disconnected, frozen, or simply late. The strip
   *  keeps drawing what it has, dimmed: an hour of recorded past does not stop
   *  being true because the last second of it is missing. */
  stale: boolean;
}

/** The signature element: 60 minutes of every thermal sensor, overlaid.
 *
 * The decisions this draws are all in `lib/strip.ts` — which sensors, what a
 * height means, and why the ring is bucketed. What is left here is the drawing,
 * and two things in it are worth knowing.
 *
 * **The graticule scrolls with the data.** Vertical hairlines are placed at
 * quarter-hour boundaries in *time*, so they slide left with the traces the way
 * a grid printed on chart paper does, rather than sitting still while the trace
 * crosses them. It is the only thing on screen that makes the motion legible at
 * all: a 60-minute window across a wide display advances less than half a pixel
 * a second, which is smooth to the point of being invisible.
 *
 * **The chart is two bands tall and the linear part is the middle half.** The
 * hairlines at 25 and 75 are where the fixed scale stops being a measurement
 * and starts compressing — see `plotY`. A reader who never learns that still
 * reads the chart correctly, because everything inside those lines is honest
 * and everything outside them is unambiguously "further than the scale goes".
 */
export function StripChart({ store, stale }: Props) {
  // `get` is destructured rather than read off `store` inside the memo: the
  // store object is rebuilt on every render of the dashboard — once a second —
  // and depending on it would recompute every path on every frame, which is
  // precisely the cost the bucket ring exists to avoid.
  const { channels, get, now, revision, seeded, error } = store;

  const chart = useMemo(() => {
    const t0 = now - STRIP_WINDOW_SECONDS;
    const span = STRIP_WINDOW_SECONDS;
    const x = (t: number) => ((t - t0) / span) * 100;

    const traces: Array<{ key: string; level: Level; paths: string[] }> = [];
    for (const channel of channels) {
      const series = get(channel.key);
      if (!series || series.ts.length === 0) continue;

      // A sensor with nothing real in the window has no normal to draw a
      // departure from, so it gets no trace at all rather than a line at zero.
      const centre = centreOf(series.values);
      if (centre === null) continue;
      const band = bandFor(channel.unit);
      const y = (v: number) => plotY(v, centre, band);

      const maxStep = maxStepFor(series.ts, STRIP_BUCKET_SECONDS);
      const paths = segments(series.ts, series.values, maxStep).map((run) => {
        if (run.length === 1) {
          // One bucket standing alone between two holes. A one-point path
          // renders as nothing, so it is drawn as a tick — on a chart of an
          // hour that is the shape of a machine that came back for ten seconds.
          const [t, v] = run[0]!;
          return `M ${x(t) - 0.08} ${y(v)} L ${x(t) + 0.08} ${y(v)}`;
        }
        return run.map(([t, v], i) => `${i === 0 ? "M" : "L"} ${x(t)} ${y(v)}`).join(" ");
      });
      if (paths.length === 0) continue;

      traces.push({
        key: channel.key,
        // The same claim the tiles make, from the same table: colour is only
        // ever a limit being passed. Fan has no default limit and never takes
        // any; a temperature past 70 does, whether or not it has a tile.
        level: levelFor(lastReal(series.values), defaultThresholds(channel.sensorType, channel.unit)),
        paths,
      });
    }

    // Quarter-hour boundaries inside the window, in time, so they scroll.
    const step = 900;
    const ticks: number[] = [];
    for (let t = Math.ceil(t0 / step) * step; t <= now; t += step) ticks.push(x(t));

    return { traces, ticks };
  }, [channels, get, now, revision]);

  const legend = useMemo(() => bandLegend(channels), [channels]);
  const drawn = chart.traces.length;

  return (
    <section
      className="strip"
      data-stale={stale || undefined}
      aria-label="60 minute trend, all thermal sensors"
    >
      <div className="strip-plot">
        <svg className="strip-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {chart.ticks.map((tick) => (
            <line
              key={tick}
              className="strip-tick"
              x1={tick}
              x2={tick}
              y1="0"
              y2="100"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {BAND_EDGES.map((edge) => (
            <line
              key={edge}
              className="strip-edge"
              x1="0"
              x2="100"
              y1={edge}
              y2={edge}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          <line
            className="strip-centre"
            x1="0"
            x2="100"
            y1="50"
            y2="50"
            vectorEffect="non-scaling-stroke"
          />
          {chart.traces.map((trace) =>
            trace.paths.map((d, i) => (
              <path
                key={`${trace.key}:${i}`}
                className="strip-trace"
                data-level={trace.level === "nominal" ? undefined : trace.level}
                d={d}
                vectorEffect="non-scaling-stroke"
              />
            )),
          )}
        </svg>
      </div>

      {/* A chart with no axis has to say what a height means somewhere, or it
          is decoration — and this palette does not spend anything on
          decoration. One line, at the weight of every other label here. */}
      <p className="label strip-legend">
        60 min · departure from median · {legend.join(" · ")}
      </p>

      <p className="label strip-count">
        {drawn > 0 && (
          <>
            <span className="num">{drawn}</span> thermal
          </>
        )}
        {/* Only failures get said out loud. There is no "history loaded". */}
        {error && <span className="strip-warn"> · past unavailable</span>}
      </p>

      {seeded && channels.length === 0 && (
        <span className="label strip-empty">no thermal sensors reported</span>
      )}
      {!seeded && <span className="label strip-empty">waiting for history</span>}
      {seeded && channels.length > 0 && drawn === 0 && (
        <span className="label strip-empty">no samples in the last hour</span>
      )}
    </section>
  );
}

function lastReal(values: (number | null)[]): number | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const value = values[i];
    if (value === null || value === undefined || !Number.isFinite(value)) continue;
    return value;
  }
  return null;
}
