import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HistoryEvent, HistoryResponse, SensorMeta } from "../api/types";
import { ABSENT, decimalsFor, formatValue } from "../lib/format";
import type { Range } from "../lib/history";
import {
  axisTicks,
  formatSpan,
  formatStamp,
  markerExtent,
  markerStyle,
  rangeFromDrag,
  timeAt,
} from "../lib/history";
import type { Channel } from "../lib/stack";
import { displayHardware, splitKey } from "../lib/sensors";
import { indexAt, maxStepFor, scaleFor, segments, summarise } from "../lib/series";
import { defaultThresholds, levelFor } from "../lib/thresholds";

interface Props {
  channels: Channel[];
  range: Range;
  data: HistoryResponse | null;
  events: HistoryEvent[];
  metaByKey: Map<string, SensorMeta>;
  onRange: (range: Range) => void;
  onMove: (key: string, delta: number) => void;
  onRemove: (key: string) => void;
}

/** The post-mortem chart: one shared time axis, one lane per channel.
 *
 * **Lanes rather than superimposed traces**, and the reason is this palette.
 * "Overlay any sensors over any range" is asking for one comparison — did the
 * fan drop *before* the temperature rose — and that comparison needs a common
 * time axis, which is what this has. What it does not need is several traces
 * sharing one set of y-axis gridlines, and here they could not have it: a
 * °C series and an RPM series on one scale is a picture of the larger number,
 * and telling superimposed traces apart needs either colour, which in this UI
 * means a fault, or a legend the eye has to walk back to on every glance.
 * Stacked lanes give each series its own scale, keep the instant comparable
 * across all of them, and leave colour meaning what it means everywhere else.
 *
 * Markers span every lane for the same reason: a gap or an alert is a fact
 * about the machine at an instant, so it belongs to the axis, not to a series.
 */
export function HistoryChart({
  channels,
  range,
  data,
  events,
  metaByKey,
  onRange,
  onMove,
  onRemove,
}: Props) {
  const plotRef = useRef<HTMLDivElement>(null);

  /** The gesture lives in refs, written synchronously.
   *
   * `pointermove` is a continuous event, so React need not have re-rendered
   * before the `pointerup` that follows it — a draft held only in state reads
   * back `null` for any quick flick whose last moves batched with its release,
   * and the whole gesture is silently discarded. The grid learned this in step
   * 5 and the lesson is not view-specific. The state below exists only to make
   * the selection visible while it is being made. */
  const dragRef = useRef<{ x0: number; x1: number } | null>(null);
  const [drag, setDrag] = useState<{ x0: number; x1: number } | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);

  const width = () => plotRef.current?.getBoundingClientRect().width ?? 0;
  const offsetX = (event: { clientX: number }) => {
    const rect = plotRef.current?.getBoundingClientRect();
    return rect ? event.clientX - rect.left : 0;
  };

  const endDrag = useCallback(() => {
    dragRef.current = null;
    setDrag(null);
  }, []);

  useEffect(() => {
    if (drag === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") endDrag();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drag, endDrag]);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const x = offsetX(event);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { x0: x, x1: x };
    setDrag({ x0: x, x1: x });
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const x = offsetX(event);
    setCursor(timeAt(range, x, width()));
    if (dragRef.current) {
      dragRef.current = { ...dragRef.current, x1: x };
      setDrag(dragRef.current);
    }
  };

  const onPointerUp = () => {
    const gesture = dragRef.current;
    endDrag();
    if (!gesture) return;
    const next = rangeFromDrag(range, gesture.x0, gesture.x1, width());
    if (next) onRange(next);
  };

  const markers = useMemo(
    () =>
      events
        .map((event) => ({ event, style: markerStyle(event), extent: markerExtent(event, range) }))
        .filter((marker) => marker.extent !== null)
        // Widest first so a long gap cannot cover a short alert inside it.
        .sort((a, b) => b.extent!.x1 - b.extent!.x0 - (a.extent!.x1 - a.extent!.x0)),
    [events, range],
  );

  const ticks = useMemo(() => axisTicks(range), [range]);
  const span = range.to - range.from;
  const at = (t: number) => ((t - range.from) / (span || 1)) * 100;

  /** Index of the sample the crosshair is over, resolved once for every lane:
   *  they share one time axis, which is the entire point of the arrangement. */
  const cursorIndex = useMemo(
    () => (cursor === null || !data ? -1 : indexAt(data.ts, cursor)),
    [cursor, data],
  );

  /** Resolved once from the shared axis and handed to every lane: the sampling
   *  interval is a property of the response, not of a series. */
  const maxStep = useMemo(
    () => (data ? maxStepFor(data.ts, data.bucket_seconds) : Infinity),
    [data],
  );

  const selection =
    drag && Math.abs(drag.x1 - drag.x0) >= 6
      ? { left: Math.min(drag.x0, drag.x1), width: Math.abs(drag.x1 - drag.x0) }
      : null;

  return (
    <div className="hchart">
      <div
        className="hchart-plot"
        ref={plotRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          endDrag();
          setCursor(null);
        }}
        onPointerLeave={() => {
          endDrag();
          setCursor(null);
        }}
      >
        {/* Marker labels ride above the lanes so a band can be identified
            without a legend lookup when there is room to write it. */}
        <div className="hchart-strip">
          {markers.map(({ event, style, extent }) => (
            <span
              key={event.id}
              className="hmark-tag"
              data-tone={style.tone}
              style={{ left: `${extent!.x0}%` }}
              title={`${formatStamp(event.ts)} · ${event.message}`}
            >
              {style.label}
            </span>
          ))}
        </div>

        <div className="hchart-lanes">
          {channels.map((channel, index) => (
            <Lane
              key={channel.key}
              index={index}
              channel={channel}
              meta={metaByKey.get(channel.key)}
              data={data}
              cursorIndex={cursorIndex}
              maxStep={maxStep}
              first={index === 0}
              last={index === channels.length - 1}
              onMove={onMove}
              onRemove={onRemove}
            />
          ))}

          {/* One overlay for every lane. Absolute, and never a pointer target:
              the gesture belongs to the plot beneath it. */}
          <div className="hchart-overlay">
            {markers.map(({ event, style, extent }) => (
              <div
                key={event.id}
                className="hmark"
                data-tone={style.tone}
                data-pattern={style.pattern}
                data-instant={extent!.x1 - extent!.x0 < 0.15 || undefined}
                style={{ left: `${extent!.x0}%`, width: `${extent!.x1 - extent!.x0}%` }}
              />
            ))}
            {cursor !== null && !selection && (
              <div className="hcursor" style={{ left: `${at(cursor)}%` }} />
            )}
            {selection && (
              <div
                className="hselect"
                style={{ left: `${selection.left}px`, width: `${selection.width}px` }}
              />
            )}
          </div>
        </div>

        <div className="hchart-axis">
          {ticks.map((tick) => (
            <span
              key={tick.t}
              className="label hchart-tick"
              data-day={tick.day || undefined}
              style={{ left: `${at(tick.t)}%` }}
            >
              {tick.label}
            </span>
          ))}
          {cursor !== null && (
            <span className="hchart-cursor-label num" style={{ left: `${at(cursor)}%` }}>
              {formatStamp(cursor)}
            </span>
          )}
        </div>
      </div>

      <p className="label hchart-hint">
        drag to zoom to a window
        {selection && (
          <>
            {" · "}
            <span className="num">
              {formatSpan(
                (Math.abs(drag!.x1 - drag!.x0) / (width() || 1)) * span,
              )}
            </span>{" "}
            selected
          </>
        )}
      </p>
    </div>
  );
}

function Lane({
  index,
  channel,
  meta,
  data,
  cursorIndex,
  maxStep,
  first,
  last,
  onMove,
  onRemove,
}: {
  index: number;
  channel: Channel;
  meta: SensorMeta | undefined;
  data: HistoryResponse | null;
  cursorIndex: number;
  /** Beyond this many seconds between samples, the record has a hole in it and
   *  the trace must break rather than span it. */
  maxStep: number;
  first: boolean;
  last: boolean;
  onMove: (key: string, delta: number) => void;
  onRemove: (key: string) => void;
}) {
  const parts = splitKey(channel.key);
  const recorded = data?.sensors.find((s) => s.key === channel.key);
  const values = data?.series[channel.key] ?? [];
  const ts = data?.ts ?? [];

  const sensorName = meta?.sensor ?? recorded?.sensor ?? parts.sensor;
  const hardware = displayHardware(meta?.hardware ?? recorded?.hardware ?? parts.hardware);
  const sensorType = meta?.sensor_type ?? recorded?.sensor_type ?? parts.type;
  const unit = meta?.unit ?? recorded?.unit ?? "";
  const places = decimalsFor(unit, sensorType);
  const limits = channel.thresholds ?? defaultThresholds(sensorType, unit);

  const stats = useMemo(() => summarise(values), [values]);
  const chart = useMemo(() => {
    const scale = scaleFor(values, limits);
    const height = scale.max - scale.min || 1;
    const y = (v: number) => 100 - ((v - scale.min) / height) * 100;
    const x = (t: number) =>
      data ? ((t - data.from) / (data.to - data.from || 1)) * 100 : 0;

    const paths = segments(ts, values, maxStep).map((run) => {
      if (run.length === 1) {
        // A lone sample between two holes is still a fact, and in a post-mortem
        // it may be the only one. A one-point path renders as nothing, so it is
        // drawn as a hairline tick.
        const [t, v] = run[0]!;
        return `M ${x(t) - 0.12} ${y(v)} L ${x(t) + 0.12} ${y(v)}`;
      }
      return run.map(([t, v], i) => `${i === 0 ? "M" : "L"} ${x(t)} ${y(v)}`).join(" ");
    });

    const rules: Array<{ y: number; kind: "warm" | "critical" }> = [];
    for (const [limit, kind] of [
      [limits.warm, "warm"] as const,
      [limits.critical, "critical"] as const,
    ]) {
      if (limit === null) continue;
      const py = y(limit);
      if (py >= -1 && py <= 101) rules.push({ y: py, kind });
    }
    return { paths, rules, scale, x };
  }, [ts, values, limits, data, maxStep]);

  const cursorValue =
    cursorIndex >= 0 && cursorIndex < values.length ? values[cursorIndex] ?? null : null;
  const reading = cursorIndex >= 0 ? cursorValue : stats.last;
  // Colour is only ever a limit the operator set — and here it is applied to a
  // value that is definitionally not current, which is fine: it is a claim
  // about the reading, not about now.
  const level = levelFor(reading, limits);

  return (
    <section className="hlane" data-level={level}>
      <header className="hlane-head">
        <span className="label hlane-ch">CH {String(index + 1).padStart(2, "0")}</span>
        <span className="hlane-name" title={channel.key}>
          {sensorName}
        </span>
        {/* The sensor *type*, and not decoration: a GPU reports both a
            temperature and a load called `GPU Core`, and the starter set picks
            both. Two lanes labelled identically is the one thing a post-mortem
            cannot afford. */}
        <span className="label hlane-type">{sensorType}</span>
        <span className="label hlane-hw">{hardware}</span>

        {recorded?.known === false && <span className="label hlane-flag">not in history</span>}
        {recorded?.static && <span className="label hlane-flag">constant</span>}
        {recorded?.known !== false && stats.samples === 0 && (
          <span className="label hlane-flag hlane-flag-warm">no samples in range</span>
        )}

        <span className="hlane-span label">
          {stats.samples > 0 && (
            <>
              min <span className="num">{formatValue(stats.min, unit, sensorType)}</span> · max{" "}
              <span className="num">{formatValue(stats.max, unit, sensorType)}</span>
            </>
          )}
        </span>

        <span className="hlane-read">
          <span className="num hlane-value" data-absent={reading === null || undefined}>
            {formatValue(reading, unit, sensorType)}
          </span>
          {unit && <span className="label hlane-unit">{unit}</span>}
        </span>

        <span className="hlane-tools">
          <button
            className="chip chip-x"
            aria-label={`move ${sensorName} up`}
            disabled={first}
            onClick={() => onMove(channel.key, -1)}
          >
            ↑
          </button>
          <button
            className="chip chip-x"
            aria-label={`move ${sensorName} down`}
            disabled={last}
            onClick={() => onMove(channel.key, 1)}
          >
            ↓
          </button>
          <button
            className="chip chip-x"
            aria-label={`remove ${sensorName}`}
            onClick={() => onRemove(channel.key)}
          >
            ×
          </button>
        </span>
      </header>

      <div className="hlane-plot">
        <svg className="hlane-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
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
          {chart.rules.map((rule) => (
            <line
              key={rule.kind}
              className={`spark-limit spark-limit-${rule.kind}`}
              x1="0"
              x2="100"
              y1={rule.y}
              y2={rule.y}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {chart.paths.map((d, i) => (
            <path key={i} className="spark-trace" d={d} vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        <div className="hlane-scale">
          <span className="num">{chart.scale.max.toFixed(places)}</span>
          <span className="num">{chart.scale.min.toFixed(places)}</span>
        </div>
        {stats.samples === 0 && (
          <span className="label hlane-empty">
            {recorded?.known === false ? "this sensor is not in the history" : ABSENT}
          </span>
        )}
      </div>
    </section>
  );
}
