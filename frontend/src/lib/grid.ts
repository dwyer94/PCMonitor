/** Grid geometry: placement, collision and gravity.
 *
 * This is the part a drag-and-drop library would normally supply, and taking
 * one was considered and declined. The app has no runtime dependency beyond
 * React; `react-grid-layout` brings its own CSS, its own transform-based
 * positioning and a resize package alongside it, and nothing else here will
 * ever use it — the phone route in step 6 is explicitly *not* a shrunk grid,
 * and `/mini` is a dense list. What is actually needed is one placement rule
 * and two pointer gestures, and the placement rule is the file you are reading.
 *
 * The model is a fixed column count with **upward gravity**: tiles fall to the
 * top of the grid and nothing floats. That is what makes removing a tile close
 * its hole rather than leaving one, and it is the behaviour every grid
 * dashboard has trained people to expect. There is exactly one function that
 * decides where things end up, so a drag, a resize, an add and a remove all
 * settle by the same rules.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Cell extends Rect {
  key: string;
}

export const MIN_W = 2;
export const MIN_H = 3;

/** Column width below which the saved geometry stops meaning anything.
 *
 * At 12 columns this puts the full grid's floor at 1080px. Narrower than that
 * and the layout reflows (see `flow`) rather than being squeezed into
 * unreadable slivers. */
export const MIN_COL_PX = 90;

export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function collides(placed: Cell[], candidate: Cell): boolean {
  for (const other of placed) {
    if (other.key !== candidate.key && overlaps(other, candidate)) return true;
  }
  return false;
}

export function clampRect(rect: Rect, columns: number): Rect {
  const w = Math.max(MIN_W, Math.min(rect.w, columns));
  const h = Math.max(MIN_H, rect.h);
  return {
    w,
    h,
    x: Math.max(0, Math.min(rect.x, columns - w)),
    y: Math.max(0, rect.y),
  };
}

/** Settle a set of tiles into a legal arrangement.
 *
 * One pass, top to bottom: each tile floats up until something stops it, then
 * is pushed down until it fits. Because tiles are processed in reading order,
 * a tile can only ever be blocked by one already placed above it, so a single
 * pass is enough and the result is deterministic.
 *
 * `movingKey` is the tile currently under the pointer. It is not treated
 * specially beyond winning ties: when it lands on the same row as another
 * tile, it is placed first and keeps the position the operator dropped it in,
 * and the tile it displaced settles around it. Without that, dragging a tile
 * onto an occupied row would resolve in favour of whatever was already there
 * and the drag would appear to do nothing.
 */
export function settle<T extends Cell>(
  cells: T[],
  columns: number,
  movingKey: string | null = null,
): T[] {
  const ordered = [...cells].sort((a, b) => {
    if (a.y !== b.y) return a.y - b.y;
    if (a.key === movingKey) return -1;
    if (b.key === movingKey) return 1;
    return a.x - b.x;
  });

  const placed: T[] = [];
  for (const cell of ordered) {
    const rect = clampRect(cell, columns);
    let y = rect.y;
    while (y > 0 && !collides(placed, { ...cell, ...rect, y: y - 1 })) y--;
    while (collides(placed, { ...cell, ...rect, y })) y++;
    placed.push({ ...cell, ...rect, y });
  }
  // Returned in reading order rather than placement order, so settling a
  // layout twice gives back an identical array and not merely an equivalent
  // one. Without it the tile array reshuffles on every pass while the geometry
  // holds still, which is the kind of difference that shows up much later as a
  // save that fires when nothing changed.
  return readingOrder(placed);
}

/** Where a new tile goes: the first gap it fits in, scanning top-left first.
 *
 * Gravity is vertical only, deliberately — a tile must never drift sideways
 * because a neighbour was removed. That means a new tile cannot be dropped at
 * x=0 and left for `settle` to tuck into the gap beside an existing tile; it
 * would simply start a new row and leave the rest of the previous one empty
 * until someone dragged something into it. So placement scans.
 */
export function firstFit(cells: Cell[], w: number, h: number, columns: number): Rect {
  const bottom = cells.reduce((max, c) => Math.max(max, c.y + c.h), 0);
  const width = Math.max(MIN_W, Math.min(w, columns));
  for (let y = 0; y <= bottom; y++) {
    for (let x = 0; x + width <= columns; x++) {
      const candidate = { x, y, w: width, h };
      if (!cells.some((other) => overlaps(other, candidate))) return candidate;
    }
  }
  return { x: 0, y: bottom, w: width, h };
}

/** How many columns actually fit, and whether the saved geometry still holds.
 *
 * Below the point where a column would be narrower than `MIN_COL_PX`, x and y
 * are abandoned and tiles flow in reading order at a clamped width. That is
 * the honest answer for a saved desktop arrangement on a narrow window: the
 * geometry was authored against a wide grid, and pretending a 4-column
 * viewport can honour a tile at x=8 produces neither the saved layout nor a
 * usable one. */
export interface Fit {
  columns: number;
  flow: boolean;
}

export function fitColumns(widthPx: number, saved: number): Fit {
  if (widthPx <= 0) return { columns: saved, flow: false };
  const possible = Math.max(1, Math.floor(widthPx / MIN_COL_PX));
  if (possible >= saved) return { columns: saved, flow: false };
  return { columns: possible, flow: true };
}

/** Reading order — the sequence tiles take in flow mode, and the order the
 *  channel numbers on the tiles count in. Rows first, then columns. */
export function readingOrder<T extends Rect>(cells: T[]): T[] {
  return [...cells].sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Snap a pixel offset to whole cells. */
export function toCells(dx: number, dy: number, colPx: number, rowPx: number) {
  return { dx: Math.round(dx / colPx), dy: Math.round(dy / rowPx) };
}
