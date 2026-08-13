import { useEffect, useRef, useState } from "react";
import { fetchHistory } from "../api/rest";

export interface Series {
  ts: number[];
  /** null means the sensor was absent from that frame. It is kept as null all
   *  the way to the renderer, which breaks the trace rather than drawing a
   *  point at zero — a gap in a chart and a reading of zero are different
   *  claims, and on a fan the second one is an alarm. */
  values: (number | null)[];
}

export interface SeriesStore {
  get(key: string): Series | undefined;
  /** Bumped whenever any buffer changes, so consumers can memoise on it
   *  without deep-comparing arrays that are appended to in place. */
  revision: number;
  seeded: boolean;
  error: string | null;
}

/** Live traces for the sparkline tiles.
 *
 * Seeded from `/api/history` so a tile added now shows the last N minutes
 * immediately instead of drawing itself one pixel at a time, then extended
 * from the WebSocket. Buffers are mutated in place and a revision counter
 * drives re-render; copying a 3600-point array once a second per tile would
 * be pure waste.
 */
export function useSeries(
  keys: string[],
  windowSeconds: number,
  frameTs: number | null,
  values: Record<string, number | null>,
): SeriesStore {
  const buffers = useRef(new Map<string, Series>());
  const [revision, setRevision] = useState(0);
  const [seeded, setSeeded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The separator has to be something a sensor key cannot contain, and a
   *  sensor key is full of spaces: `AMD Ryzen 7 9800X3D|Temperature|Core
   *  (Tctl/Tdie)`. It was a **literal NUL byte** here until step 9 - which
   *  worked perfectly and rendered as a space in every editor, every diff and
   *  every read of this file. Copying what it looked like into a second hook
   *  produced a history request for a sensor called `AMD`. It is an escape
   *  now so that the next person to copy it copies the right thing. */
  const keySignature = keys.slice().sort().join("\u0000");

  // --- seed from history ------------------------------------------------
  useEffect(() => {
    const wanted = keySignature ? keySignature.split("\u0000") : [];
    if (wanted.length === 0) {
      buffers.current.clear();
      setSeeded(true);
      setError(null);
      setRevision((r) => r + 1);
      return;
    }

    const controller = new AbortController();
    setSeeded(false);
    const to = Date.now() / 1000;
    fetchHistory(wanted, to - windowSeconds, to, controller.signal)
      .then((history) => {
        const next = new Map<string, Series>();
        for (const key of wanted) {
          const series = history.series[key];
          next.set(
            key,
            series
              ? { ts: history.ts.slice(), values: series.slice() }
              : { ts: [], values: [] },
          );
        }
        buffers.current = next;
        setError(null);
        setSeeded(true);
        setRevision((r) => r + 1);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        // History being unavailable (it can be switched off entirely, and then
        // /api/history answers 503) is not a reason to show no trace at all —
        // the tile just starts empty and fills from live frames.
        const next = new Map<string, Series>();
        for (const key of wanted) next.set(key, { ts: [], values: [] });
        buffers.current = next;
        setError(err instanceof Error ? err.message : String(err));
        setSeeded(true);
        setRevision((r) => r + 1);
      });

    return () => controller.abort();
  }, [keySignature, windowSeconds]);

  // --- extend from live frames -----------------------------------------
  useEffect(() => {
    if (frameTs === null || buffers.current.size === 0) return;
    const cutoff = frameTs - windowSeconds;
    let changed = false;

    for (const [key, series] of buffers.current) {
      const last = series.ts[series.ts.length - 1];
      // History was fetched up to "now", so the first live frames can overlap
      // what was already seeded. Dropping them keeps the axis monotonic.
      if (last !== undefined && frameTs <= last) continue;

      // A key absent from `values` was absent from the frame. That is recorded
      // as a genuine null, not skipped and not carried forward from the last
      // reading — the gap is the information.
      const value = key in values ? values[key]! : null;
      series.ts.push(frameTs);
      series.values.push(value);
      changed = true;

      let drop = 0;
      while (drop < series.ts.length && series.ts[drop]! < cutoff) drop++;
      if (drop > 0) {
        series.ts.splice(0, drop);
        series.values.splice(0, drop);
      }
    }
    if (changed) setRevision((r) => r + 1);
  }, [frameTs, values, windowSeconds]);

  return {
    get: (key) => buffers.current.get(key),
    revision,
    seeded,
    error,
  };
}
