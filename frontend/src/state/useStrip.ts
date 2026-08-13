import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchHistory } from "../api/rest";
import type { HistoryResponse, SensorMeta } from "../api/types";
import type { Bucket, StripChannel } from "../lib/strip";
import {
  STRIP_BUCKET_SECONDS,
  STRIP_WINDOW_SECONDS,
  addSample,
  bucketSeries,
  stripChannels,
  trimBuckets,
} from "../lib/strip";

export interface StripSeries {
  ts: number[];
  values: (number | null)[];
}

export interface StripStore {
  channels: StripChannel[];
  /** The subscribed key set, stable by identity so the caller can put it in a
   *  dependency array without resubscribing on every catalog refresh. */
  keys: string[];
  get(key: string): StripSeries | undefined;
  /** Bumped when the ring changes shape — a reseed, or a bucket opening. Not
   *  bumped by every frame: the open bucket's mean is refined in place a second
   *  at a time and nothing on screen can show the difference. */
  revision: number;
  /** The right edge of the axis, and it is **wall clock rather than the last
   *  frame**. That is the difference between a chart that freezes when the feed
   *  dies and one that keeps scrolling while nothing new arrives — the second
   *  draws the outage as a widening blank at the right edge, which is the
   *  honest picture and the one worth having on screen. */
  now: number;
  seeded: boolean;
  error: string | null;
}

/** How often the axis advances. At a 60-minute window across a typical screen
 *  a second of time is under half a pixel, so this is already finer than the
 *  chart can draw; it exists to stop the redraw running at the poll rate. */
const TICK_MS = 2000;

/** Enough to reach the 10-second tier and not enough to reach the 1-second one.
 *
 * An hour is 3,600 one-second rows and 360 ten-second ones, and `_pick_tier`
 * steps down a whole tier rather than striding — so any budget between those
 * two numbers gets the tier this chart actually wants, already averaged by the
 * backend rather than sampled. */
const SEED_MAX_POINTS = 600;

/** Generous, because the range it is spent on is about a minute long. Its only
 *  job is to be large enough that `_pick_tier` reaches the 1-second tier. */
const TAIL_MAX_POINTS = 4000;

/** The hour, in two requests, and the second one is not an optimisation.
 *
 * **A downsampled tier lags real time by its maintenance interval.** Measured
 * on this machine: the newest row in the 10s tier is between 40 and 66 seconds
 * old, sawtoothing as the 60-second maintenance pass flushes it, while the 1s
 * tier is a second behind. So a ring seeded from the coarse tier alone starts
 * with a hole up to a minute wide between the last row it was given and the
 * first live frame that arrives — and that hole draws as a break in every one
 * of the twenty-two traces at once, which is the shape of the machine not
 * having been recorded. It was recorded. The data is one tier down.
 *
 * Hence a second, tiny request for exactly the interval the first one could not
 * reach. It is skipped when there is nothing to fetch, and when it fails the
 * chart is no worse off than the single-request version was. If the newest row
 * is old because the backend really was down, this asks for that interval, gets
 * nothing back, and the break stays — which is then the truth.
 */
async function seed(
  keys: string[],
  to: number,
  signal: AbortSignal,
): Promise<HistoryResponse[]> {
  const bulk = await fetchHistory(keys, to - STRIP_WINDOW_SECONDS, to, signal, SEED_MAX_POINTS);
  const newest = bulk.ts[bulk.ts.length - 1];
  if (newest === undefined || to - newest <= STRIP_BUCKET_SECONDS) return [bulk];
  try {
    return [bulk, await fetchHistory(keys, newest, to, signal, TAIL_MAX_POINTS)];
  } catch {
    // The bulk of the hour is worth drawing without its last minute.
    return [bulk];
  }
}

/** The strip's 60-minute bucket ring: seeded from history, extended live.
 *
 * **Not `useSeries`, and for the same kind of reason `useHistory` is not.**
 * `useSeries` is a 1 Hz buffer over a short window feeding one sparkline per
 * tile; this is a decimated ring over a fixed hour feeding one chart with every
 * thermal sensor on it. They share `/api/history` and nothing else: the point
 * of this one is the bucketing (see `lib/strip.ts` for why the seam between
 * seed and tail would otherwise shatter the traces), and the point of that one
 * is that it does not decimate. A single hook covering both would be one
 * behaviour behind a flag at every step, which is two implementations sharing a
 * file.
 */
export function useStrip(
  catalog: SensorMeta[],
  frameTs: number | null,
  values: Record<string, number | null>,
  /** Socket generation. A reopened socket is the one honest signal that the
   *  backend is there, and it is what seeds the ring — before it there is
   *  nothing to extend the ring with, and a fetch would only be asking a
   *  backend we have no reason to believe is answering. */
  epoch: number,
): StripStore {
  const buffers = useRef(new Map<string, Bucket[]>());
  const [revision, setRevision] = useState(0);
  const [seeded, setSeeded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);

  const channels = useMemo(() => stripChannels(catalog), [catalog]);

  /** Identity for the key set, so a snapshot that brings back the same sensors
   *  in fresh objects does not reseed an hour of history — and one arrives on
   *  every poll while the picker is open.
   *
   * **The separator is a NUL and it has to be something a sensor key cannot
   * contain.** A sensor key is `hardware | sensor_type | sensor` and every part
   * of it is full of spaces: `AMD Ryzen 7 9800X3D|Temperature|Core
   * (Tctl/Tdie)`. Written as an escape rather than as the literal byte
   * `useSeries` uses, because the literal renders as a space in every editor
   * and every diff — which is exactly how the first version of this file came
   * to split on one and ask the backend for a sensor called `AMD`. */
  const keySignature = channels.map((c) => c.key).join("\u0000");
  // Deliberately keyed on the signature while returning the array: parsing the
  // string back is what went wrong, and there is no reason to do it at all.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const keys = useMemo(() => channels.map((c) => c.key), [keySignature]);

  // --- the axis ---------------------------------------------------------
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() / 1000), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  // --- seed from history ------------------------------------------------
  useEffect(() => {
    if (epoch === 0 || keys.length === 0) return;
    const controller = new AbortController();
    const to = Date.now() / 1000;
    seed(keys, to, controller.signal)
      .then((responses) => {
        const next = new Map<string, Bucket[]>();
        for (const key of keys) {
          const buckets: Bucket[] = [];
          for (const history of responses) {
            const series = history.series[key];
            if (!series) continue;
            // Through the same fold as a live frame, deliberately. The tier's
            // own bucket is 10s and so is ours, but they are not aligned to the
            // same boundaries and nothing guarantees they ever will be — going
            // through `addSample` means the grid is ours throughout rather than
            // ours in one part and the database's in another.
            for (let i = 0; i < history.ts.length; i++) {
              addSample(buckets, history.ts[i]!, series[i] ?? null, STRIP_BUCKET_SECONDS);
            }
          }
          next.set(key, buckets);
        }
        buffers.current = next;
        setError(null);
        setSeeded(true);
        setRevision((r) => r + 1);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        // History can be switched off entirely, and then this endpoint answers
        // 503. That is not a reason to show no strip: the ring starts empty and
        // fills from live frames, reaching a full hour after an hour. The
        // message is kept so the chart can say the past is missing rather than
        // implying nothing happened before now.
        const next = new Map<string, Bucket[]>();
        for (const key of keys) next.set(key, []);
        buffers.current = next;
        setError(err instanceof Error ? err.message : String(err));
        setSeeded(true);
        setRevision((r) => r + 1);
      });
    return () => controller.abort();
  }, [keys, epoch]);

  // --- extend from live frames -----------------------------------------
  useEffect(() => {
    if (frameTs === null || buffers.current.size === 0) return;
    const cutoff = frameTs - STRIP_WINDOW_SECONDS;
    let opened = false;

    for (const [key, buckets] of buffers.current) {
      const before = buckets.length;
      // Absent from `values` means absent from the frame, and it is recorded as
      // such rather than skipped. A subscription that has not yet widened to
      // include this key looks identical from here, which is why the caller
      // widens it in the same render the channels are derived in.
      addSample(buckets, frameTs, key in values ? values[key]! : null, STRIP_BUCKET_SECONDS);
      if (buckets.length !== before) opened = true;
      trimBuckets(buckets, cutoff);
    }
    // Only when a bucket opened or closed. Every other frame refines the mean
    // of the newest bucket in place, which moves the last point of a trace by
    // a fraction of a pixel — the axis tick will pick it up.
    if (opened) setRevision((r) => r + 1);
  }, [frameTs, values]);

  // Stable by identity, and it has to be: the chart memoises every path on it,
  // and a fresh closure once a second would rebuild all of them once a second.
  // Reading through a ref rather than closing over state is what makes that
  // safe — the buffers are mutated in place and `revision` is what says so.
  const get = useCallback((key: string): StripSeries | undefined => {
    const buckets = buffers.current.get(key);
    return buckets ? bucketSeries(buckets) : undefined;
  }, []);

  return {
    channels,
    keys,
    get,
    revision,
    now,
    seeded,
    error,
  };
}
