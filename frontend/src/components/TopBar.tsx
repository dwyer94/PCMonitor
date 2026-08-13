import type { FeedState } from "../api/useLiveFeed";
import type { Health } from "../api/types";
import { ABSENT } from "../lib/format";
import { INTERVAL_CHOICES, WINDOW_CHOICES } from "../state/useDashboard";

interface Props {
  state: FeedState;
  stale: boolean;
  health: Health | null;
  source: string | null;
  pollInterval: number | null;
  age: number;
  sensorCount: number;
  selectedCount: number;
  windowSeconds: number;
  interval: number;
  editing: boolean;
  /** True when the window is too narrow for the saved column grid to mean
   *  anything, so the tiles are flowing and there is nothing to drag. */
  flowing: boolean;
  saving: boolean;
  onWindowChange: (seconds: number) => void;
  onIntervalChange: (seconds: number) => void;
  onToggleEditing: () => void;
  onOpenPicker: () => void;
}

/** One word for the connection, and it must never flatter.
 *
 * The three failure modes are genuinely different and the brief insists they
 * stay distinct: `disconnected` is our socket, `degraded` is one source of
 * several down, and `frozen` is the dangerous one — LHM still answering HTTP
 * 200 while serving four-minute-old values. Resolution order matters: with the
 * socket down we know nothing about the backend, so that outranks any poller
 * state we remember.
 */
const STATE_TEXT: Record<FeedState, string> = {
  connecting: "connecting",
  disconnected: "disconnected",
  starting: "starting",
  live: "live",
  degraded: "degraded",
  frozen: "source frozen",
  down: "no source",
  // Step 6. Not a synonym for disconnected: the backend is answering, and
  // reconnecting will never fix it.
  unauthorized: "not authorised",
};

function windowLabel(seconds: number): string {
  return seconds >= 3600 ? `${seconds / 3600}h` : `${seconds / 60}m`;
}

export function TopBar({
  state,
  stale,
  health,
  source,
  pollInterval,
  age,
  sensorCount,
  selectedCount,
  windowSeconds,
  interval,
  editing,
  flowing,
  saving,
  onWindowChange,
  onIntervalChange,
  onToggleEditing,
  onOpenPicker,
}: Props) {
  return (
    <header className="bar">
      <div className="bar-brand">
        <span className="bar-mark">PCMONITOR</span>
      </div>

      <span className="state" data-state={state}>
        <span className="state-dot" aria-hidden="true" />
        <span className="label state-text">{STATE_TEXT[state]}</span>
      </span>

      <dl className="bar-stats">
        <div className="bar-stat">
          <dt className="label">source</dt>
          <dd className="bar-stat-v">{source ?? ABSENT}</dd>
        </div>
        <div className="bar-stat">
          <dt className="label">frame</dt>
          <dd className="num bar-stat-v">{health?.poll_count ?? 0}</dd>
        </div>
        <div className="bar-stat" data-warn={stale || undefined}>
          <dt className="label">age</dt>
          <dd className="num bar-stat-v">{age.toFixed(1)}s</dd>
        </div>
        <div className="bar-stat">
          <dt className="label">poll</dt>
          <dd className="num bar-stat-v">
            {health?.last_poll_duration_ms?.toFixed(1) ?? ABSENT}
            <span className="label bar-stat-u">ms</span>
          </dd>
        </div>
        <div className="bar-stat">
          <dt className="label">rate</dt>
          <dd className="num bar-stat-v">{pollInterval ? `${pollInterval}s` : ABSENT}</dd>
        </div>
      </dl>

      <div className="bar-controls">
        <div className="seg" role="group" aria-label="trend window">
          <span className="label seg-label">span</span>
          {WINDOW_CHOICES.map((choice) => (
            <button
              key={choice}
              className="chip"
              data-on={choice === windowSeconds || undefined}
              onClick={() => onWindowChange(choice)}
            >
              {windowLabel(choice)}
            </button>
          ))}
        </div>

        <div className="seg" role="group" aria-label="stream interval">
          <span className="label seg-label">every</span>
          {INTERVAL_CHOICES.map((choice) => (
            <button
              key={choice}
              className="chip"
              data-on={choice === interval || undefined}
              onClick={() => onIntervalChange(choice)}
            >
              {choice}s
            </button>
          ))}
        </div>

        {/* The grid is inert until this is on. A dashboard that spends its life
            fullscreen on a second monitor should not be rearrangeable by a
            stray pointer, and the drag affordances are decoration for as long
            as nobody is rearranging anything. */}
        <button
          className="chip chip-wide"
          data-on={editing || undefined}
          disabled={flowing}
          aria-pressed={editing}
          title={
            flowing
              ? "the window is too narrow for the saved grid, so the tiles are flowing in order and there is no geometry to drag"
              : "drag to rearrange, corner to resize"
          }
          onClick={onToggleEditing}
        >
          arrange
        </button>

        {/* An anchor, not a button: `/history` is a real URL that survives a
            hard refresh through the backend's SPA fallback, and it should be
            openable in its own window like any other page. */}
        <a className="chip chip-wide" href="/history" title="recorded history, events and gaps">
          history
        </a>

        <button className="chip chip-wide" onClick={onOpenPicker}>
          channels <span className="num">{selectedCount}</span>
          <span className="label"> / {sensorCount}</span>
          {/* Only ever shown mid-write. A permanent "saved" indicator would be
              a success signal, and this palette does not have one. */}
          {saving && <span className="label bar-saving"> ·</span>}
        </button>
      </div>
    </header>
  );
}
