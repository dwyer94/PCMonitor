import { useEffect } from "react";
import type { AlertRecord } from "../api/useLiveFeed";
import { formatClock } from "../lib/format";
import { splitKey } from "../lib/sensors";

interface Props {
  alerts: AlertRecord[];
  onAcknowledge: (id: number) => void;
  onAcknowledgeAll: () => void;
}

/** How long a notice that is not itself bad news stays on screen. A recovery
 *  and a delivery test are worth seeing and not worth clicking away. */
const AUTO_DISMISS_MS = 12_000;
const MAX_VISIBLE = 5;

function headline(record: AlertRecord): string {
  if (record.event === "resolved") return "resolved";
  if (record.event === "test") return "test";
  return record.severity;
}

/** Alerts are events, not samples.
 *
 * The backend goes to real trouble to keep them that way — they travel on a
 * separate WebSocket queue precisely because the frame queue is depth-1 and
 * would throw an alert away in favour of the next reading a second later. It
 * would be a poor joke to receive them intact and then let a toast disappear
 * on a timer, so anything that fired and is still bad news stays until it is
 * acknowledged.
 */
export function AlertToasts({ alerts, onAcknowledge, onAcknowledgeAll }: Props) {
  const pending = alerts.filter((record) => !record.acknowledged);
  const visible = pending.slice(0, MAX_VISIBLE);

  useEffect(() => {
    const timers = pending
      .filter((record) => record.event !== "fired" || record.severity === "info")
      .map((record) =>
        window.setTimeout(() => onAcknowledge(record.id), AUTO_DISMISS_MS),
      );
    return () => timers.forEach(window.clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending.map((r) => r.id).join(","), onAcknowledge]);

  if (visible.length === 0) return null;

  return (
    <div className="toasts" role="log" aria-live="polite">
      {pending.length > visible.length && (
        <button className="toast-more chip" onClick={onAcknowledgeAll}>
          {pending.length - visible.length} more · dismiss all
        </button>
      )}
      {visible.map((record) => (
        <article
          key={record.id}
          className="toast"
          data-severity={record.severity}
          data-event={record.event}
        >
          <header className="toast-head">
            <span className="label toast-kind">{headline(record)}</span>
            <span className="num toast-time">{formatClock(record.ts)}</span>
            <button
              className="chip chip-x"
              onClick={() => onAcknowledge(record.id)}
              title="dismiss"
            >
              &times;
            </button>
          </header>
          <h4 className="toast-rule">{record.ruleName}</h4>
          <p className="toast-message">{record.message}</p>
          <p className="label toast-sensor">{splitKey(record.sensorKey).sensor}</p>
        </article>
      ))}
    </div>
  );
}
