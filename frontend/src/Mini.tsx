import { useCallback, useEffect, useMemo, useState } from "react";
import { clearToken } from "./api/auth";
import { fetchHealth } from "./api/rest";
import type { HealthResponse, SensorMeta, Severity } from "./api/types";
import { useLiveFeed } from "./api/useLiveFeed";
import { SensorPicker } from "./components/SensorPicker";
import { StatusBanner } from "./components/StatusBanner";
import { formatDuration, formatValue } from "./lib/format";
import { splitKey } from "./lib/sensors";
import { shell } from "./lib/shell";
import type { Thresholds } from "./lib/thresholds";
import { defaultThresholds, levelFor } from "./lib/thresholds";
import { INTERVAL_CHOICES, useMini } from "./state/useMini";
import { useShellNotifications, useShellState } from "./state/useShell";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/mini.css";

/** One channel, one line.
 *
 * The density is the whole design. `/m`'s row is a 76px block because a phone
 * is held at arm's length and touched; this window sits pinned in a corner of a
 * monitor that is doing something else, and every pixel it takes is one the
 * work underneath does not get. So: no hardware line, no per-row controls until
 * asked for, one line of label above one line of number.
 *
 * What it does *not* trade away is the rules the other two views hold. Absence
 * renders as `—` and never as zero, a stale reading loses its threshold colour
 * without losing the value, and the backend's own verdict gets a different mark
 * from the tile's arithmetic against a limit.
 */
function Row({
  meta,
  channelKey,
  value,
  thresholds,
  stale,
  alert,
  editing,
  first,
  last,
  ambiguous,
  onMove,
  onRemove,
}: {
  meta: SensorMeta | undefined;
  channelKey: string;
  value: number | null;
  thresholds: Thresholds | null;
  stale: boolean;
  alert: Severity | undefined;
  editing: boolean;
  first: boolean;
  last: boolean;
  /** Another chosen channel has the same sensor name as this one. */
  ambiguous: boolean;
  onMove: (key: string, delta: number) => void;
  onRemove: (key: string) => void;
}) {
  const parts = splitKey(channelKey);
  const sensorName = meta?.sensor ?? parts.sensor;
  const sensorType = meta?.sensor_type ?? parts.type;
  const unit = meta?.unit ?? "";

  const limits = thresholds ?? defaultThresholds(sensorType, unit);
  const level = stale ? "nominal" : levelFor(value, limits);
  const missing = meta === undefined;
  const absent = value === null || value === undefined;

  return (
    <li
      className="mini-cell"
      data-level={level}
      data-alert={alert ?? undefined}
      data-stale={stale || undefined}
      // The full key, because a one-line label has to drop the hardware and
      // this window is on a machine with a pointer.
      title={missing ? `${channelKey} — not reporting` : channelKey}
    >
      {/* The type is appended only where the name alone is ambiguous. A GPU
          reports both a temperature and a load called `GPU Core` and the
          starter set picks both, so two rows can read identically with
          different numbers — the failure `/history` labels every lane to avoid.
          Here the label is a single dense line and there is no room to spend on
          a type that usually disambiguates nothing, so it is spent only when it
          does. The unit cannot stand in for it: a GPU load is a `%` and so is a
          fan control. */}
      <span className="label mini-cell-name">
        {sensorName}
        {ambiguous && <span className="mini-cell-type"> {sensorType}</span>}
      </span>
      <span className="mini-cell-read">
        <span className="num mini-cell-value" data-absent={absent || undefined}>
          {formatValue(value, unit, sensorType)}
        </span>
        {unit && <span className="label mini-cell-unit">{unit}</span>}
      </span>

      {editing && (
        <span className="mini-cell-tools">
          <button className="mini-tool" aria-label={`move ${sensorName} up`} disabled={first} onClick={() => onMove(channelKey, -1)}>
            ↑
          </button>
          <button className="mini-tool" aria-label={`move ${sensorName} down`} disabled={last} onClick={() => onMove(channelKey, 1)}>
            ↓
          </button>
          <button className="mini-tool" aria-label={`remove ${sensorName}`} onClick={() => onRemove(channelKey)}>
            ×
          </button>
        </span>
      )}
    </li>
  );
}

export default function Mini() {
  const mini = useMini();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [server, setServer] = useState<HealthResponse | null>(null);
  const shellState = useShellState();
  const bridge = shell();

  // Narrowed to the chosen channels and never widened, for the phone's reason
  // rather than the phone's constraint: this window is one of two or three
  // subscribers on this machine, and asking the hub for 261 values a second to
  // browse a picker would make the *backend* do work no one is looking at. The
  // picker takes a snapshot instead, which carries every sensor regardless of
  // the subscription.
  const feed = useLiveFeed(mini.keys, mini.interval);
  const refresh = feed.refresh;

  useShellNotifications(feed.alerts);

  const openPicker = useCallback(() => {
    setPickerOpen(true);
    refresh();
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    const poll = () => {
      fetchHealth(controller.signal)
        .then(setServer)
        .catch(() => {
          /* the socket is the live-state authority; a failed poll changes nothing */
        });
    };
    poll();
    const timer = window.setInterval(poll, 10_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [feed.epoch]);

  const health = server?.health ?? feed.health;

  useEffect(() => {
    mini.seedFrom(feed.catalog);
  }, [mini, feed.catalog]);

  // The socket reopening is the one honest signal that the backend is back, so
  // it is what retries a layout that could not be loaded or saved.
  const retry = mini.retry;
  useEffect(() => {
    if (feed.epoch > 0) retry();
  }, [feed.epoch, retry]);

  const metaByKey = useMemo(() => {
    const map = new Map<string, SensorMeta>();
    for (const sensor of feed.catalog) map.set(sensor.key, sensor);
    return map;
  }, [feed.catalog]);

  /** Sensor names that more than one chosen channel shares.
   *
   * Computed over the *chosen* channels rather than the whole catalog: the
   * catalog has plenty of repeated names — five `Temperature #1`s across three
   * hardware items — and marking every one of them would spend the label's
   * width on a distinction nothing on screen needs. What matters is only
   * whether two rows in *this* window read alike. */
  const ambiguousNames = useMemo(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const channel of mini.channels) {
      const name = metaByKey.get(channel.key)?.sensor ?? splitKey(channel.key).sensor;
      if (seen.has(name)) twice.add(name);
      seen.add(name);
    }
    return twice;
  }, [mini.channels, metaByKey]);

  const stale = feed.state === "disconnected" || feed.state === "frozen" || feed.stale;
  const fired = feed.alerts.filter((a) => a.event === "fired" && !a.acknowledged);

  return (
    <div className="mini" data-stale={stale || undefined}>
      {/* The bar is the drag region when there is a shell to drag, and an
          ordinary header when this route is open in a browser tab — which the
          brief requires it to keep working as. */}
      <header className="mini-bar" data-drag={bridge ? true : undefined}>
        <span className="mini-chip" data-state={feed.state} data-stale={feed.stale || undefined}>
          {feed.state}
        </span>
        <span className="label mini-age">
          {feed.frameTs === null ? "—" : <span className="num">{formatDuration(feed.age)}</span>}
        </span>
        <span className="mini-spacer" />

        {feed.state === "unauthorized" && (
          <button
            className="mini-chip mini-button"
            onClick={() => {
              clearToken();
              location.reload();
            }}
          >
            token
          </button>
        )}
        <button className="mini-chip mini-button" data-on={editing || undefined} onClick={() => setEditing((on) => !on)}>
          edit
        </button>
        {bridge && shellState && (
          <>
            <button
              className="mini-chip mini-button"
              data-on={shellState.alwaysOnTop || undefined}
              title="Keep above other windows"
              onClick={() => bridge.setAlwaysOnTop(!shellState.alwaysOnTop)}
            >
              pin
            </button>
            <button className="mini-chip mini-button" aria-label="hide" title="Hide. Alerting continues regardless." onClick={() => bridge.close()}>
              ×
            </button>
          </>
        )}
      </header>

      {/* Shared with the dashboard and the phone rather than restated smaller.
          These are the sentences this project has decided it will say about a
          frozen source and an unreadable layout, and a compact window is
          exactly where a shortened, cheerier version would do the most damage.
          `mini.css` makes it fit; it does not make it say less. */}
      <StatusBanner
        state={feed.state}
        stale={feed.stale}
        age={feed.age}
        health={health}
        layoutStatus={mini.status}
        saveStatus={mini.saveStatus}
        layoutError={mini.saveError}
      />

      {fired.length > 0 && (
        <ul className="mini-alerts">
          {fired.slice(0, 2).map((alert) => (
            <li key={alert.id} className="mini-alert" data-severity={alert.severity}>
              <span className="mini-alert-body">{alert.message}</span>
              <button className="mini-tool" aria-label="acknowledge" onClick={() => feed.acknowledge(alert.id)}>
                ×
              </button>
            </li>
          ))}
          {fired.length > 2 && (
            <li className="mini-alert">
              <span className="label">
                <span className="num">{fired.length - 2}</span> more
              </span>
              <button className="mini-tool" aria-label="acknowledge all" onClick={feed.acknowledgeAll}>
                ×
              </button>
            </li>
          )}
        </ul>
      )}

      <main className="mini-main">
        {mini.status === "loading" ? (
          <p className="label mini-empty">loading channels</p>
        ) : mini.status === "unavailable" ? (
          // Not "no channels chosen": that is a claim about the saved document,
          // and the reason we are here is that it could not be read.
          <p className="label mini-empty">channel list unavailable</p>
        ) : mini.channels.length === 0 ? (
          <div className="mini-empty">
            <p className="label">no channels chosen</p>
            <button className="mini-add" onClick={openPicker}>
              choose sensors
            </button>
          </div>
        ) : (
          <ul className="mini-grid">
            {mini.channels.map((channel, index) => (
              <Row
                key={channel.key}
                channelKey={channel.key}
                meta={metaByKey.get(channel.key)}
                value={channel.key in feed.values ? feed.values[channel.key]! : null}
                thresholds={channel.thresholds}
                stale={stale}
                alert={feed.alertingSensors.get(channel.key)}
                editing={editing}
                first={index === 0}
                last={index === mini.channels.length - 1}
                ambiguous={ambiguousNames.has(
                  metaByKey.get(channel.key)?.sensor ?? splitKey(channel.key).sensor,
                )}
                onMove={mini.move}
                onRemove={mini.remove}
              />
            ))}
          </ul>
        )}
      </main>

      {/* Everything that is a setting rather than a reading lives behind the
          edit toggle, so the window at rest is only numbers. */}
      {editing && (
        <footer className="mini-foot">
          <button className="mini-add" onClick={openPicker} disabled={mini.status !== "ready"}>
            + channel
          </button>
          <span className="mini-spacer" />
          <span className="label mini-rate">rate</span>
          {INTERVAL_CHOICES.map((seconds) => (
            <button
              key={seconds}
              className="mini-chip mini-button"
              data-on={mini.interval === seconds || undefined}
              onClick={() => mini.setInterval(seconds)}
            >
              <span className="num">{seconds}</span>s
            </button>
          ))}
          {bridge && shellState && (
            <label className="mini-opacity label">
              opacity
              <input
                type="range"
                min={35}
                max={100}
                step={5}
                value={Math.round(shellState.opacity * 100)}
                onChange={(event) => bridge.setOpacity(Number(event.target.value) / 100)}
              />
            </label>
          )}
        </footer>
      )}

      {pickerOpen && (
        <SensorPicker
          catalog={feed.catalog}
          values={feed.values}
          selected={mini.selected}
          onToggle={mini.toggle}
          onClear={mini.clear}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
