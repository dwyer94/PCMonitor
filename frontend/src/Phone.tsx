import { useCallback, useEffect, useMemo, useState } from "react";
import { clearToken } from "./api/auth";
import { fetchHealth } from "./api/rest";
import type { HealthResponse, SensorMeta, Severity } from "./api/types";
import { useLiveFeed } from "./api/useLiveFeed";
import { SensorPicker } from "./components/SensorPicker";
import { StatusBanner } from "./components/StatusBanner";
import { formatDuration, formatValue } from "./lib/format";
import { displayHardware, splitKey } from "./lib/sensors";
import type { Thresholds } from "./lib/thresholds";
import { defaultThresholds, levelFor } from "./lib/thresholds";
import { INTERVAL_CHOICES, usePhone } from "./state/usePhone";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/phone.css";

/** One channel, one row.
 *
 * The brief is explicit that `/m` is not a shrunk grid: drag-and-resize on a
 * 6" screen is unusable, so nothing here touches `lib/grid.ts`. What a phone
 * is for is a glance from across a room or a pocket — so the number is the row,
 * the identity is small above it, and the threshold colours the whole row
 * rather than a hairline someone has to look for.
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
  onMove: (key: string, delta: number) => void;
  onRemove: (key: string) => void;
}) {
  const parts = splitKey(channelKey);
  const sensorName = meta?.sensor ?? parts.sensor;
  const hardware = displayHardware(meta?.hardware ?? parts.hardware);
  const sensorType = meta?.sensor_type ?? parts.type;
  const unit = meta?.unit ?? "";

  const limits = thresholds ?? defaultThresholds(sensorType, unit);
  // The same rule as the desktop tile, and for the same reason: a frozen
  // source serving 100 °C from four minutes ago must not paint a live-looking
  // critical row. The number stays — last known state is worth keeping — but
  // it stops claiming to be current.
  const level = stale ? "nominal" : levelFor(value, limits);
  const missing = meta === undefined;
  const absent = value === null || value === undefined;

  return (
    <li
      className="m-row"
      data-level={level}
      data-alert={alert ?? undefined}
      data-stale={stale || undefined}
      data-missing={missing || undefined}
    >
      <div className="m-row-id">
        <span className="m-row-name">{sensorName}</span>
        {/* The sensor *type*, and it is not decoration — it is the same
            requirement `/history` states for its lanes. A GPU reports both a
            temperature and a load called `GPU Core`, and the starter set picks
            both, so a phone that shows only the name puts two rows on screen
            reading `GPU Core / NVIDIA GeForce RTX 5080` with different numbers
            and nothing to tell them apart. The unit does not do it either: the
            load is a `%` and so is a fan control. */}
        <span className="label m-row-hw">
          {sensorType} · {hardware}
          {missing ? " · not reporting" : absent ? " · absent this frame" : ""}
        </span>
      </div>

      <div className="m-row-read">
        <span className="num m-row-value" data-absent={absent || undefined}>
          {formatValue(value, unit, sensorType)}
        </span>
        {unit && <span className="label m-row-unit">{unit}</span>}
      </div>

      {editing && (
        <div className="m-row-tools">
          <button
            className="m-tool"
            aria-label={`move ${sensorName} up`}
            disabled={first}
            onClick={() => onMove(channelKey, -1)}
          >
            ↑
          </button>
          <button
            className="m-tool"
            aria-label={`move ${sensorName} down`}
            disabled={last}
            onClick={() => onMove(channelKey, 1)}
          >
            ↓
          </button>
          <button
            className="m-tool m-tool-x"
            aria-label={`remove ${sensorName}`}
            onClick={() => onRemove(channelKey)}
          >
            ×
          </button>
        </div>
      )}
    </li>
  );
}

export default function Phone() {
  const phone = usePhone();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [server, setServer] = useState<HealthResponse | null>(null);

  // Narrowed to the chosen channels and **never widened**, which is where this
  // route parts company with the dashboard. The desktop streams all 261
  // sensors while its picker is open so every row ticks; a phone on a wireless
  // link should not pull 261 values a poll to browse a list. Instead the picker
  // asks for one snapshot — which carries every sensor regardless of the
  // subscription — and shows those values, which are current as of the moment
  // it opened rather than live.
  const feed = useLiveFeed(phone.keys, phone.interval);
  const refresh = feed.refresh;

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
    // Slower than the dashboard's 10s. This is enrichment behind a headline
    // that already arrives on every frame, and it is being fetched over a
    // phone's radio.
    const timer = window.setInterval(poll, 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [feed.epoch]);

  const health = server?.health ?? feed.health;

  useEffect(() => {
    phone.seedFrom(feed.catalog);
  }, [phone, feed.catalog]);

  // The socket reopening is the one honest signal that the backend is back, so
  // it is what retries a layout that could not be loaded or saved.
  const retry = phone.retry;
  useEffect(() => {
    if (feed.epoch > 0) retry();
  }, [feed.epoch, retry]);

  const metaByKey = useMemo(() => {
    const map = new Map<string, SensorMeta>();
    for (const sensor of feed.catalog) map.set(sensor.key, sensor);
    return map;
  }, [feed.catalog]);

  const stale = feed.state === "disconnected" || feed.state === "frozen" || feed.stale;
  const fired = feed.alerts.filter((a) => a.event === "fired" && !a.acknowledged);

  return (
    <div className="m" data-stale={stale || undefined}>
      <header className="m-bar">
        <span className="m-chip" data-state={feed.state} data-stale={feed.stale || undefined}>
          {feed.state}
        </span>
        <span className="label m-age">
          {feed.frameTs === null ? "—" : <span className="num">{formatDuration(feed.age)}</span>}
        </span>
        <span className="m-bar-spacer" />
        {/* Only when the socket was actually refused. A credential change is
            the one thing a reload genuinely fixes here, and it is the shortest
            path back to the gate without inventing a second entry point. */}
        {feed.state === "unauthorized" && (
          <button
            className="m-chip m-chip-button"
            onClick={() => {
              clearToken();
              location.reload();
            }}
          >
            re-enter token
          </button>
        )}
        <button className="m-chip m-chip-button" data-on={editing || undefined} onClick={() => setEditing((on) => !on)}>
          {editing ? "done" : "edit"}
        </button>
      </header>

      <StatusBanner
        state={feed.state}
        stale={feed.stale}
        age={feed.age}
        health={health}
        layoutStatus={phone.status}
        saveStatus={phone.saveStatus}
        layoutError={phone.saveError}
      />

      {/* Alerts get a line of their own rather than the desktop's toast stack.
          A toast that has to be dismissed is a poor fit for a screen that is
          picked up, glanced at and put down — and the phone has already been
          buzzed by ntfy, so this is confirmation rather than notification. */}
      {fired.length > 0 && (
        <ul className="m-alerts">
          {fired.slice(0, 3).map((alert) => (
            <li key={alert.id} className="m-alert" data-severity={alert.severity}>
              <span className="label m-alert-name">{alert.ruleName}</span>
              <span className="m-alert-body">{alert.message}</span>
              <button className="m-tool" aria-label="acknowledge" onClick={() => feed.acknowledge(alert.id)}>
                ×
              </button>
            </li>
          ))}
          {fired.length > 3 && (
            <li className="m-alert">
              <span className="label">
                <span className="num">{fired.length - 3}</span> more · acknowledge all
              </span>
              <button className="m-tool" aria-label="acknowledge all" onClick={feed.acknowledgeAll}>
                ×
              </button>
            </li>
          )}
        </ul>
      )}

      <main className="m-main">
        {phone.status === "loading" ? (
          <p className="label m-empty">loading channels</p>
        ) : phone.status === "unavailable" ? (
          // Not "no channels chosen". That would be a claim about the saved
          // document, and the reason we are here is that it could not be read.
          <p className="label m-empty">channel list unavailable</p>
        ) : phone.channels.length === 0 ? (
          <div className="m-empty">
            <p className="label">no channels chosen</p>
            <button className="m-add" onClick={openPicker}>
              choose sensors
            </button>
          </div>
        ) : (
          <ul className="m-list">
            {phone.channels.map((channel, index) => (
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
                last={index === phone.channels.length - 1}
                onMove={phone.move}
                onRemove={phone.remove}
              />
            ))}
          </ul>
        )}
      </main>

      <footer className="m-foot">
        <button className="m-add" onClick={openPicker} disabled={phone.status !== "ready"}>
          + channel
        </button>
        <span className="m-bar-spacer" />
        <span className="label m-rate">rate</span>
        {INTERVAL_CHOICES.map((seconds) => (
          <button
            key={seconds}
            className="m-chip m-chip-button"
            data-on={phone.interval === seconds || undefined}
            onClick={() => phone.setInterval(seconds)}
          >
            <span className="num">{seconds}</span>s
          </button>
        ))}
      </footer>

      {pickerOpen && (
        <SensorPicker
          catalog={feed.catalog}
          values={feed.values}
          selected={phone.selected}
          onToggle={phone.toggle}
          onClear={phone.clear}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
