import type { LayoutDoc } from "../api/types";
import type { Thresholds } from "./thresholds";

/** One entry in a stacked view. A key, an order, and the limits that colour it.
 *
 * No rectangle: neither `/m` nor `/mini` has a grid. See the codec below for
 * how that survives a wire format which does. */
export interface Channel {
  key: string;
  /** null means "whatever this sensor type defaults to", distinct from an
   *  explicit {null, null} meaning colour was turned off on this row. Neither
   *  stacked view offers an editor for these, but they must not flatten a
   *  distinction the file can express: `data/layouts.json` is documented as
   *  hand-editable, and a view that silently rewrote a hand-set limit on its
   *  next save would be worse than one that never touched them. */
  thresholds: Thresholds | null;
}

export interface StackState {
  channels: Channel[];
  /** Seconds between frames asked for. Quantises up to a multiple of the
   *  backend's poll interval. */
  interval: number;
}

export type LayoutBody = Omit<LayoutDoc, "name" | "created_ts" | "updated_ts">;

// --- wire <-> state ------------------------------------------------------
//
// The layout document has a grid in it — `columns`, and `x/y/w/h` per tile —
// because the dashboard needs one. A stacked view does not, and the brief is
// explicit that `/m` is not a shrunk grid and `/mini` is a dense readout.
//
// Rather than add a field to the wire format for views with no geometry, a
// stack is encoded *as* a grid one column wide: `columns: 1`, every tile at
// `x: 0, w: 1, h: 1`, and `y` carrying position in the list. That is not a
// trick — a single column is literally what these layouts are — and it means
// their documents validate through exactly the same server-side rules as the
// dashboard's, with no schema change and no second code path to keep in step.
//
// **Two views share this codec rather than owning one each**, for the reason
// `useLayoutDoc` and `lib/starter.ts` are shared: `/m` and `/mini` are never
// looked at side by side, so a divergence here — an order read back wrong on
// one of them, a hand-set limit flattened on the other — would go unnoticed
// for months. Everything genuinely per-view is a constant passed in, and the
// list of those is short on purpose: a default rate, and how many channels a
// first run gets.
//
// The one thing to be careful of is reading `y` back as *order* rather than as
// a coordinate, which is why `fromDoc` sorts rather than trusting array order:
// the file is hand-editable, and somebody renumbering rows by hand should get
// the order they wrote, not the order they happened to type it in.

export function stackFromDoc(doc: LayoutDoc, defaultInterval: number): StackState {
  const channels = [...doc.tiles]
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((tile) => ({ key: tile.key, thresholds: tile.thresholds }));
  return { channels, interval: doc.interval || defaultInterval };
}

export function stackToDoc(state: StackState): LayoutBody {
  return {
    columns: 1,
    row_height: 40,
    // Carried because the document has the field; neither stacked view draws a
    // sparkline and neither reads it back.
    window_seconds: 900,
    interval: state.interval,
    tiles: state.channels.map((channel, index) => ({
      key: channel.key,
      mode: "readout" as const,
      x: 0,
      y: index,
      w: 1,
      h: 1,
      thresholds: channel.thresholds,
    })),
  };
}

/** Move one row up or down, out of bounds being a no-op rather than a wrap.
 *
 * Pure, and separate from the hooks, because order is the only arrangement
 * these views have and an off-by-one here silently reorders someone's
 * channels — the same class of failure `settle` has its own test file for. */
export function moveChannel(channels: Channel[], key: string, delta: number): Channel[] {
  const from = channels.findIndex((c) => c.key === key);
  if (from < 0) return channels;
  const to = from + delta;
  if (to < 0 || to >= channels.length) return channels;
  const next = [...channels];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}
