import { useMemo } from "react";
import { formatAxis } from "../lib/format";
import { scaleFor, segments } from "../lib/series";
import type { Level, Thresholds } from "../lib/thresholds";

interface Props {
  ts: number[];
  values: (number | null)[];
  /** Right edge of the axis. Passing "now" rather than the newest sample is
   *  what makes a partially filled buffer draw from the right and grow
   *  leftwards, the way a chart recorder lays down paper. */
  now: number;
  windowSeconds: number;
  thresholds: Thresholds;
  level: Level;
  stale: boolean;
  /** Decimal places for the axis ends, resolved from the unit by the caller so
   *  the chart labels obey the same rule as the readout above them. */
  places: number;
}

export function Sparkline({
  ts,
  values,
  now,
  windowSeconds,
  thresholds,
  level,
  stale,
  places,
}: Props) {
  const chart = useMemo(() => {
    const scale = scaleFor(values, thresholds);
    const t0 = now - windowSeconds;
    const span = windowSeconds || 1;
    const height = scale.max - scale.min || 1;

    const x = (t: number) => ((t - t0) / span) * 100;
    const y = (v: number) => 100 - ((v - scale.min) / height) * 100;

    const paths = segments(ts, values).map((run) => {
      if (run.length === 1) {
        // A lone sample between two gaps is still a fact. Drawn as a hairline
        // tick so it is visible; a one-point path renders as nothing.
        const [t, v] = run[0]!;
        return `M ${x(t) - 0.35} ${y(v)} L ${x(t) + 0.35} ${y(v)}`;
      }
      return run.map(([t, v], i) => `${i === 0 ? "M" : "L"} ${x(t)} ${y(v)}`).join(" ");
    });

    const limits: Array<{ y: number; kind: "warm" | "critical" }> = [];
    for (const [limit, kind] of [
      [thresholds.warm, "warm"] as const,
      [thresholds.critical, "critical"] as const,
    ]) {
      if (limit === null) continue;
      const py = y(limit);
      if (py >= -1 && py <= 101) limits.push({ y: py, kind });
    }

    // The newest real reading, marked so the current value is locatable on the
    // trace without hunting for the end of the line.
    let head: { x: number; y: number } | null = null;
    for (let i = values.length - 1; i >= 0; i--) {
      const value = values[i];
      if (value === null || value === undefined || !Number.isFinite(value)) continue;
      head = { x: x(ts[i]!), y: y(value) };
      break;
    }

    return { paths, limits, head, scale };
  }, [ts, values, now, windowSeconds, thresholds]);

  const hasData = chart.paths.length > 0;

  return (
    <div className="spark" data-level={level} data-stale={stale || undefined}>
      <svg
        className="spark-svg"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {/* Graticule. Three hairlines, no labels — this is an ambient trend,
            and the numbers live in the readout above it. */}
        {[25, 50, 75].map((line) => (
          <line
            key={line}
            className="spark-grid"
            x1="0"
            x2="100"
            y1={line}
            y2={line}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {chart.limits.map((limit) => (
          <line
            key={limit.kind}
            className={`spark-limit spark-limit-${limit.kind}`}
            x1="0"
            x2="100"
            y1={limit.y}
            y2={limit.y}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {chart.paths.map((d, i) => (
          <path key={i} className="spark-trace" d={d} vectorEffect="non-scaling-stroke" />
        ))}
        {chart.head && (
          <circle className="spark-head" cx={chart.head.x} cy={chart.head.y} r="1.6" />
        )}
      </svg>
      {!hasData && <span className="spark-empty label">no samples in window</span>}
      <div className="spark-scale">
        <span className="num">{formatAxis(chart.scale.max, places)}</span>
        <span className="num">{formatAxis(chart.scale.min, places)}</span>
      </div>
    </div>
  );
}
