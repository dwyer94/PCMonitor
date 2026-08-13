import type {
  HistoryCatalogRow,
  HistoryEvent,
  LayoutDoc,
  SensorMeta,
  Severity,
} from "../api/types";
import type { StackState } from "./stack";
// The extension is required, not optional: a *value* import between two files
// under `src` that a plain-Node test loads must be written `./stack.ts`, since
// Node performs no extension rewriting. Type-only imports are erased before
// Node sees them, which is why the line above does not need it.
import { stackFromDoc, stackToDoc } from "./stack.ts";

/** `/history`'s per-view constants and range arithmetic, over `stack.ts`.
 *
 * The view keeps an ordered list of channels and nothing geometric, so it
 * stores itself the way `/m` and `/mini` do — as a one-column layout document
 * named `history`, through the same `useLayoutDoc` rules. What it adds is a
 * **span**: `window_seconds` on the document is how much time the view shows.
 *
 * The span persists and the absolute range does not, deliberately. Reopening a
 * post-mortem view on last Tuesday would be a view that shows nothing about
 * now and gives no hint why; reopening it on "the last six hours, the way you
 * had it" is the setting worth keeping. Getting back to Tuesday is two clicks
 * through the event list, which is the path this view is built around anyway.
 */

export const VIEW = "history";

/** Channels a first run adopts. Fewer than the dashboard's: every lane here is
 *  a full-width chart, and a first-run screen of eight of them is a wall. */
export const STARTER_CHANNELS = 4;

export const DEFAULT_SPAN = 3600;
/** A minute is the finest range worth asking for at a 1 Hz poll: below it the
 *  chart is a handful of points and the axis labels collide. */
export const MIN_SPAN = 60;
/** 30 days, which is both the 1m tier's useful reach and the ceiling the
 *  layout API puts on `window_seconds`. Asking for more would 422 on save. */
export const MAX_SPAN = 30 * 86400;

export const SPAN_PRESETS: Array<{ label: string; seconds: number }> = [
  { label: "15m", seconds: 900 },
  { label: "1h", seconds: 3600 },
  { label: "6h", seconds: 6 * 3600 },
  { label: "24h", seconds: 86400 },
  { label: "7d", seconds: 7 * 86400 },
  { label: "30d", seconds: 30 * 86400 },
];

export interface Range {
  from: number;
  to: number;
}

export interface HistoryState extends StackState {
  /** Seconds of history on screen. Carried on the document as
   *  `window_seconds`, which is the field's original meaning. */
  span: number;
}

export function fromDoc(doc: LayoutDoc): HistoryState {
  const stack = stackFromDoc(doc, 1);
  return { ...stack, span: clampSpan(doc.window_seconds || DEFAULT_SPAN) };
}

export function toDoc(state: HistoryState) {
  return { ...stackToDoc(state), window_seconds: clampSpan(state.span) };
}

export function clampSpan(span: number): number {
  if (!Number.isFinite(span)) return DEFAULT_SPAN;
  return Math.min(MAX_SPAN, Math.max(MIN_SPAN, span));
}

/** A range ending now, of the given span. */
export function rangeEndingNow(span: number, now = Date.now() / 1000): Range {
  const to = now;
  return { from: to - clampSpan(span), to };
}

/** Slide the window without changing its width.
 *
 * Clamped so it can never run past `now`: there is no history in the future,
 * and a chart that scrolls into empty space looks exactly like a chart of a
 * machine that stopped recording. */
export function panRange(range: Range, fraction: number, now = Date.now() / 1000): Range {
  const span = range.to - range.from;
  const shift = span * fraction;
  const to = Math.min(now, range.to + shift);
  return { from: to - span, to };
}

/** Zoom about an anchor instant, the anchor holding its place on screen.
 *
 * `factor > 1` widens. The anchor is where the pointer was, so zooming out of a
 * spike keeps the spike under the cursor rather than sliding it off the edge. */
export function zoomRange(
  range: Range,
  factor: number,
  anchor?: number,
  now = Date.now() / 1000,
): Range {
  const span = range.to - range.from;
  const next = clampSpan(span * factor);
  const at = anchor ?? (range.from + range.to) / 2;
  const ratio = span > 0 ? (at - range.from) / span : 0.5;
  let from = at - next * ratio;
  let to = from + next;
  if (to > now) {
    to = now;
    from = to - next;
  }
  return { from, to };
}

/** Time under a pixel, for the crosshair and for drag-selection. */
export function timeAt(range: Range, x: number, width: number): number {
  if (width <= 0) return range.from;
  const ratio = Math.min(1, Math.max(0, x / width));
  return range.from + (range.to - range.from) * ratio;
}

/** A drag on the chart becomes a range, or nothing.
 *
 * A gesture narrower than `minPixels` is a click that wobbled, not a selection.
 * Returning null rather than a hairline range is what stops a mis-click zooming
 * to a two-second window the operator then has to find their way out of. */
export function rangeFromDrag(
  range: Range,
  x0: number,
  x1: number,
  width: number,
  minPixels = 6,
): Range | null {
  if (Math.abs(x1 - x0) < minPixels) return null;
  const a = timeAt(range, Math.min(x0, x1), width);
  const b = timeAt(range, Math.max(x0, x1), width);
  const span = clampSpan(b - a);
  const mid = (a + b) / 2;
  return { from: mid - span / 2, to: mid + span / 2 };
}

/** Centre the view on an event, showing enough either side to read it.
 *
 * An instant gets the current span; a span that already has width gets three
 * times its own, which is what makes a gap legible *as* a gap — the same window
 * with no margin is a chart that starts and ends in the hole. */
export function rangeAround(
  event: { ts: number; ts_end: number | null },
  span: number,
  now = Date.now() / 1000,
): Range {
  const end = event.ts_end ?? event.ts;
  const width = Math.max(end - event.ts, 0);
  const next = clampSpan(width > 0 ? width * 3 : span);
  const mid = (event.ts + end) / 2;
  let from = mid - next / 2;
  let to = mid + next / 2;
  if (to > now) {
    to = now;
    from = to - next;
  }
  return { from, to };
}

// --- export ----------------------------------------------------------------

/** The export URL for exactly what is on screen.
 *
 * Built from the same `range` object the chart is drawn from, and with no
 * `tier`, so the backend picks the same one it picked for the chart. An export
 * that quietly covered a different window than the picture it was taken from
 * would be worse than no export at all — and nothing on screen would show it.
 */
export function exportPath(keys: string[], range: Range): string {
  const query = new URLSearchParams({
    sensors: keys.join(","),
    from: String(range.from),
    to: String(range.to),
  });
  return `/api/export?${query}`;
}

export function eventsExportPath(range: Range): string {
  const query = new URLSearchParams({ from: String(range.from), to: String(range.to) });
  return `/api/export/events?${query}`;
}

// --- catalog ---------------------------------------------------------------

/** What this view offers to pick from: everything the database has ever held,
 *  plus anything live that has not reached `sensor_stats` yet.
 *
 * The live catalog alone would be wrong here in a way it is not on the other
 * three routes. A post-mortem is quite often *about* a sensor that has since
 * stopped reporting — a fan that was replaced, a drive that was pulled — and
 * those are exactly the rows `/api/sensors` no longer has. So history is the
 * base list and the live catalog is the enrichment: it supplies `hardware_type`
 * (which `sensor_stats` does not store) for grouping, and it contributes any
 * sensor so new that no stats row exists yet, which is the whole catalog on a
 * database minutes old.
 *
 * A sensor known only to history gets `hardware_type: "unknown"`, which sorts
 * it to the bottom of the picker. That is the honest place for it: it is not
 * part of this machine any more. */
export function mergeCatalog(
  live: SensorMeta[],
  recorded: HistoryCatalogRow[],
): SensorMeta[] {
  const liveByKey = new Map(live.map((s) => [s.key, s]));
  const out = recorded.map((row) => {
    const current = liveByKey.get(row.key);
    return {
      key: row.key,
      hardware: row.hardware,
      hardware_type: current?.hardware_type ?? "unknown",
      hardware_path: current?.hardware_path ?? "",
      sensor: row.sensor,
      sensor_type: row.sensor_type,
      unit: row.unit,
      // Never the live reading. This picker is choosing what to look at in the
      // past, and a column of current values on it would be the one number on
      // the page that is not about the range being shown.
      value: null,
      static: row.static,
    };
  });
  const recordedKeys = new Set(recorded.map((r) => r.key));
  for (const sensor of live) {
    if (recordedKeys.has(sensor.key)) continue;
    out.push({
      key: sensor.key,
      hardware: sensor.hardware,
      hardware_type: sensor.hardware_type,
      hardware_path: sensor.hardware_path ?? "",
      sensor: sensor.sensor,
      sensor_type: sensor.sensor_type,
      unit: sensor.unit,
      value: null,
      static: sensor.static,
    });
  }
  return out;
}

// --- axis ------------------------------------------------------------------

/** Tick steps in seconds, coarsest last. Every one of them is a duration a
 *  person actually thinks in; 2,500 seconds is not, however round it looks in
 *  base ten. */
const STEPS = [
  60, 300, 900, 1800, 3600, 2 * 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400,
  7 * 86400,
];

export interface Tick {
  t: number;
  label: string;
  /** Local midnight, which gets the date instead of a clock time. */
  day: boolean;
}

/** Seconds east of UTC at that instant — so ticks land on local hours and local
 *  midnights, and stay right across a DST change inside one range. */
function localOffset(t: number): number {
  return -new Date(t * 1000).getTimezoneOffset() * 60;
}

export function tickStep(span: number, target = 7): number {
  for (const step of STEPS) {
    if (span / step <= target) return step;
  }
  return STEPS[STEPS.length - 1]!;
}

export function axisTicks(range: Range, target = 7): Tick[] {
  const span = Math.max(1, range.to - range.from);
  const step = tickStep(span, target);
  const offset = localOffset(range.from);
  const first = Math.ceil((range.from + offset) / step) * step - offset;
  const ticks: Tick[] = [];
  for (let t = first; t <= range.to; t += step) {
    const date = new Date(t * 1000);
    const day = date.getHours() === 0 && date.getMinutes() === 0;
    ticks.push({
      t,
      day,
      label: day || step >= 86400 ? formatDay(t) : formatClockShort(t),
    });
    if (ticks.length > 64) break; // a DST hour cannot make this loop forever
  }
  return ticks;
}

export function formatClockShort(t: number): string {
  return new Date(t * 1000).toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatDay(t: number): string {
  return new Date(t * 1000).toLocaleDateString(undefined, { day: "2-digit", month: "short" });
}

/** Full stamp for the crosshair and the event list: local, to the second. */
export function formatStamp(t: number): string {
  const date = new Date(t * 1000);
  return `${formatDay(t)} ${date.toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })}`;
}

export function formatSpan(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  if (seconds < 172800) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}

// --- markers ---------------------------------------------------------------

/** How a marker is drawn. `tone` is the palette — and there are only three,
 *  because there is no green and nominal gets no accent — while `pattern` is
 *  what tells two markers of the same tone apart. A clean reboot and a backend
 *  restart are both unremarkable and both dim; they still must not look alike,
 *  and colour cannot do that work here. */
export interface MarkerStyle {
  tone: "critical" | "warm" | "dim";
  pattern: string;
  label: string;
  /** One line, for the legend and the marker's title attribute. */
  meaning: string;
}

const GAP_STYLES: Record<string, MarkerStyle> = {
  dirty: {
    tone: "critical",
    pattern: "dirty",
    label: "unclean shutdown",
    meaning: "the machine went down without shutting down — a crash, a hang or power loss",
  },
  unknown: {
    tone: "warm",
    pattern: "unknown",
    label: "unexplained gap",
    meaning: "history stops and starts again, and the event log could not say why",
  },
  stall: {
    tone: "warm",
    pattern: "stall",
    label: "stall",
    meaning: "a hole while the backend was running — system sleep, or sampling stalled",
  },
  clean: {
    tone: "dim",
    pattern: "clean",
    label: "clean restart",
    meaning: "a shutdown was asked for and taken; the machine rebooted normally",
  },
  process: {
    tone: "dim",
    pattern: "process",
    label: "not recording",
    meaning: "the machine stayed up; this backend was not running",
  },
};

const UNCLASSIFIED: MarkerStyle = {
  tone: "warm",
  pattern: "unknown",
  label: "gap",
  meaning: "a hole in the record that carries no classification",
};

/** Alerts share a pattern and differ by tone, which is the opposite of the way
 *  gaps work — and correct, because severity *is* the distinction between them
 *  and this palette has a colour for exactly that. The labels differ too, or a
 *  legend showing both would list "alert" twice with two swatches and no words
 *  to say which is which. */
const ALERT_STYLES: Record<Severity, MarkerStyle> = {
  critical: {
    tone: "critical",
    pattern: "alert",
    label: "critical alert",
    meaning: "a critical rule the operator set was in breach",
  },
  warning: {
    tone: "warm",
    pattern: "alert",
    label: "alert",
    meaning: "a warning rule the operator set was in breach",
  },
  info: {
    tone: "dim",
    pattern: "alert",
    label: "notice",
    meaning: "an informational rule the operator set was in breach",
  },
};

export function markerStyle(event: HistoryEvent): MarkerStyle {
  if (event.kind === "gap") return GAP_STYLES[event.subtype ?? ""] ?? UNCLASSIFIED;
  return ALERT_STYLES[event.severity] ?? ALERT_STYLES.warning;
}

/** Only the classes actually present, in severity order. A legend listing five
 *  gap kinds on a range that contains none is decoration, and this palette does
 *  not spend anything on decoration. */
export function legendFor(events: HistoryEvent[]): MarkerStyle[] {
  const seen = new Map<string, MarkerStyle>();
  for (const event of events) {
    const style = markerStyle(event);
    const key = `${style.pattern}:${style.tone}`;
    if (!seen.has(key)) seen.set(key, style);
  }
  const rank = { critical: 0, warm: 1, dim: 2 } as const;
  return [...seen.values()].sort((a, b) => rank[a.tone] - rank[b.tone]);
}

/** Where a marker sits on a 0–100 axis, and whether it is a span at all.
 *
 * An open span (`ts_end: null`) runs to the right edge, because an alert that
 * never resolved was still in force when the record ends — drawing it as an
 * instant would say it recovered, which is precisely the claim nothing here is
 * allowed to make without evidence. */
export function markerExtent(
  event: HistoryEvent,
  range: Range,
): { x0: number; x1: number } | null {
  const span = range.to - range.from;
  if (span <= 0) return null;
  const end = event.ts_end ?? range.to;
  if (end < range.from || event.ts > range.to) return null;
  const x0 = ((Math.max(event.ts, range.from) - range.from) / span) * 100;
  const x1 = ((Math.min(end, range.to) - range.from) / span) * 100;
  return { x0, x1 };
}
