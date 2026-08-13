import { useCallback, useMemo, useRef } from "react";
import type { LayoutDoc, LayoutTile, SensorMeta } from "../api/types";
import type { Cell } from "../lib/grid";
import { MIN_H, MIN_W, firstFit, readingOrder, settle } from "../lib/grid";
import { suggestChannels } from "../lib/starter";
import type { Thresholds } from "../lib/thresholds";
import { NO_THRESHOLDS } from "../lib/thresholds";
import type { LayoutBody } from "./useLayoutDoc";
import { useLayoutDoc } from "./useLayoutDoc";

export type TileMode = "readout" | "sparkline";

export interface TileConfig extends Cell {
  key: string;
  mode: TileMode;
  /** null means "whatever the sensor type's default is". Stored distinctly
   *  from an explicit {null,null} so a user who deliberately turned colour off
   *  on a temperature tile does not get it silently handed back. */
  thresholds: Thresholds | null;
}

export interface DashboardState {
  tiles: TileConfig[];
  /** The unit x and w are counted in. Persisted rather than assumed: it is the
   *  denominator of every saved rectangle. */
  columns: number;
  rowHeight: number;
  /** Trailing window the sparklines cover, in seconds. */
  windowSeconds: number;
  /** Seconds between frames we ask the backend for. Quantises up to a
   *  multiple of the poll interval on the server side. */
  interval: number;
}

// Re-exported: these were defined here in step 5 and are part of this hook's
// public shape as far as StatusBanner and TopBar are concerned. They moved to
// `useLayoutDoc` when the phone route needed the same three answers.
export type { LayoutStatus, SaveStatus } from "./useLayoutDoc";

/** The step-4 browser-local layout. Read exactly once, to migrate it, and
 *  never written again — but never deleted either. Until the first PUT lands
 *  it is the only copy of a dashboard someone arranged by hand. */
const LEGACY_KEY = "pcmonitor.dashboard.v1";
const MIGRATED_KEY = "pcmonitor.dashboard.migrated.v1";

const VIEW = "dashboard";
const COLUMNS = 12;
const ROW_HEIGHT = 40;

/** A trend needs room; a number does not.
 *
 * Both dimensions, and the height matters as much as the width. The tile's
 * fixed furniture — header, sensor name, the big readout, the footer — costs
 * about 112px, so a four-row tile leaves the chart around 35px and it collides
 * with its own minimum height. Five rows is the first size at which a trend
 * tile is a trend tile rather than a readout with a smear under it. */
const READOUT_W = 3;
const READOUT_H = 4;
const SPARK_W = 6;
const SPARK_H = 5;

const INITIAL: DashboardState = {
  tiles: [],
  columns: COLUMNS,
  rowHeight: ROW_HEIGHT,
  windowSeconds: 900,
  interval: 1,
};

export const WINDOW_CHOICES = [300, 900, 3600] as const;
export const INTERVAL_CHOICES = [1, 2, 5] as const;

// --- wire <-> state ------------------------------------------------------

function fromDoc(doc: LayoutDoc): DashboardState {
  const columns = doc.columns || COLUMNS;
  return {
    columns,
    rowHeight: doc.row_height || ROW_HEIGHT,
    windowSeconds: doc.window_seconds,
    interval: doc.interval,
    tiles: settle(
      doc.tiles.map((t) => ({
        key: t.key,
        mode: t.mode,
        x: t.x,
        y: t.y,
        w: t.w,
        h: t.h,
        thresholds: t.thresholds,
      })),
      columns,
    ),
  };
}

function toDoc(state: DashboardState): LayoutBody {
  return {
    columns: state.columns,
    row_height: state.rowHeight,
    window_seconds: state.windowSeconds,
    interval: state.interval,
    tiles: readingOrder(state.tiles).map(
      (t): LayoutTile => ({
        key: t.key,
        mode: t.mode,
        x: t.x,
        y: t.y,
        w: t.w,
        h: t.h,
        thresholds: t.thresholds,
      }),
    ),
  };
}

// --- migration -----------------------------------------------------------

interface LegacyTile {
  key: string;
  mode: TileMode;
  thresholds: Thresholds | null;
}

/** Read the step-4 localStorage layout, if there is one to read.
 *
 * Returns null both when there is nothing stored and when what is stored is
 * unreadable — in either case there is no layout to preserve, which is a
 * different situation from "the backend did not answer" and must not be
 * confused with it. */
function readLegacy(): DashboardState | null {
  try {
    if (localStorage.getItem(MIGRATED_KEY)) return null;
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { tiles?: LegacyTile[]; windowSeconds?: number; interval?: number };
    if (!Array.isArray(parsed.tiles) || parsed.tiles.length === 0) return null;
    const tiles = parsed.tiles.filter(
      (t): t is LegacyTile => typeof t?.key === "string" && t.key.length > 0,
    );
    if (tiles.length === 0) return null;
    return {
      ...INITIAL,
      windowSeconds: typeof parsed.windowSeconds === "number" ? parsed.windowSeconds : 900,
      interval: typeof parsed.interval === "number" ? parsed.interval : 1,
      // Tile *order* was the whole layout in step 4, and a sparkline spanning
      // two of the old auto-fill columns was the only sizing that existed. Both
      // are preserved: the sequence becomes reading order, and a sparkline
      // stays the wider tile.
      tiles: packInOrder(
        tiles.map((t) => ({
          key: t.key,
          mode: t.mode === "sparkline" ? "sparkline" : "readout",
          thresholds: t.thresholds ?? null,
        })),
        COLUMNS,
      ),
    };
  } catch {
    return null;
  }
}

/** Lay tiles out left to right, wrapping at the grid edge.
 *
 * `settle` only ever moves tiles vertically — gravity has no horizontal
 * component — so an initial arrangement has to choose its own columns. */
function packInOrder(
  tiles: Array<{ key: string; mode: TileMode; thresholds: Thresholds | null }>,
  columns: number,
): TileConfig[] {
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  const placed: TileConfig[] = [];
  for (const tile of tiles) {
    const spark = tile.mode === "sparkline";
    const w = spark ? SPARK_W : READOUT_W;
    const h = spark ? SPARK_H : READOUT_H;
    if (x + w > columns) {
      x = 0;
      // By the tallest tile in the row just finished, not by a fixed step:
      // trend and readout tiles are different heights, and a fixed step would
      // lay the next row on top of the last one and leave `settle` to sort out
      // an overlap that never needed to exist.
      y += rowHeight;
      rowHeight = 0;
    }
    placed.push({ ...tile, x, y, w, h });
    rowHeight = Math.max(rowHeight, h);
    x += w;
  }
  return settle(placed, columns);
}

/** The first-run dashboard: the shared starter channels, laid out on the grid.
 *
 * The *choice* of sensors lives in `lib/starter.ts` because `/m` starts from
 * the same list; what belongs here is only the arrangement, which is this
 * view's business and no other's. */
export function suggestTiles(catalog: SensorMeta[], columns = COLUMNS): TileConfig[] {
  return packInOrder(
    suggestChannels(catalog).map((channel) => ({ ...channel, thresholds: null })),
    columns,
  );
}

/** Dashboard configuration, owned by the backend.
 *
 * The one rule that shapes everything below: **a layout is only written when
 * one was successfully read, migrated or derived.** A failed GET is not an
 * empty dashboard. If it were, a backend that was briefly unreachable at load
 * would be handed a starter set the moment the socket came back, on top of a
 * perfectly good saved layout. So `unavailable` is a state the UI shows and
 * never writes from.
 */
export function useDashboard() {
  /** True only when the server has confirmed this view was never saved *and*
   *  there was nothing in localStorage to migrate. Seeding is not "the tile
   *  list is empty" — an operator who cleared every tile on purpose gets a
   *  saved document with no tiles in it, and re-deriving a starter set over
   *  that would be the same bug as deriving one over a failed load. */
  const maySeedRef = useRef(false);
  /** Whether the step-4 localStorage document is still the only copy. */
  const migratedRef = useRef(false);

  const { state, setState, status, saveStatus, saveError, retry } = useLayoutDoc<DashboardState>({
    view: VIEW,
    initial: INITIAL,
    fromDoc,
    toDoc,
    onMissing: () => {
      const legacy = readLegacy();
      if (legacy) {
        migratedRef.current = true;
        return legacy;
      }
      maySeedRef.current = true;
      return null;
    },
    onSaved: () => {
      if (!migratedRef.current) return;
      // Only now. Before the layout is safely on the server, the localStorage
      // copy is still the only one there is.
      try {
        localStorage.setItem(MIGRATED_KEY, new Date().toISOString());
      } catch {
        /* private browsing; the layout is saved either way */
      }
      migratedRef.current = false;
    },
  });

  // --- mutation --------------------------------------------------------

  const apply = useCallback(
    (mutate: (prev: DashboardState) => TileConfig[], movingKey: string | null = null) => {
      setState((prev) => ({ ...prev, tiles: settle(mutate(prev), prev.columns, movingKey) }));
    },
    [],
  );

  const seedFrom = useCallback(
    (catalog: SensorMeta[]) => {
      if (status !== "ready" || !maySeedRef.current || catalog.length === 0) return;
      maySeedRef.current = false;
      setState((prev) =>
        prev.tiles.length > 0 ? prev : { ...prev, tiles: suggestTiles(catalog, prev.columns) },
      );
    },
    [status, setState],
  );

  const addTile = useCallback(
    (key: string) => {
      apply((prev) => {
        if (prev.tiles.some((t) => t.key === key)) return prev.tiles;
        const rect = firstFit(prev.tiles, READOUT_W, READOUT_H, prev.columns);
        return [...prev.tiles, { key, mode: "readout" as const, thresholds: null, ...rect }];
      });
    },
    [apply],
  );

  const removeTile = useCallback(
    (key: string) => {
      // Gravity closes the hole. That is the whole reason the grid has it.
      apply((prev) => prev.tiles.filter((t) => t.key !== key));
    },
    [apply],
  );

  const toggleTile = useCallback(
    (key: string) => {
      apply((prev) => {
        if (prev.tiles.some((t) => t.key === key)) return prev.tiles.filter((t) => t.key !== key);
        const rect = firstFit(prev.tiles, READOUT_W, READOUT_H, prev.columns);
        return [...prev.tiles, { key, mode: "readout" as const, thresholds: null, ...rect }];
      });
    },
    [apply],
  );

  const setMode = useCallback(
    (key: string, mode: TileMode) => {
      apply(
        (prev) =>
          prev.tiles.map((t) =>
            t.key === key
              ? {
                  ...t,
                  mode,
                  // Grow a tile that is becoming a trend: a chart three columns
                  // wide is a smear, and one four rows tall has no room left
                  // under the readout. Do not shrink it going the other way —
                  // a large readout may be exactly what was wanted.
                  w: mode === "sparkline" ? Math.max(t.w, SPARK_W) : t.w,
                  h: mode === "sparkline" ? Math.max(t.h, SPARK_H) : t.h,
                }
              : t,
          ),
        key,
      );
    },
    [apply],
  );

  const setThresholds = useCallback((key: string, thresholds: Thresholds | null) => {
    setState((prev) => ({
      ...prev,
      tiles: prev.tiles.map((t) => (t.key === key ? { ...t, thresholds } : t)),
    }));
  }, []);

  /** Commit a whole arrangement — what a finished drag or resize produces. */
  const setTiles = useCallback((tiles: TileConfig[], movingKey: string | null = null) => {
    setState((prev) => ({ ...prev, tiles: settle(tiles, prev.columns, movingKey) }));
  }, []);

  /** Nudge one tile, for the keyboard path. */
  const moveTile = useCallback(
    (key: string, dx: number, dy: number) => {
      apply(
        (prev) =>
          prev.tiles.map((t) => (t.key === key ? { ...t, x: t.x + dx, y: Math.max(0, t.y + dy) } : t)),
        key,
      );
    },
    [apply],
  );

  const resizeTile = useCallback(
    (key: string, dw: number, dh: number) => {
      apply(
        (prev) =>
          prev.tiles.map((t) =>
            t.key === key
              ? { ...t, w: Math.max(MIN_W, t.w + dw), h: Math.max(MIN_H, t.h + dh) }
              : t,
          ),
        key,
      );
    },
    [apply],
  );

  const clearTiles = useCallback(() => {
    // Clearing on purpose must not be undone by the starter set on the next
    // snapshot. An empty dashboard someone chose stays empty.
    maySeedRef.current = false;
    setState((prev) => ({ ...prev, tiles: [] }));
  }, [setState]);

  const setWindowSeconds = useCallback((windowSeconds: number) => {
    setState((prev) => ({ ...prev, windowSeconds }));
  }, []);

  const setInterval = useCallback((interval: number) => {
    setState((prev) => ({ ...prev, interval }));
  }, []);

  const ordered = useMemo(() => readingOrder(state.tiles), [state.tiles]);
  const selectedKeys = useMemo(() => ordered.map((t) => t.key), [ordered]);
  const selected = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const sparklineKeys = useMemo(
    () => ordered.filter((t) => t.mode === "sparkline").map((t) => t.key),
    [ordered],
  );

  return {
    ...state,
    tiles: ordered,
    status,
    saveStatus,
    saveError,
    selected,
    selectedKeys,
    sparklineKeys,
    seedFrom,
    addTile,
    removeTile,
    toggleTile,
    setMode,
    setThresholds,
    setTiles,
    retry,
    moveTile,
    resizeTile,
    clearTiles,
    setWindowSeconds,
    setInterval,
  };
}

export type Dashboard = ReturnType<typeof useDashboard>;

export { NO_THRESHOLDS };
