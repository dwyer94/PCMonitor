import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchEvents,
  fetchHistory,
  fetchHistorySensors,
  fetchHistoryStats,
  fetchSensors,
} from "../api/rest";
import type {
  HistoryCatalogRow,
  HistoryEvent,
  HistoryResponse,
  HistoryStats,
  SensorMeta,
} from "../api/types";
import type { HistoryState, Range } from "../lib/history";
import {
  DEFAULT_SPAN,
  MIN_SPAN,
  STARTER_CHANNELS,
  VIEW,
  clampSpan,
  fromDoc,
  mergeCatalog,
  rangeEndingNow,
  toDoc,
} from "../lib/history";
import { suggestChannels } from "../lib/starter";
import { useLayoutDoc } from "./useLayoutDoc";

export type { LayoutStatus, SaveStatus } from "./useLayoutDoc";

const INITIAL: HistoryState = { channels: [], interval: 1, span: DEFAULT_SPAN };

/** How many points to ask for.
 *
 * 4,000 is not arbitrary: it is just above the 3,600 samples an hour of
 * full-resolution history holds, and the backend's tier picker drops to the
 * next coarser tier rather than striding whenever the finest one would exceed
 * the budget. At 2,000 the default one-hour view silently came back as 10s
 * averages — a defensible answer, but not the one a post-mortem of the last
 * hour wants. Above this the budget stops buying anything: a 1,600px chart
 * cannot draw more than a few thousand columns, and the CSV export is where
 * full resolution over a long range actually lives. */
const MAX_POINTS = 4000;

export type FetchStatus = "idle" | "loading" | "ready" | "failed";

/** The post-mortem view's state: which channels, what range, and the answer.
 *
 * **No WebSocket, on purpose.** Every other route here holds one, and this one
 * would be actively wrong: the subject is a fixed past range, so a live stream
 * could only add a 261-sensor feed to a page that has nothing to do with it —
 * and a chart that redraws under a crosshair somebody is reading is worse than
 * one that does not move. The consequence is that the honest "the backend is
 * back" signal has to come from somewhere else, and it does: a successful
 * range fetch is what retries a layout that could not be loaded or saved.
 *
 * **A second history fetcher, and `useSeries` is left alone.** They overlap
 * only in calling the same endpoint. `useSeries` is a live ring buffer — a
 * fixed short window, mutated in place, extended by every frame off the socket
 * and trimmed at the tail, deliberately hiding `tier` and `stride` because a
 * sparkline has nothing to say about them. This is one immutable answer for an
 * arbitrary range that must surface exactly those fields, alongside the events
 * that fall in it, and must never be extended by anything. Merging them would
 * mean a hook whose every behaviour is behind a flag, which is two
 * implementations sharing a file rather than one implementation.
 */
export function useHistory() {
  /** True only when the server confirmed this view has never been saved. */
  const maySeedRef = useRef(false);

  const { state, setState, status, saveStatus, saveError, retry } = useLayoutDoc<HistoryState>({
    view: VIEW,
    initial: INITIAL,
    fromDoc,
    toDoc,
    onMissing: () => {
      maySeedRef.current = true;
      return null;
    },
  });

  const [range, setRange] = useState<Range>(() => rangeEndingNow(DEFAULT_SPAN));
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [events, setEvents] = useState<HistoryEvent[]>([]);
  const [fetchStatus, setFetchStatus] = useState<FetchStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<HistoryStats | null>(null);
  const [catalog, setCatalog] = useState<SensorMeta[]>([]);
  const [live, setLive] = useState<SensorMeta[]>([]);
  const [recorded, setRecorded] = useState<HistoryCatalogRow[]>([]);

  /** Read by the fetch effect without being a dependency of it: a fetch that
   *  succeeds should rescue a broken layout, not re-run whenever one heals. */
  const healthRef = useRef({ status, saveStatus });
  healthRef.current = { status, saveStatus };

  /** The saved span is adopted once, when the document arrives — never again.
   *  Re-applying it on every render would fight the operator's zoom. */
  const anchoredRef = useRef(false);
  useEffect(() => {
    if (status !== "ready" || anchoredRef.current) return;
    anchoredRef.current = true;
    setRange(rangeEndingNow(state.span));
  }, [status, state.span]);

  /** Move the window, and remember how wide it now is.
   *
   * The width is the part that persists; where it sits is not. Reopening this
   * view on last Tuesday would show nothing about now and give no clue why. */
  const applyRange = useCallback(
    (next: Range) => {
      setRange(next);
      const span = clampSpan(next.to - next.from);
      setState((prev) => (Math.abs(prev.span - span) < 0.5 ? prev : { ...prev, span }));
    },
    [setState],
  );

  const setSpan = useCallback(
    (seconds: number) => applyRange(rangeEndingNow(seconds)),
    [applyRange],
  );

  const keys = useMemo(() => state.channels.map((c) => c.key), [state.channels]);
  const keySignature = keys.join("\u0000");
  const selected = useMemo(() => new Set(keys), [keys]);

  // --- the answer -------------------------------------------------------
  //
  // Readings and events are fetched together and land together. Separately,
  // a slow events query would leave markers from the previous range sitting on
  // a chart of the new one — which is the one mistake a post-mortem view is
  // least allowed to make.
  const requestRef = useRef(0);
  useEffect(() => {
    const wanted = keySignature ? keySignature.split("\u0000") : [];
    const controller = new AbortController();
    const request = ++requestRef.current;
    const current = () => request === requestRef.current;

    setFetchStatus("loading");
    Promise.all([
      wanted.length > 0
        ? fetchHistory(wanted, range.from, range.to, controller.signal, MAX_POINTS)
        : Promise.resolve(null),
      fetchEvents(range.from, range.to, controller.signal),
    ])
      .then(([history, eventPage]) => {
        if (!current()) return;
        setData(history);
        setEvents(eventPage.events);
        setError(null);
        setFetchStatus("ready");
        // A REST call that answered is the honest signal that the backend is
        // there — which is what the other views take from a socket reopening.
        // Only when something is actually broken: retrying a healthy layout on
        // every range change would re-arm the save debounce for nothing.
        const health = healthRef.current;
        if (health.status === "unavailable" || health.saveStatus === "failed") retry();
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || !current()) return;
        setError(err instanceof Error ? err.message : String(err));
        setFetchStatus("failed");
      });

    return () => controller.abort();
  }, [range.from, range.to, keySignature, retry]);

  // --- catalogs ---------------------------------------------------------
  //
  // Fetched once. The picker offers what the *database* holds, enriched from
  // the live catalog; see `mergeCatalog` for why that order and not the other.
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      fetchSensors(true, controller.signal).catch(() => ({ sensors: [] as SensorMeta[] })),
      fetchHistorySensors(controller.signal).catch(() => ({
        sensors: [] as HistoryCatalogRow[],
      })),
      fetchHistoryStats(controller.signal).catch(() => null),
    ])
      .then(([livePage, recordedPage, statsPage]) => {
        if (controller.signal.aborted) return;
        setLive(livePage.sensors);
        setRecorded(recordedPage.sensors);
        setCatalog(mergeCatalog(livePage.sensors, recordedPage.sensors));
        setStats(statsPage);
      })
      .catch(() => {
        /* every leg already has its own catch; nothing to add */
      });
    return () => controller.abort();
  }, [catalogAttempt]);

  const refreshCatalog = useCallback(() => setCatalogAttempt((n) => n + 1), []);

  // A first run should not open on an empty chart. Seeded from the *live*
  // catalog, because the starter heuristic reads `hardware_type` and a current
  // value — "a fan that is actually turning" cannot be asked of a stats row.
  useEffect(() => {
    if (status !== "ready" || !maySeedRef.current || live.length === 0) return;
    maySeedRef.current = false;
    setState((prev) =>
      prev.channels.length > 0
        ? prev
        : {
            ...prev,
            channels: suggestChannels(live)
              .slice(0, STARTER_CHANNELS)
              .map((channel) => ({ key: channel.key, thresholds: null })),
          },
    );
  }, [status, live, setState]);

  // --- channel edits ----------------------------------------------------

  const toggle = useCallback(
    (key: string) => {
      setState((prev) =>
        prev.channels.some((c) => c.key === key)
          ? { ...prev, channels: prev.channels.filter((c) => c.key !== key) }
          : { ...prev, channels: [...prev.channels, { key, thresholds: null }] },
      );
    },
    [setState],
  );

  const remove = useCallback(
    (key: string) => {
      setState((prev) => ({ ...prev, channels: prev.channels.filter((c) => c.key !== key) }));
    },
    [setState],
  );

  const move = useCallback(
    (key: string, delta: number) => {
      setState((prev) => {
        const from = prev.channels.findIndex((c) => c.key === key);
        const to = from + delta;
        if (from < 0 || to < 0 || to >= prev.channels.length) return prev;
        const channels = [...prev.channels];
        const [moved] = channels.splice(from, 1);
        channels.splice(to, 0, moved!);
        return { ...prev, channels };
      });
    },
    [setState],
  );

  const clear = useCallback(() => {
    maySeedRef.current = false;
    setState((prev) => ({ ...prev, channels: [] }));
  }, [setState]);

  const reload = useCallback(() => {
    // A new object with the same numbers is enough: the fetch effect keys on
    // the range values, so this re-runs it without moving the window.
    setRange((prev) => ({ from: prev.from, to: prev.to }));
    refreshCatalog();
  }, [refreshCatalog]);

  /** What the database holds per sensor, for the picker: choosing a channel
   *  for a past range is a question about coverage, not about current value. */
  const recordedByKey = useMemo(
    () => new Map(recorded.map((row) => [row.key, row])),
    [recorded],
  );

  /** The earliest instant any tier still holds, for saying *why* a range is
   *  empty rather than just that it is. */
  const earliest = useMemo(() => {
    const tiers = stats?.tiers;
    if (!tiers) return null;
    const values = Object.values(tiers)
      .map((tier) => tier.from)
      .filter((value): value is number => typeof value === "number");
    return values.length > 0 ? Math.min(...values) : null;
  }, [stats]);

  return {
    channels: state.channels,
    keys,
    selected,
    span: clampSpan(range.to - range.from),
    minSpan: MIN_SPAN,
    range,
    applyRange,
    setSpan,
    data,
    events,
    fetchStatus,
    error,
    stats,
    earliest,
    catalog,
    recordedByKey,
    status,
    saveStatus,
    saveError,
    toggle,
    remove,
    move,
    clear,
    reload,
    retry,
  };
}

export type History = ReturnType<typeof useHistory>;
