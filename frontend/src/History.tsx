import { useCallback, useEffect, useMemo, useState } from "react";
import { downloadExport } from "./api/rest";
import type { HistoryEvent, SensorMeta } from "./api/types";
import { HistoryChart } from "./components/HistoryChart";
import { SensorPicker } from "./components/SensorPicker";
import { ABSENT, formatValue } from "./lib/format";
import {
  SPAN_PRESETS,
  eventsExportPath,
  exportPath,
  formatSpan,
  formatStamp,
  legendFor,
  markerStyle,
  panRange,
  rangeAround,
  rangeEndingNow,
  zoomRange,
} from "./lib/history";
import { displayHardware, splitKey } from "./lib/sensors";
import { useHistory } from "./state/useHistory";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/history.css";

/** `/history` — the post-mortem view.
 *
 * This is the route job 3 of the brief exists for: "an unexpected shutdown
 * leaves a log of what the sensors were doing beforehand". Until it existed
 * that log was reachable only by curl, which is not a log anybody reads at 2am
 * after a machine has gone down.
 *
 * It holds no WebSocket and shows no live value anywhere. Everything on screen
 * is about the range in the header, which is the one property that makes it a
 * post-mortem rather than a second dashboard.
 */
export default function History() {
  const history = useHistory();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const metaByKey = useMemo(() => {
    const map = new Map<string, SensorMeta>();
    for (const sensor of history.catalog) map.set(sensor.key, sensor);
    return map;
  }, [history.catalog]);

  const legend = useMemo(() => legendFor(history.events), [history.events]);
  const { range, applyRange, keys } = history;

  // The export note names a file and a row count, both of which are claims
  // about the window that was on screen when it was taken. Moving the window
  // makes them claims about something else, so they go.
  useEffect(() => {
    setExported(null);
    setExportError(null);
  }, [range.from, range.to]);

  const download = useCallback(
    async (path: string, fallback: string) => {
      setExportError(null);
      try {
        const result = await downloadExport(path, fallback);
        const rows = result.rows ?? null;
        setExported(
          `${result.filename} · ${rows ?? "?"} ${rows === 1 ? "row" : "rows"}` +
            (result.stride > 1 ? ` · 1 in ${result.stride} (strided)` : ""),
        );
      } catch (error) {
        setExported(null);
        setExportError(error instanceof Error ? error.message : String(error));
      }
    },
    [],
  );

  const data = history.data;
  const empty = history.fetchStatus === "ready" && data !== null && data.count === 0;

  return (
    <div className="app hist">
      <header className="bar">
        <div className="bar-brand">
          <span className="bar-mark">PCMONITOR</span>
          <span className="label">history</span>
        </div>

        <div className="seg">
          <span className="label seg-label">range</span>
          {SPAN_PRESETS.map((preset) => (
            <button
              key={preset.label}
              className="chip"
              data-on={Math.abs(history.span - preset.seconds) < 1 || undefined}
              onClick={() => history.setSpan(preset.seconds)}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="seg">
          <button className="chip" title="back one window" onClick={() => applyRange(panRange(range, -0.5))}>
            ‹
          </button>
          <button className="chip" title="zoom out" onClick={() => applyRange(zoomRange(range, 2))}>
            −
          </button>
          <button className="chip" title="zoom in" onClick={() => applyRange(zoomRange(range, 0.5))}>
            +
          </button>
          <button className="chip" title="forward one window" onClick={() => applyRange(panRange(range, 0.5))}>
            ›
          </button>
          <button className="chip" onClick={() => applyRange(rangeEndingNow(history.span))}>
            now
          </button>
        </div>

        <dl className="bar-stats">
          <div className="bar-stat">
            <dt className="label">window</dt>
            <dd className="bar-stat-v num">
              {formatStamp(range.from)} → {formatStamp(range.to)}
            </dd>
          </div>
          <div className="bar-stat">
            <dt className="label">tier</dt>
            <dd className="bar-stat-v">
              <span className="num">{data?.tier ?? "—"}</span>
              <span className="label bar-stat-u">
                {data ? `${data.count} pts` : ""}
              </span>
            </dd>
          </div>
        </dl>

        <div className="bar-controls">
          {history.fetchStatus === "loading" && <span className="label bar-saving">loading</span>}
          {history.saveStatus === "saving" && <span className="label bar-saving">saving</span>}
          <button
            className="chip"
            disabled={keys.length === 0}
            onClick={() => download(exportPath(keys, range), "pcmonitor.csv")}
          >
            export csv
          </button>
          <button
            className="chip"
            onClick={() => download(eventsExportPath(range), "pcmonitor-events.csv")}
          >
            events csv
          </button>
          <button className="chip" onClick={() => setPickerOpen(true)}>
            channels
          </button>
          <a className="chip" href="/">
            dashboard
          </a>
        </div>
      </header>

      <div className="banners">
        {history.status === "unavailable" && (
          <div className="banner" data-tone="warm">
            <span className="banner-hatch" aria-hidden="true" />
            <span className="label banner-head">channel list not loaded</span>
            <span className="banner-detail">
              {history.saveError ?? "the saved selection could not be read"}
            </span>
          </div>
        )}
        {history.saveStatus === "failed" && (
          <div className="banner" data-tone="warm">
            <span className="banner-hatch" aria-hidden="true" />
            <span className="label banner-head">channel list not saved</span>
            <span className="banner-detail">{history.saveError}</span>
          </div>
        )}
        {history.fetchStatus === "failed" && (
          <div className="banner" data-tone="critical">
            <span className="banner-hatch" aria-hidden="true" />
            <span className="label banner-head">history unavailable</span>
            <span className="banner-detail">{history.error}</span>
            <button className="chip" onClick={history.reload}>
              retry
            </button>
          </div>
        )}
        {/* Striding is not an error and gets no colour — but it is a fact about
            what is on screen, and a chart that silently kept one sample in four
            would be claiming detail it does not have. */}
        {data?.truncated && (
          <div className="banner" data-tone="warm">
            <span className="banner-hatch" aria-hidden="true" />
            <span className="label banner-head">strided</span>
            <span className="banner-detail">
              this range holds more points than the chart can draw; one sample in{" "}
              <span className="num">{data.stride}</span> is shown. the CSV export carries far
              more.
            </span>
          </div>
        )}
        {exportError && (
          <div className="banner" data-tone="warm">
            <span className="banner-hatch" aria-hidden="true" />
            <span className="label banner-head">export failed</span>
            <span className="banner-detail">{exportError}</span>
          </div>
        )}
      </div>

      <main className="hist-main">
        {history.status === "loading" ? (
          <p className="label hist-empty">loading channels</p>
        ) : history.status === "unavailable" ? (
          <p className="label hist-empty">channel list unavailable</p>
        ) : history.channels.length === 0 ? (
          <div className="hist-empty">
            <p className="label">no channels selected</p>
            <button className="chip chip-wide" onClick={() => setPickerOpen(true)}>
              choose sensors
            </button>
          </div>
        ) : (
          <div className="hist-body" data-loading={history.fetchStatus === "loading" || undefined}>
            {empty && (
              <p className="label hist-note">
                no frames recorded in this range
                {history.earliest !== null && (
                  <>
                    {" · history starts "}
                    <span className="num">{formatStamp(history.earliest)}</span>
                  </>
                )}
              </p>
            )}

            <HistoryChart
              channels={history.channels}
              range={range}
              data={data}
              events={history.events}
              metaByKey={metaByKey}
              onRange={applyRange}
              onMove={history.move}
              onRemove={history.remove}
            />

            {legend.length > 0 && (
              <ul className="hlegend">
                {legend.map((style) => (
                  <li key={`${style.pattern}:${style.tone}`} className="hlegend-item">
                    <span
                      className="hlegend-swatch"
                      data-tone={style.tone}
                      data-pattern={style.pattern}
                      aria-hidden="true"
                    />
                    <span className="label hlegend-label">{style.label}</span>
                    <span className="hlegend-meaning">{style.meaning}</span>
                  </li>
                ))}
              </ul>
            )}

            <EventList
              events={history.events}
              expanded={expanded}
              onExpand={(id) => setExpanded((prev) => (prev === id ? null : id))}
              onGoTo={(event) => applyRange(rangeAround(event, history.span))}
            />

            {exported && (
              <p className="label hist-note">
                exported <span className="num">{exported}</span>
              </p>
            )}
          </div>
        )}
      </main>

      {pickerOpen && (
        <SensorPicker
          catalog={history.catalog}
          values={{}}
          selected={history.selected}
          onToggle={history.toggle}
          onClear={history.clear}
          onClose={() => setPickerOpen(false)}
          // Coverage, not the current reading: the question being answered here
          // is "is there anything recorded to look at", and a sensor that has
          // been reporting for a week and one plugged in this morning look
          // identical by their present value.
          describe={(sensor) => {
            const row = history.recordedByKey.get(sensor.key);
            if (!row || !row.samples) return { value: "—", unit: "no history" };
            return { value: formatCount(row.samples), unit: "frames" };
          }}
        />
      )}
    </div>
  );
}

/** Sample counts run to six figures; the picker column is 68px wide. */
function formatCount(samples: number): string {
  if (samples < 1000) return String(samples);
  if (samples < 1_000_000) return `${(samples / 1000).toFixed(samples < 10_000 ? 1 : 0)}k`;
  return `${(samples / 1_000_000).toFixed(1)}M`;
}

/** The markers, in words.
 *
 * The chart says *when*; this says what and, for an alert, what was running —
 * which is the thing the brief asks a post-mortem for and the reason the alert
 * engine takes a process snapshot at all. Clicking a row moves the range to it,
 * which is how an operator gets from "there was a crash last Tuesday" to the
 * minute before it without typing a timestamp.
 */
function EventList({
  events,
  expanded,
  onExpand,
  onGoTo,
}: {
  events: HistoryEvent[];
  expanded: number | null;
  onExpand: (id: number) => void;
  onGoTo: (event: HistoryEvent) => void;
}) {
  if (events.length === 0) {
    return <p className="label hist-note">no events in this range</p>;
  }
  return (
    <ul className="hevents">
      {events.map((event) => {
        const style = markerStyle(event);
        const open = expanded === event.id;
        const duration =
          event.ts_end !== null && event.ts_end > event.ts ? event.ts_end - event.ts : null;
        return (
          <li key={event.id} className="hevent" data-tone={style.tone}>
            <div className="hevent-row">
              <span className="hevent-mark" data-tone={style.tone} data-pattern={style.pattern} />
              <span className="label hevent-kind">{style.label}</span>
              <button className="hevent-time num" onClick={() => onGoTo(event)} title="show this">
                {formatStamp(event.ts)}
              </button>
              <span className="label hevent-dur">
                {duration === null ? (
                  event.kind === "alert" ? (
                    "still open"
                  ) : (
                    ""
                  )
                ) : (
                  <span className="num">{formatSpan(duration)}</span>
                )}
              </span>
              <span className="hevent-msg">{event.message}</span>
              {event.detail && (
                <button className="chip chip-x" onClick={() => onExpand(event.id)}>
                  {open ? "−" : "+"}
                </button>
              )}
            </div>
            {open && event.detail && <EventDetail event={event} />}
          </li>
        );
      })}
    </ul>
  );
}

interface ProcessRow {
  pid: number;
  name: string;
  cpu_percent?: number;
  cpu_percent_normalised?: number;
  rss_mb?: number;
  gpu_percent?: number;
  vram_mb?: number | null;
}

function EventDetail({ event }: { event: HistoryEvent }) {
  const detail = event.detail ?? {};
  const processes = detail.processes as
    | { ts?: number; cpu?: ProcessRow[]; gpu?: ProcessRow[] }
    | undefined;
  const sensor = event.sensor_key ? splitKey(event.sensor_key) : null;

  return (
    <div className="hevent-detail">
      {sensor && (
        <p className="label hevent-sensor">
          {displayHardware(sensor.hardware)} · {sensor.sensor}
        </p>
      )}

      {processes?.cpu && processes.cpu.length > 0 && (
        <div className="hevent-procs">
          <p className="label">top cpu at the time</p>
          <ul>
            {processes.cpu.slice(0, 5).map((row) => (
              <li key={`cpu-${row.pid}`}>
                <span className="hevent-proc-name">{row.name}</span>
                <span className="num hevent-proc-v">
                  {formatValue(row.cpu_percent_normalised ?? null, "%")}
                </span>
                <span className="label">% of all cores</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {processes?.gpu && processes.gpu.length > 0 && (
        <div className="hevent-procs">
          <p className="label">top gpu at the time</p>
          <ul>
            {processes.gpu.slice(0, 5).map((row) => (
              <li key={`gpu-${row.pid}`}>
                <span className="hevent-proc-name">{row.name}</span>
                {/* A process can hold a graphics context and report no
                    utilisation — `usedGpuMemory` is None for every context on
                    this driver, so the ranking rests on
                    `nvmlDeviceGetProcessUtilization` and that can come back
                    empty. Saying so is honest; `—% sm` was honest *and*
                    unreadable, because it looks like a number with a unit. */}
                {row.gpu_percent === null || row.gpu_percent === undefined ? (
                  <span className="label hevent-proc-absent">held a context, no sm reading</span>
                ) : (
                  <>
                    <span className="num hevent-proc-v">{formatValue(row.gpu_percent, "%")}</span>
                    <span className="label">% sm</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <EventFields detail={detail} />
    </div>
  );
}

/** Everything in `detail` that is not the process snapshot.
 *
 * Still lossless — a post-mortem is read by one person who knows this machine,
 * and a selection made by this component is exactly what they must not be given
 * at 2am. What changed in step 9 is only the presentation: this used to be one
 * `JSON.stringify(…, 1)` block, which meant `boot_ts` read as `1786657674.5`
 * and `gap_seconds` as `71078.707` — two numbers nobody can convert in their
 * head, in the one place where "when" and "how long" are the entire question.
 *
 * So scalars are laid out as fields and the three suffixes the backend actually
 * uses are formatted: `_ts` as a timestamp, `_seconds` as a duration, booleans
 * as words. Anything with structure in it — the `events` array behind a gap's
 * verdict, most of all — is still printed verbatim, because that is where the
 * Kernel-Power record lives and it is worth reading in full.
 */
function EventFields({ detail }: { detail: Record<string, unknown> }) {
  const fields = Object.entries(detail).filter(([key]) => key !== "processes");
  if (fields.length === 0) return null;

  const scalars = fields.filter(([, value]) => value === null || typeof value !== "object");
  const structured = fields.filter(([, value]) => value !== null && typeof value === "object");

  return (
    <div className="hevent-fields">
      {scalars.length > 0 && (
        <dl className="hevent-dl">
          {scalars.map(([key, value]) => (
            <div key={key} className="hevent-field">
              <dt className="label">{key.replace(/_/g, " ")}</dt>
              <dd className={fieldClass(key, value)}>{formatField(key, value)}</dd>
            </div>
          ))}
        </dl>
      )}
      {structured.map(([key, value]) => (
        <div key={key} className="hevent-raw">
          <p className="label">{key.replace(/_/g, " ")}</p>
          <pre className="hevent-json">{JSON.stringify(value, null, 1)}</pre>
        </div>
      ))}
    </div>
  );
}

/** Numbers get the monospace treatment; words do not. */
function fieldClass(key: string, value: unknown): string {
  const numeric = typeof value === "number" && (key.endsWith("_ts") || !key.endsWith("_seconds"));
  return numeric || key.endsWith("_seconds") ? "num hevent-value" : "hevent-value";
}

function formatField(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return ABSENT;
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") {
    // The backend's own suffixes, and only those. A key this does not
    // recognise is printed as it arrived rather than guessed at.
    if (key.endsWith("_ts")) return formatStamp(value);
    if (key.endsWith("_seconds")) return formatSpan(value);
  }
  return String(value);
}
