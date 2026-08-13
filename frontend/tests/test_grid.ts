/** Grid placement tests.
 *
 * Run directly, no test framework — Node 25 strips the types itself:
 *
 *     cd frontend && node tests/test_grid.ts
 *
 * `settle` is the only pure logic in this frontend that is easy to get subtly
 * wrong and hard to see wrong. A packing bug does not throw; it quietly
 * rearranges someone's dashboard, and the report comes back as "the tiles
 * moved on their own". The properties below are the ones that would have to
 * hold for that never to be true.
 */

import {
  MIN_H,
  MIN_W,
  clampRect,
  firstFit,
  fitColumns,
  overlaps,
  readingOrder,
  settle,
} from "../src/lib/grid.ts";

type Cell = { key: string; x: number; y: number; w: number; h: number };

const cell = (key: string, x: number, y: number, w = 3, h = 4): Cell => ({ key, x, y, w, h });

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function noOverlaps(cells: Cell[]): void {
  for (let i = 0; i < cells.length; i++) {
    for (let j = i + 1; j < cells.length; j++) {
      assert(
        !overlaps(cells[i]!, cells[j]!),
        `${cells[i]!.key} and ${cells[j]!.key} overlap: ` +
          `${JSON.stringify(cells[i])} / ${JSON.stringify(cells[j])}`,
      );
    }
  }
}

function at(cells: Cell[], key: string): Cell {
  const found = cells.find((c) => c.key === key);
  assert(found, `no tile named ${key}`);
  return found;
}

// -------------------------------------------------------------------------

const tests: Record<string, () => void> = {
  test_settle_never_leaves_an_overlap() {
    // Every rectangle in one column, all claiming row 0.
    const cells = Array.from({ length: 8 }, (_, i) => cell(`t${i}`, 0, 0, 4, 3));
    noOverlaps(settle(cells, 12));
  },

  test_gravity_closes_the_hole_a_removed_tile_leaves() {
    // This is the whole reason the grid has gravity: clicking × on a tile in
    // the middle must not leave a permanent gap where it was.
    const cells = [cell("a", 0, 0), cell("b", 0, 4), cell("c", 0, 8)];
    const after = settle(cells.filter((c) => c.key !== "b"), 12);
    assert(at(after, "c").y === 4, `c should have fallen to row 4, got ${at(after, "c").y}`);
  },

  test_tiles_do_not_move_sideways_to_fill_a_gap() {
    // Gravity is vertical only. A tile drifting into a different column
    // because a neighbour was removed would be the grid rearranging itself.
    const cells = [cell("a", 0, 0), cell("b", 6, 0)];
    const after = settle(cells.filter((c) => c.key !== "a"), 12);
    assert(at(after, "b").x === 6, `b moved from column 6 to ${at(after, "b").x}`);
  },

  test_the_dragged_tile_wins_the_row_it_was_dropped_on() {
    // Without the tie-break, dropping onto an occupied row resolves in favour
    // of whatever was already there and the drag appears to do nothing.
    const cells = [cell("resident", 0, 0, 6, 4), cell("dragged", 0, 0, 6, 4)];
    const after = settle(cells, 12, "dragged");
    assert(at(after, "dragged").y === 0, `dragged landed at row ${at(after, "dragged").y}`);
    assert(at(after, "resident").y === 4, `resident should have been displaced`);
    noOverlaps(after);
  },

  test_dragging_down_past_a_neighbour_swaps_them() {
    const cells = [cell("a", 0, 0, 12, 4), cell("b", 0, 4, 12, 4)];
    // "a" dragged below "b".
    const dragged = cells.map((c) => (c.key === "a" ? { ...c, y: 5 } : c));
    const after = settle(dragged, 12, "a");
    assert(at(after, "b").y === 0, `b should have risen to 0, got ${at(after, "b").y}`);
    assert(at(after, "a").y === 4, `a should have settled to 4, got ${at(after, "a").y}`);
  },

  test_settle_is_idempotent() {
    // Running it twice must not keep moving things — a layout is settled and
    // then saved, and re-settling it on load must give back what was saved.
    const cells = [cell("a", 0, 3, 6, 4), cell("b", 3, 1, 6, 4), cell("c", 9, 7, 3, 5)];
    const once = settle(cells, 12);
    const twice = settle(once, 12);
    assert(
      JSON.stringify(once) === JSON.stringify(twice),
      `settle moved things on a second pass:\n${JSON.stringify(once)}\n${JSON.stringify(twice)}`,
    );
  },

  test_a_saved_layout_survives_a_reload_unchanged() {
    // The round trip that matters: arrange, save, reload, settle. If this
    // moved anything, every reload would nudge the dashboard.
    const arranged = settle(
      [cell("cpu", 0, 0, 6, 4), cell("gpu", 6, 0, 6, 4), cell("fan", 0, 4, 3, 4)],
      12,
    );
    const reloaded = settle(readingOrder(arranged), 12);
    assert(
      JSON.stringify(readingOrder(arranged)) === JSON.stringify(reloaded),
      "a saved layout came back different",
    );
  },

  test_clamp_keeps_rectangles_on_the_grid() {
    const wide = clampRect({ x: 0, y: 0, w: 99, h: 4 }, 12);
    assert(wide.w === 12, `width should clamp to the grid, got ${wide.w}`);
    const pushed = clampRect({ x: 11, y: 0, w: 6, h: 4 }, 12);
    assert(pushed.x + pushed.w <= 12, `${pushed.x} + ${pushed.w} runs off a 12-column grid`);
    const tiny = clampRect({ x: 0, y: -5, w: 1, h: 1 }, 12);
    assert(tiny.w === MIN_W && tiny.h === MIN_H, "a tile shrank below the legible minimum");
    assert(tiny.y === 0, "a tile was placed above the top of the grid");
  },

  test_a_new_tile_takes_the_gap_beside_an_existing_one() {
    // Gravity is vertical only, so a new tile dropped at x=0 would start a new
    // row and leave half of the previous one empty. Placement has to scan.
    const cells = [cell("a", 0, 0, 6, 4)];
    const rect = firstFit(cells, 6, 4, 12);
    assert(rect.x === 6 && rect.y === 0, `new tile landed at ${rect.x},${rect.y} instead of 6,0`);
    noOverlaps(settle([...cells, { key: "new", ...rect }], 12));
  },

  test_a_new_tile_starts_a_row_when_nothing_fits_beside_it() {
    const cells = [cell("a", 0, 0, 12, 4)];
    const rect = firstFit(cells, 6, 4, 12);
    assert(rect.y === 4, `new tile landed at row ${rect.y} on a full row`);
    noOverlaps(settle([...cells, { key: "new", ...rect }], 12));
  },

  test_a_new_tile_never_lands_on_an_existing_one() {
    // An awkward arrangement with gaps of several shapes.
    const cells = [cell("a", 0, 0, 6, 4), cell("b", 6, 0, 6, 9), cell("c", 0, 4, 4, 5)];
    const rect = firstFit(cells, 3, 4, 12);
    noOverlaps([...cells, { key: "new", ...rect }]);
    assert(rect.x + rect.w <= 12, `new tile runs off the grid at ${rect.x}+${rect.w}`);
  },

  test_narrow_windows_fall_back_to_flow() {
    assert(fitColumns(1920, 12).flow === false, "a 1920px window should honour 12 columns");
    assert(fitColumns(1920, 12).columns === 12, "a wide window should not lose columns");
    const narrow = fitColumns(400, 12);
    assert(narrow.flow === true, "a 400px window should give up the saved geometry");
    assert(narrow.columns === 4, `400px / 90px should be 4 columns, got ${narrow.columns}`);
    // Zero width happens for one frame before the ResizeObserver fires. It must
    // not report flow, or the grid flashes into a reflowed layout on load.
    assert(fitColumns(0, 12).flow === false, "an unmeasured grid claimed to be flowing");
  },

  test_reading_order_is_rows_then_columns() {
    const cells = [cell("c", 6, 4), cell("a", 0, 0), cell("b", 6, 0)];
    assert(
      readingOrder(cells).map((c) => c.key).join("") === "abc",
      `reading order came out ${readingOrder(cells).map((c) => c.key).join("")}`,
    );
  },

  test_a_tall_tile_is_not_jumped_over() {
    // A short tile must not slip past a tall neighbour in the same columns.
    const cells = [cell("tall", 0, 0, 6, 10), cell("short", 0, 10, 6, 3)];
    const after = settle(cells, 12);
    assert(at(after, "short").y === 10, `short rose to ${at(after, "short").y} through a tall tile`);
    noOverlaps(after);
  },
};

let failures = 0;
for (const [name, fn] of Object.entries(tests).sort()) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${(error as Error).message}`);
  }
}
const total = Object.keys(tests).length;
console.log(`\n${total - failures}/${total} passed`);
process.exit(failures ? 1 : 0);
