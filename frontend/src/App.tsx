import { useCallback, useEffect, useMemo, useState } from "react";
import { fetchHealth } from "./api/rest";
import type { HealthResponse, SensorMeta } from "./api/types";
import { useLiveFeed } from "./api/useLiveFeed";
import { AlertToasts } from "./components/AlertToasts";
import { Grid } from "./components/Grid";
import { SensorPicker } from "./components/SensorPicker";
import { StatusBanner } from "./components/StatusBanner";
import { StripChart } from "./components/StripChart";
import { Tile } from "./components/Tile";
import { TitleBar } from "./components/TitleBar";
import { TopBar } from "./components/TopBar";
import type { Fit } from "./lib/grid";
import { useDashboard } from "./state/useDashboard";
import { useSeries } from "./state/useSeries";
import { useStrip } from "./state/useStrip";
import { useShellNotifications, useShellState } from "./state/useShell";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/shell.css";

export default function App() {
  const dashboard = useDashboard();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [fit, setFit] = useState<Fit>({ columns: 12, flow: false });
  const [server, setServer] = useState<HealthResponse | null>(null);
  // null in a browser tab, which is where this route has been developed and
  // verified for three steps and must go on working.
  const shellState = useShellState();

  // Stable, or the effect that reports it would re-run on every render.
  const onFitChange = useCallback((next: Fit) => {
    setFit((prev) => (prev.columns === next.columns && prev.flow === next.flow ? prev : next));
  }, []);

  /** The strip chart's keys, one render behind the catalog they come from.
   *
   * A deliberate lag, and the alternative is a cycle: the subscription decides
   * which sensors the feed carries, the feed's catalog decides which sensors
   * the strip wants, and the strip's wants belong in the subscription. Holding
   * one side in state breaks it at the cost of the strip's first bucket
   * possibly missing one sample — which is a tenth of one point of a
   * 360-point trace, on the first second of an hour-long window. */
  const [stripKeys, setStripKeys] = useState<string[]>([]);

  // While the picker is open every sensor is streamed, so each row shows a
  // live number rather than a value frozen at the last snapshot. Closed, the
  // subscription narrows to the tiles on screen plus the strip's thermal
  // set — which is the entire point of the backend's per-client subset, and
  // the phone route leans on it much harder.
  //
  // The strip is what makes this a union rather than the tile list, and it is
  // why the strip is a `/` element and not one `/m` also gets: it widens the
  // stream to about forty sensors a second, which is nothing over loopback and
  // not something to put on a phone radio.
  const subscription = useMemo(
    () =>
      pickerOpen
        ? null
        : [...new Set([...dashboard.selectedKeys, ...stripKeys])],
    [pickerOpen, dashboard.selectedKeys, stripKeys],
  );

  const feed = useLiveFeed(subscription, dashboard.interval);

  // A convenience on top of alerting, never a link in it. The backend has
  // already written the event row and pushed to ntfy by the time this runs, so
  // a shell that is closed, crashed or never installed costs a desktop toast
  // and nothing that matters.
  useShellNotifications(feed.alerts);

  // Refetched on every socket open and then on a slow timer.
  //
  // Two reasons, both about not showing something that has quietly stopped
  // being true. A backend that restarted may have fallen back to the synthetic
  // source, and a header still claiming `lhm` is the same class of lie as a
  // frozen dashboard that looks live. And the WebSocket only carries a full
  // `health` block on a snapshot, so per-source errors, the poll counter and
  // the elevation diagnostic would otherwise be stuck at whatever they were
  // when the socket opened. Ten seconds is far cheaper than asking for a
  // 242-sensor snapshot at the same rate.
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

  // The socket's `state` is instant and authoritative for *which* state we are
  // in; the REST payload carries the detail behind it. Where both exist the
  // fresher detail wins.
  const health = server?.health ?? feed.health;

  // A first run should not open on an empty grid, but the starter set is
  // derived from what this machine reports rather than hard-coded.
  useEffect(() => {
    dashboard.seedFrom(feed.catalog);
  }, [dashboard, feed.catalog]);

  // The socket reopening is the one honest signal that the backend is back, so
  // it is what retries a layout that could not be loaded and a save that could
  // not be written. Without it, a backend restart leaves the dashboard
  // permanently refusing to persist until someone reloads the page.
  const retryLayout = dashboard.retry;
  useEffect(() => {
    if (feed.epoch > 0) retryLayout();
  }, [feed.epoch, retryLayout]);

  const metaByKey = useMemo(() => {
    const map = new Map<string, SensorMeta>();
    for (const sensor of feed.catalog) map.set(sensor.key, sensor);
    return map;
  }, [feed.catalog]);

  const series = useSeries(
    dashboard.sparklineKeys,
    dashboard.windowSeconds,
    feed.frameTs,
    feed.values,
  );

  const strip = useStrip(feed.catalog, feed.frameTs, feed.values, feed.epoch);

  // Closes the loop opened by `stripKeys` above. `strip.keys` is memoised on a
  // key signature, so this settles after one render and does not re-fire when a
  // snapshot brings the same sensors back in a new array.
  const stripWants = strip.keys;
  useEffect(() => {
    setStripKeys(stripWants);
  }, [stripWants]);

  // Everything the tiles cannot trust, in one flag. A frozen source and a dead
  // socket are different diagnoses — the banner tells them apart — but for a
  // number on a tile they mean the same thing: this is not current.
  const stale = feed.state === "disconnected" || feed.state === "frozen" || feed.stale;

  const now = feed.frameTs ?? Date.now() / 1000;

  return (
    <div className="app" data-stale={stale || undefined}>
      {/* Only inside the shell: the window is frameless there and has no
          titlebar of its own. A browser tab already has one. */}
      {shellState && <TitleBar state={shellState} />}

      <TopBar
        state={feed.state}
        stale={feed.stale}
        health={health}
        source={server?.source ?? null}
        pollInterval={server?.poll_interval ?? null}
        age={feed.age}
        sensorCount={feed.catalog.length}
        selectedCount={dashboard.tiles.length}
        windowSeconds={dashboard.windowSeconds}
        interval={dashboard.interval}
        editing={editing}
        flowing={fit.flow}
        saving={dashboard.saveStatus === "saving"}
        onWindowChange={dashboard.setWindowSeconds}
        onIntervalChange={dashboard.setInterval}
        onToggleEditing={() => setEditing((on) => !on)}
        onOpenPicker={() => setPickerOpen(true)}
      />

      <StatusBanner
        state={feed.state}
        stale={feed.stale}
        age={feed.age}
        health={health}
        layoutStatus={dashboard.status}
        saveStatus={dashboard.saveStatus}
        layoutError={dashboard.saveError}
      />

      <main className="deck">
        {dashboard.status === "loading" ? (
          <div className="deck-empty">
            <p className="label">loading layout</p>
          </div>
        ) : dashboard.status === "unavailable" ? (
          // Not "no channels selected" — that would be a claim about the saved
          // layout, and the whole reason we are here is that we could not read
          // it. An empty grid and an unreadable one look identical on screen,
          // and only one of them means the operator chose this.
          <div className="deck-empty">
            <p className="label">layout unavailable</p>
          </div>
        ) : dashboard.tiles.length === 0 ? (
          <div className="deck-empty">
            <p className="label">no channels selected</p>
            <button className="chip chip-wide" onClick={() => setPickerOpen(true)}>
              choose sensors
            </button>
          </div>
        ) : (
          <Grid
            tiles={dashboard.tiles}
            columns={dashboard.columns}
            rowHeight={dashboard.rowHeight}
            editing={editing}
            onCommit={dashboard.setTiles}
            onFitChange={onFitChange}
          >
            {(tile, index) => (
              <Tile
                index={index}
                config={tile}
                meta={metaByKey.get(tile.key)}
                value={tile.key in feed.values ? feed.values[tile.key]! : null}
                series={series.get(tile.key)}
                now={now}
                windowSeconds={dashboard.windowSeconds}
                stale={stale}
                alert={feed.alertingSensors.get(tile.key)}
                onSetMode={dashboard.setMode}
                onSetThresholds={dashboard.setThresholds}
                onRemove={dashboard.removeTile}
              />
            )}
          </Grid>
        )}
      </main>

      {/* Outside the deck and outside the layout: the strip is chrome, like the
          top bar. It has nothing to arrange, no order and no span, so it has
          nothing to persist — which is the whole reason it is not a fifth
          layout document. See `lib/strip.ts`. */}
      <StripChart store={strip} stale={stale} />

      {pickerOpen && (
        <SensorPicker
          catalog={feed.catalog}
          values={feed.values}
          selected={dashboard.selected}
          onToggle={dashboard.toggleTile}
          onClear={dashboard.clearTiles}
          onClose={() => setPickerOpen(false)}
        />
      )}

      <AlertToasts
        alerts={feed.alerts}
        onAcknowledge={feed.acknowledge}
        onAcknowledgeAll={feed.acknowledgeAll}
      />
    </div>
  );
}
