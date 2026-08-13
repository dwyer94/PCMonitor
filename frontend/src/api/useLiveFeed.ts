import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { withToken } from "./auth";
import type {
  AlertMessage,
  Health,
  PollerState,
  SensorMeta,
  ServerMessage,
  Severity,
} from "./types";

/** What the connection chip shows.
 *
 * `disconnected` is a fact about *our socket* and the poller states are facts
 * about the *backend*, and the brief is explicit that these are three distinct
 * failure modes rather than one. They are resolved into a single word here,
 * but the resolution order matters: if our socket is down we know nothing
 * about the backend at all, so that wins over any remembered poller state.
 *
 * `unauthorized` is a fourth, added in step 6, and it is genuinely distinct
 * from `disconnected`: reconnecting fixes one and will never fix the other.
 */
export type FeedState = "connecting" | "disconnected" | "unauthorized" | PollerState;

export interface AlertRecord {
  /** Local monotonic id. Two fires of the same rule are two records. */
  id: number;
  event: AlertMessage["event"];
  ts: number;
  severity: Severity;
  ruleId: string;
  ruleName: string;
  sensorKey: string;
  message: string;
  acknowledged: boolean;
}

export interface LiveFeed {
  state: FeedState;
  health: Health | null;
  /** Full catalog, refreshed by every snapshot. Includes static sensors. */
  catalog: SensorMeta[];
  /** Latest value per key, limited to whatever we are subscribed to. */
  values: Record<string, number | null>;
  frameTs: number | null;
  /** Seconds since the last frame, ticking locally so a silently stalled feed
   *  is visible even while the socket still looks perfectly open. */
  age: number;
  stale: boolean;
  /** Incremented every time the socket opens. A backend that restarted may be
   *  running a different source entirely, so anything fetched once over REST
   *  has to be refetched rather than believed indefinitely. */
  epoch: number;
  alerts: AlertRecord[];
  acknowledge: (id: number) => void;
  acknowledgeAll: () => void;
  /** Sensors currently held in an alert, for tile highlighting. */
  alertingSensors: Map<string, Severity>;
  /** Ask for one fresh snapshot without changing the subscription.
   *
   * A snapshot carries every sensor regardless of the subscribed subset, so
   * this is how a narrowed client gets current values for sensors it is not
   * streaming — the phone's picker uses it rather than widening to 261 keys
   * over a phone radio just to browse a list. */
  refresh: () => void;
}

const MAX_ALERT_LOG = 100;

/** The close code the backend sends for a bad or missing token.
 *
 * The only channel by which a browser can learn *why* a socket closed, and the
 * reason the backend completes the handshake before closing rather than
 * refusing it. */
const WS_UNAUTHORIZED = 1008;

function socketUrl(): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  // Same-origin and relative, exactly as in production. In development the
  // Vite proxy makes this resolve to the backend without the client ever
  // knowing a second origin exists. The token rides in the query string
  // because `WebSocket` cannot carry a header; on loopback there is usually no
  // token to add and the URL is unchanged.
  return withToken(`${scheme}//${location.host}/ws`);
}

export function useLiveFeed(sensors: string[] | null, interval: number): LiveFeed {
  const [state, setState] = useState<FeedState>("connecting");
  const [health, setHealth] = useState<Health | null>(null);
  const [catalog, setCatalog] = useState<SensorMeta[]>([]);
  const [values, setValues] = useState<Record<string, number | null>>({});
  const [frameTs, setFrameTs] = useState<number | null>(null);
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [age, setAge] = useState(0);
  const [epoch, setEpoch] = useState(0);

  const socketRef = useRef<WebSocket | null>(null);
  const alertSeq = useRef(0);
  // The desired subscription, kept in a ref so a selection change does not
  // tear down and rebuild the socket. Reconnecting on every tile added would
  // cost a snapshot round-trip and a visible gap in the feed.
  const wanted = useRef({ sensors, interval });
  wanted.current = { sensors, interval };

  const sendSubscription = useCallback((resend: boolean) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const { sensors: keys, interval: rate } = wanted.current;
    socket.send(
      JSON.stringify({
        // An empty array means "everything" to the backend, so null and [] are
        // deliberately collapsed here: both mean we want the whole frame.
        sensors: keys ?? [],
        interval: rate,
        // Ask for a snapshot so a tile added just now paints immediately
        // instead of waiting out the next poll.
        resend,
      }),
    );
  }, []);

  // --- the socket -----------------------------------------------------
  useEffect(() => {
    let closed = false;
    let retry = 500;
    let timer: number | undefined;

    const connect = () => {
      if (closed) return;
      const socket = new WebSocket(socketUrl());
      socketRef.current = socket;
      setState((prev) => (prev === "disconnected" ? "connecting" : prev));

      socket.onopen = () => {
        retry = 500;
        setEpoch((n) => n + 1);
        sendSubscription(false);
      };

      socket.onmessage = (event) => {
        let message: ServerMessage;
        try {
          message = JSON.parse(event.data as string) as ServerMessage;
        } catch {
          return;
        }

        if (message.type === "snapshot") {
          // A snapshot is the only announcement of a layout change, and static
          // classification is provisional and reverts — so the catalog is
          // replaced wholesale rather than merged. Merging would let a sensor
          // that has left the frame linger in the picker forever.
          setCatalog(message.sensors);
          setHealth(message.health);
          setState(message.health.state);
          setFrameTs(message.ts);
          setValues((prev) => {
            const next = { ...prev };
            for (const sensor of message.sensors) next[sensor.key] = sensor.value;
            return next;
          });
        } else if (message.type === "frame") {
          setState(message.state);
          setFrameTs(message.ts);
          // Replaced, not merged: a key missing from `values` was absent from
          // the frame, and carrying the previous reading forward would show a
          // stale number as current.
          setValues(message.values);
          setHealth((prev) =>
            prev && prev.state !== message.state ? { ...prev, state: message.state } : prev,
          );
        } else if (message.type === "alert") {
          // Alerts are events, not samples. They accumulate; nothing here ever
          // overwrites an earlier one the way a reading overwrites the last.
          const a = message.alert;
          setAlerts((prev) =>
            [
              {
                id: ++alertSeq.current,
                event: message.event,
                ts: message.ts,
                severity: a.severity,
                ruleId: a.rule_id,
                ruleName: a.rule_name,
                sensorKey: a.sensor_key,
                message: a.message,
                acknowledged: false,
              },
              ...prev,
            ].slice(0, MAX_ALERT_LOG),
          );
        }
      };

      const drop = (event: CloseEvent) => {
        socketRef.current = null;
        // A rejected token is not a dropped connection, and reconnecting is
        // not a fix — it would spin forever against a backend that is working
        // perfectly and answering correctly. Stop, and let the app ask for a
        // token instead.
        if (event.code === WS_UNAUTHORIZED) {
          setState("unauthorized");
          closed = true;
          return;
        }
        setState("disconnected");
        if (closed) return;
        timer = window.setTimeout(connect, retry);
        retry = Math.min(retry * 2, 10_000);
      };

      socket.onclose = drop;
      socket.onerror = () => socket.close();
    };

    connect();
    return () => {
      closed = true;
      if (timer) window.clearTimeout(timer);
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
    };
  }, [sendSubscription]);

  // Push the subscription whenever the selection or rate changes.
  useEffect(() => {
    sendSubscription(true);
  }, [sensors, interval, sendSubscription]);

  // --- frame age ------------------------------------------------------
  // Ticks locally rather than off incoming frames, because the whole point is
  // to notice when frames have *stopped* arriving.
  useEffect(() => {
    const tick = window.setInterval(() => {
      setAge(frameTs === null ? 0 : Date.now() / 1000 - frameTs);
    }, 250);
    return () => window.clearInterval(tick);
  }, [frameTs]);

  const refresh = useCallback(() => sendSubscription(true), [sendSubscription]);

  const acknowledge = useCallback((id: number) => {
    setAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, acknowledged: true } : a)));
  }, []);

  const acknowledgeAll = useCallback(() => {
    setAlerts((prev) => prev.map((a) => ({ ...a, acknowledged: true })));
  }, []);

  /** Which sensors are currently held in an alert.
   *
   * Walked oldest-first so a later `resolved` clears an earlier `fired` for
   * the same rule. A `test` fire is excluded — it must exercise the delivery
   * path without ever making a healthy tile look unhealthy. */
  const alertingSensors = useMemo(() => {
    const active = new Map<string, Severity>();
    const byRule = new Map<string, AlertRecord>();
    for (let i = alerts.length - 1; i >= 0; i--) {
      const record = alerts[i]!;
      if (record.event === "test") continue;
      byRule.set(record.ruleId, record);
    }
    for (const record of byRule.values()) {
      if (record.event !== "fired") continue;
      const current = active.get(record.sensorKey);
      if (current === "critical") continue;
      if (current === "warning" && record.severity !== "critical") continue;
      active.set(record.sensorKey, record.severity);
    }
    return active;
  }, [alerts]);

  // A feed is stale when frames have stopped arriving for meaningfully longer
  // than we asked for. Scaled by the subscribed interval, because a client
  // that asked for one frame every 5s is not stalled at 4s.
  const stale = state !== "disconnected" && frameTs !== null && age > interval * 3 + 2;

  return {
    state,
    health,
    catalog,
    values,
    frameTs,
    age,
    stale,
    epoch,
    alerts,
    acknowledge,
    acknowledgeAll,
    alertingSensors,
    refresh,
  };
}
