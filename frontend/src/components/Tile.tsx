import { useState } from "react";
import type { SensorMeta, Severity } from "../api/types";
import { ABSENT, channelNumber, decimalsFor, formatValue } from "../lib/format";
import { displayHardware, splitKey } from "../lib/sensors";
import type { Thresholds } from "../lib/thresholds";
import { defaultThresholds, hasThresholds, levelFor } from "../lib/thresholds";
import type { TileConfig, TileMode } from "../state/useDashboard";
import type { Series } from "../state/useSeries";
import { Sparkline } from "./Sparkline";

interface Props {
  index: number;
  config: TileConfig;
  /** Undefined when the sensor has left the frame entirely — the tile stays,
   *  because a sensor that vanished is information the operator wants, not a
   *  reason to silently drop their chosen channel. */
  meta: SensorMeta | undefined;
  value: number | null;
  series: Series | undefined;
  now: number;
  windowSeconds: number;
  /** The feed is not currently trustworthy: frozen source, dead socket, or
   *  frames simply not arriving. The number stays on screen — hiding it would
   *  lose the last known state — but it must not read as current. */
  stale: boolean;
  alert: Severity | undefined;
  onSetMode: (key: string, mode: TileMode) => void;
  onSetThresholds: (key: string, thresholds: Thresholds | null) => void;
  onRemove: (key: string) => void;
}

function ThresholdEditor({
  thresholds,
  isDefault,
  unit,
  onChange,
  onClose,
}: {
  thresholds: Thresholds;
  isDefault: boolean;
  unit: string;
  onChange: (next: Thresholds | null) => void;
  onClose: () => void;
}) {
  const field = (which: "warm" | "critical") => (
    <label className="lim-field">
      <span className="label">{which === "warm" ? "warm" : "crit"}</span>
      <input
        className="num"
        type="number"
        step="any"
        inputMode="decimal"
        value={thresholds[which] ?? ""}
        placeholder={ABSENT}
        onChange={(event) => {
          const raw = event.target.value.trim();
          const parsed = raw === "" ? null : Number(raw);
          onChange({
            ...thresholds,
            [which]: parsed === null || Number.isNaN(parsed) ? null : parsed,
          });
        }}
      />
      <span className="label lim-unit">{unit}</span>
    </label>
  );

  return (
    <div className="lim">
      <div className="lim-row">
        {field("warm")}
        {field("critical")}
      </div>
      <div className="lim-row lim-actions">
        <span className="label">{isDefault ? "type default" : "custom"}</span>
        <button className="chip" onClick={() => onChange(null)} disabled={isDefault}>
          reset
        </button>
        <button className="chip" onClick={() => onChange({ warm: null, critical: null })}>
          none
        </button>
        <button className="chip" onClick={onClose}>
          done
        </button>
      </div>
    </div>
  );
}

export function Tile({
  index,
  config,
  meta,
  value,
  series,
  now,
  windowSeconds,
  stale,
  alert,
  onSetMode,
  onSetThresholds,
  onRemove,
}: Props) {
  const [editing, setEditing] = useState(false);

  const parts = splitKey(config.key);
  const sensorName = meta?.sensor ?? parts.sensor;
  const hardware = displayHardware(meta?.hardware ?? parts.hardware);
  const sensorType = meta?.sensor_type ?? parts.type;
  const unit = meta?.unit ?? "";

  const isDefault = config.thresholds === null;
  const thresholds = config.thresholds ?? defaultThresholds(sensorType, unit);
  const places = decimalsFor(unit, sensorType);

  // The reading is only allowed to colour the tile while the feed is
  // trustworthy. A frozen source serving a 94 degree reading from four minutes
  // ago must not paint a live-looking critical tile.
  const level = stale ? "nominal" : levelFor(value, thresholds);
  const missing = meta === undefined;
  const absent = value === null || value === undefined;

  return (
    <article
      className="tile"
      data-level={level}
      data-alert={alert ?? undefined}
      data-stale={stale || undefined}
      data-missing={missing || undefined}
      data-mode={config.mode}
    >
      <header className="tile-head">
        <span className="label tile-ch">CH {channelNumber(index)}</span>
        <span className="label tile-type">{sensorType}</span>
        <div className="tile-tools">
          <button
            className="chip"
            title="switch between a readout and a trend"
            onClick={() => onSetMode(config.key, config.mode === "readout" ? "sparkline" : "readout")}
          >
            {config.mode === "readout" ? "trend" : "value"}
          </button>
          <button
            className="chip"
            data-on={hasThresholds(thresholds) || undefined}
            title="warm and critical limits for this tile"
            onClick={() => setEditing((open) => !open)}
          >
            lim
          </button>
          <button
            className="chip chip-x"
            title="remove this channel"
            onClick={() => onRemove(config.key)}
          >
            &times;
          </button>
        </div>
      </header>

      <div className="tile-id">
        <h3 className="tile-name" title={config.key}>
          {sensorName}
        </h3>
        <p className="label tile-hw" title={meta?.hardware_path || hardware}>
          {hardware}
        </p>
      </div>

      {editing && (
        <ThresholdEditor
          thresholds={thresholds}
          isDefault={isDefault}
          unit={unit}
          onChange={(next) => onSetThresholds(config.key, next)}
          onClose={() => setEditing(false)}
        />
      )}

      <div className="tile-read">
        <span className="num tile-value" data-absent={absent || undefined}>
          {formatValue(value, unit, sensorType)}
        </span>
        {unit && <span className="label tile-unit">{unit}</span>}
      </div>

      {config.mode === "sparkline" && (
        <Sparkline
          ts={series?.ts ?? []}
          values={series?.values ?? []}
          now={now}
          windowSeconds={windowSeconds}
          thresholds={thresholds}
          level={level}
          stale={stale}
          places={places}
        />
      )}

      <footer className="tile-foot">
        {missing ? (
          <span className="label tile-flag tile-flag-missing">not reporting</span>
        ) : meta?.static ? (
          // Static classification is provisional and reverts on the first
          // differing sample, so this is a note rather than a verdict.
          <span className="label tile-flag">constant so far</span>
        ) : absent ? (
          <span className="label tile-flag">absent this frame</span>
        ) : null}
        {alert && <span className={`label tile-flag tile-flag-alert`}>alert</span>}
      </footer>
    </article>
  );
}
