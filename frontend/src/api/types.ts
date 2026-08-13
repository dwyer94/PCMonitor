/** Wire types.
 *
 * These mirror `hub.snapshot_message`, `Hub.publish`, `AlertEngine._dispatch`
 * and `HistoryStore.query_history` on the backend. Kept in one file so a
 * backend change has exactly one place to land on this side.
 */

/** Values of `models.Unit`. The empty string is a real unit — 44 sensors on
 *  this machine report one — and is not the same as a missing unit. */
export type Unit =
  | "°C"
  | "RPM"
  | "%"
  | "V"
  | "W"
  | "A"
  | "MHz"
  | "GB"
  | "MB"
  | "KB/s"
  | "MB/s"
  | "GT/s"
  | "FPS"
  | "x"
  | "";

export type HardwareType =
  | "cpu"
  | "gpu"
  | "motherboard"
  | "superio"
  | "memory"
  | "storage"
  | "network"
  | "psu"
  | "cooler"
  | "battery"
  | "derived"
  | "unknown";

export type Severity = "info" | "warning" | "critical";

export interface SensorMeta {
  key: string;
  hardware: string;
  hardware_type: HardwareType;
  hardware_path: string;
  sensor: string;
  sensor_type: string;
  unit: Unit;
  /** null means the sensor was absent from this frame. It is not zero. */
  value: number | null;
  /** Provisional, and it reverts. A snapshot is the only announcement. */
  static: boolean;
}

export interface SourceHealth {
  name: string;
  ok: boolean;
  error: string | null;
  last_ok_ts: number | null;
  reading_count: number;
  identical_polls: number;
  /** The source has served byte-identical payloads for `stale_polls` polls.
   *  LHM wedges exactly this way and keeps answering HTTP 200. */
  frozen: boolean;
  diagnostic: { likely_not_elevated?: boolean; detail?: string } | null;
}

/** What the poller says. `disconnected` is *not* in here: that is a fact about
 *  our socket, not about the backend, and the two are kept apart on purpose. */
export type PollerState = "starting" | "live" | "degraded" | "frozen" | "down";

export interface Health {
  state: PollerState;
  poll_count: number;
  last_poll_ts: number | null;
  last_poll_duration_ms: number | null;
  sources: Record<string, SourceHealth>;
}

export interface SnapshotMessage {
  type: "snapshot";
  ts: number;
  health: Health;
  /** Always the full sensor set, regardless of the subscribed subset — which
   *  is what lets a narrowed subscription still keep the picker current. */
  sensors: SensorMeta[];
}

export interface FrameMessage {
  type: "frame";
  ts: number;
  state: PollerState;
  /** Only the subscribed subset. A key absent here was absent from the frame. */
  values: Record<string, number | null>;
}

export interface AlertMessage {
  type: "alert";
  event: "fired" | "resolved" | "test";
  ts: number;
  alert: {
    rule_id: string;
    rule_name: string;
    kind?: string;
    severity: Severity;
    sensor_key: string;
    value?: number | null;
    unit?: string | null;
    message: string;
  };
}

/** Sent once, immediately before the socket is closed with 1008. The close
 *  code is what the client actually keys on — this carries the words. */
export interface ErrorMessage {
  type: "error";
  error: "unauthorized";
  detail?: string;
}

export type ServerMessage = SnapshotMessage | FrameMessage | AlertMessage | ErrorMessage;

/** Mirrors `TokenAuth.status`. `required` is a property of the backend;
 *  `authenticated` is a property of the request that asked, which is why the
 *  desktop gets `true` without ever holding a token. */
export interface AuthStatus {
  required: boolean;
  allow_loopback: boolean;
  authenticated: boolean;
  loopback: boolean;
}

/** What the client sends back to narrow the stream. */
export interface Subscription {
  sensors?: string[];
  interval?: number;
  resend?: boolean;
}

export interface HistorySensorMeta {
  key: string;
  unit: Unit;
  hardware: string;
  sensor: string;
  sensor_type: string;
  static: boolean;
  constant_value: number | null;
  known: boolean;
}

export interface HistoryResponse {
  tier: "1s" | "10s" | "1m";
  bucket_seconds: number | null;
  from: number;
  to: number;
  count: number;
  stride: number;
  truncated: boolean;
  /** One shared time axis; every series is aligned to it by index. */
  ts: number[];
  sensors: HistorySensorMeta[];
  /** null at a position means the sensor was absent, which is not zero and
   *  must never be drawn as a point at zero. */
  series: Record<string, (number | null)[]>;
}

/** Mirrors one row of `HistoryStore.query_events`.
 *
 * Two kinds and, for gaps, **five** subtypes — not two. `clean` and `dirty` are
 * what the brief asked for; `process` (the backend was not running while the
 * machine stayed up), `stall` (a hole while it *was* running, i.e. sleep) and
 * `unknown` (the event log could not be read, or the reboot had no matching
 * event) came out of actually implementing it. `unknown` exists precisely so an
 * unreadable event log can never be reported as `clean`, and the history view
 * has to render that distinction or the crash detection was pointless. */
export interface HistoryEvent {
  id: number;
  ts: number;
  /** null means the span is still open — an alert that has not resolved. */
  ts_end: number | null;
  kind: "gap" | "alert" | string;
  subtype: string | null;
  severity: Severity;
  sensor_key: string | null;
  message: string;
  /** Free-form. For an alert it carries the rule and the process snapshot that
   *  answers "what was running"; for a gap, the boot time and any power event. */
  detail: Record<string, unknown> | null;
}

/** Mirrors `HistoryStore.sensor_catalog` — every sensor history has ever seen,
 *  including ones this machine no longer reports. That is why the history view
 *  picks from this rather than from the live catalog: a post-mortem may well be
 *  about a sensor that has since gone away. */
export interface HistoryCatalogRow {
  key: string;
  hardware: string;
  sensor: string;
  sensor_type: string;
  unit: Unit;
  samples: number;
  first_value: number | null;
  min_value: number | null;
  max_value: number | null;
  changed: boolean;
  first_seen: number | null;
  last_seen: number | null;
  static: boolean;
  constant_value: number | null;
}

export interface HistoryTierStats {
  rows: number;
  from: number | null;
  to: number | null;
  retain_hours: number;
}

/** Mirrors `HistoryStore.stats`. The history view uses `tiers` to say what
 *  range could be asked for at all, rather than showing an empty chart with no
 *  explanation. */
export interface HistoryStats {
  enabled: boolean;
  frames_written: number;
  events?: number;
  tiers?: Record<string, HistoryTierStats>;
  db_bytes?: number;
  file_bytes?: number;
  measured_bytes_per_day?: number | null;
}

/** Mirrors `layout.Tile`.
 *
 * `thresholds: null` and `{warm: null, critical: null}` are different answers
 * and the backend keeps them apart: null means "use this sensor type's
 * default", the object means the operator turned colour off on this tile. */
export interface LayoutTile {
  key: string;
  mode: "readout" | "sparkline";
  /** Grid cells, not pixels — meaningless without the document's `columns`
   *  and `row_height`, which is why those travel with them. */
  x: number;
  y: number;
  w: number;
  h: number;
  thresholds: { warm: number | null; critical: number | null } | null;
}

/** Mirrors `layout.Layout`. One document per view: `dashboard` today, `mini`
 *  and `m` when steps 6 and 7 need their own persisted selections. */
export interface LayoutDoc {
  name: string;
  columns: number;
  row_height: number;
  window_seconds: number;
  interval: number;
  created_ts: number;
  updated_ts: number;
  tiles: LayoutTile[];
}

export interface HealthResponse {
  status: string;
  source: string | null;
  poll_interval: number;
  clients: number;
  health: Health | null;
  /** What this backend is reachable as, and whether that reach is guarded.
   *  Absent from older backends, so every consumer treats it as optional. */
  network?: {
    host: string;
    port: number;
    lan: boolean;
    auth: { required: boolean; allow_loopback: boolean };
    mdns: {
      enabled: boolean;
      registered: boolean;
      hostname: string | null;
      address: string | null;
      error: string | null;
    };
  };
  history: {
    enabled: boolean;
    frames_written: number;
    frames_dropped: number;
    static_sensors: number;
    startup_gap: unknown;
    last_error: string | null;
  } | null;
  alerts: { enabled: boolean; rules: number; active: number } | null;
}
