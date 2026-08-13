import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Fit, Rect } from "../lib/grid";
import { MIN_H, MIN_W, clampRect, fitColumns, settle } from "../lib/grid";
import type { TileConfig } from "../state/useDashboard";

/** The 1px scribed line between tiles. It is the grid gap, and it is also the
 *  difference between the cell pitch and the cell width, so it belongs in one
 *  place rather than being written twice. */
const GAP = 1;

interface Props {
  tiles: TileConfig[];
  columns: number;
  rowHeight: number;
  /** Drag and resize only exist while this is on. A dashboard that lives
   *  fullscreen on a second monitor should not be rearrangeable by a stray
   *  pointer, and an affordance that is always visible is decoration for the
   *  99% of the time nobody is rearranging anything. */
  editing: boolean;
  onCommit: (tiles: TileConfig[], movingKey: string) => void;
  /** Reported upward so the top bar can say why the edit toggle is inert. */
  onFitChange?: (fit: Fit) => void;
  children: (tile: TileConfig, index: number) => ReactNode;
}

interface Gesture {
  kind: "move" | "resize";
  key: string;
  pointerId: number;
  clientX: number;
  clientY: number;
  start: Rect;
  /** Sub-cell remainder, so a dragged tile tracks the pointer exactly while
   *  the layout beneath it reflows in whole cells. */
  offsetX: number;
  offsetY: number;
}

export function Grid({
  tiles,
  columns,
  rowHeight,
  editing,
  onCommit,
  onFitChange,
  children,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const [draft, setDraft] = useState<TileConfig[] | null>(null);

  // --- measurement -----------------------------------------------------
  //
  // Three signals for one number, which is one more than it looks.
  //
  // The measurement decides how many columns fit, so a grid that never learns
  // its own width silently renders the saved geometry at whatever the default
  // is and never reflows. A `ResizeObserver` alone is not enough: its callbacks
  // are delivered as part of the browser's rendering steps, so in a window that
  // is not compositing — a background tab, a headless or undisplayed view — it
  // never fires at all, and neither does `requestAnimationFrame`. Measured
  // directly: zero callbacks over 800ms in a pane that was not on screen, while
  // `getBoundingClientRect` answered correctly throughout.
  //
  // So the authority is a synchronous read after every render, which cannot be
  // deferred and is self-correcting. The observer and the window listener only
  // catch the case that no render accompanies — the container changing size
  // while React has nothing to do.
  const measure = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    const next = element.getBoundingClientRect().width;
    setWidth((prev) => (Math.abs(prev - next) < 0.5 ? prev : next));
  }, []);

  useLayoutEffect(measure);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  const fit = fitColumns(width, columns);
  const effective = fit.columns;
  // Total width is `cols * cellW + (cols - 1) * GAP`, so the pitch a drag has
  // to be divided by is `cellW + GAP` — which falls out as below without ever
  // needing cellW itself.
  const colPitch = effective > 0 ? (width + GAP) / effective : 1;
  const rowPitch = rowHeight + GAP;

  useEffect(() => {
    onFitChange?.(fit);
  }, [fit.columns, fit.flow, onFitChange]); // eslint-disable-line react-hooks/exhaustive-deps

  // A saved arrangement is authored against a wide grid. Below the width where
  // its columns still mean something, x and y are abandoned rather than
  // squeezed: tiles flow in reading order at a clamped width. Dragging is off
  // there too, because a gesture in flow mode would be writing coordinates
  // that the screen it was performed on cannot show.
  const interactive = editing && !fit.flow;
  const shown = draft ?? tiles;

  // --- gestures --------------------------------------------------------
  //
  // The gesture and its draft live in refs, and the matching state exists only
  // so React re-renders. That split is not tidiness — it is correctness.
  //
  // `pointermove` is a *continuous* event, which React is free to process at a
  // lower priority than a discrete one, so a re-render is not guaranteed to
  // have happened between the last move and the `pointerup` that follows it.
  // Reading the draft out of the handler's render closure therefore reads
  // `null` for any gesture whose final moves batched with its release — and the
  // whole drag is silently discarded, most likely on a quick flick, which is
  // exactly the gesture someone repeats harder when it appears not to work.
  // Observed directly: a full down-move-up sequence dispatched in one task
  // committed nothing at all. The refs are written synchronously, so the commit
  // always sees the arrangement the operator actually let go of.
  const gestureRef = useRef<Gesture | null>(null);
  const draftRef = useRef<TileConfig[] | null>(null);

  const setGestureBoth = useCallback((next: Gesture | null) => {
    gestureRef.current = next;
    setGesture(next);
  }, []);

  const setDraftBoth = useCallback((next: TileConfig[] | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const begin = useCallback(
    (kind: Gesture["kind"], tile: TileConfig, event: React.PointerEvent) => {
      if (!interactive || event.button !== 0) return;
      // Anything that is already a control keeps its click. The tile's own
      // tools sit in the header and would otherwise be un-pressable in the one
      // mode where they are most likely to be wanted.
      if (kind === "move" && (event.target as HTMLElement).closest("button, input, .lim")) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      setGestureBoth({
        kind,
        key: tile.key,
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        start: { x: tile.x, y: tile.y, w: tile.w, h: tile.h },
        offsetX: 0,
        offsetY: 0,
      });
    },
    [interactive, setGestureBoth],
  );

  const move = useCallback(
    (event: React.PointerEvent) => {
      const gesture = gestureRef.current;
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      const dxPx = event.clientX - gesture.clientX;
      const dyPx = event.clientY - gesture.clientY;
      const dx = Math.round(dxPx / colPitch);
      const dy = Math.round(dyPx / rowPitch);

      const next: Rect =
        gesture.kind === "move"
          ? { ...gesture.start, x: gesture.start.x + dx, y: gesture.start.y + dy }
          : {
              ...gesture.start,
              w: Math.max(MIN_W, gesture.start.w + dx),
              h: Math.max(MIN_H, gesture.start.h + dy),
            };
      const rect = clampRect(next, effective);

      if (gesture.kind === "move") {
        // The residual: the part of the pointer's travel that the snap did not
        // account for. Applied as a transform so the tile under the pointer
        // sits exactly where the pointer is while the tiles around it reflow in
        // whole cells.
        setGestureBoth({
          ...gesture,
          offsetX: dxPx - (rect.x - gesture.start.x) * colPitch,
          offsetY: dyPx - (rect.y - gesture.start.y) * rowPitch,
        });
      }
      setDraftBoth(
        settle(
          tiles.map((t) => (t.key === gesture.key ? { ...t, ...rect } : t)),
          effective,
          gesture.key,
        ),
      );
    },
    [tiles, colPitch, rowPitch, effective, setGestureBoth, setDraftBoth],
  );

  const end = useCallback(
    (event: React.PointerEvent) => {
      const gesture = gestureRef.current;
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      const draft = draftRef.current;
      if (draft) onCommit(draft, gesture.key);
      setGestureBoth(null);
      setDraftBoth(null);
    },
    [onCommit, setGestureBoth, setDraftBoth],
  );

  const abandon = useCallback(() => {
    // Escape and pointercancel both mean "this gesture did not happen", so the
    // draft is thrown away rather than committed.
    setGestureBoth(null);
    setDraftBoth(null);
  }, [setGestureBoth, setDraftBoth]);

  useEffect(() => {
    if (!gesture) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") abandon();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [gesture, abandon]);

  // --- keyboard --------------------------------------------------------
  // Arrows move, shift+arrows resize. Cheap, and it makes the grid usable
  // without a pointer at all — which also makes it testable without one.
  const onKeyDown = useCallback(
    (tile: TileConfig, event: React.KeyboardEvent) => {
      if (!interactive) return;
      const step: Record<string, [number, number]> = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      };
      const delta = step[event.key];
      if (!delta) return;
      event.preventDefault();
      const [dx, dy] = delta;
      const rect = clampRect(
        event.shiftKey
          ? { ...tile, w: Math.max(MIN_W, tile.w + dx), h: Math.max(MIN_H, tile.h + dy) }
          : { ...tile, x: tile.x + dx, y: tile.y + dy },
        effective,
      );
      onCommit(
        tiles.map((t) => (t.key === tile.key ? { ...t, ...rect } : t)),
        tile.key,
      );
    },
    [interactive, tiles, effective, onCommit],
  );

  return (
    <div
      ref={ref}
      className="grid"
      data-editing={interactive || undefined}
      data-flow={fit.flow || undefined}
      style={
        {
          "--cols": effective,
          "--row-h": `${rowHeight}px`,
        } as React.CSSProperties
      }
    >
      {shown.map((tile, index) => {
        const dragging = gesture?.key === tile.key;
        const moving = dragging && gesture?.kind === "move";
        return (
          <div
            key={tile.key}
            className="cell"
            data-dragging={dragging || undefined}
            tabIndex={interactive ? 0 : -1}
            style={
              {
                // In flow mode the tile keeps its width and height and gives up
                // its position, which is the only part of a saved geometry a
                // narrow grid cannot honour.
                gridColumn: fit.flow
                  ? `span ${Math.min(tile.w, effective)}`
                  : `${tile.x + 1} / span ${tile.w}`,
                gridRow: fit.flow ? `span ${tile.h}` : `${tile.y + 1} / span ${tile.h}`,
                transform: moving
                  ? `translate(${gesture!.offsetX}px, ${gesture!.offsetY}px)`
                  : undefined,
              } as React.CSSProperties
            }
            onPointerDown={(event) => begin("move", tile, event)}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={abandon}
            onKeyDown={(event) => onKeyDown(tile, event)}
          >
            {children(tile, index)}
            {interactive && (
              <span
                className="cell-grip"
                title="drag to resize"
                aria-hidden="true"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  begin("resize", tile, event);
                }}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={abandon}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
