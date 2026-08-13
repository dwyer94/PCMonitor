/** `/m` channel-list tests.
 *
 * Run directly, no test framework — Node strips the types itself:
 *
 *     cd frontend && node tests/test_phone.ts
 *
 * The phone view has no grid, but its layout document does, because it shares
 * one wire format and one server-side validator with the dashboard. The
 * encoding that makes that work — a stack written as a one-column grid, with
 * `y` carrying position — is the part that can be subtly wrong, and wrong here
 * is silent: the list comes back in a different order, or a hand-set limit is
 * quietly replaced by a default. Neither throws.
 *
 * The document these produce also has to survive `LayoutModel` on the backend,
 * whose rules are asserted here rather than assumed, because the failure is a
 * 422 the operator sees as "layout not saved" with no idea why.
 */

import type { LayoutDoc } from "../src/api/types.ts";
import { fromDoc, moveChannel, toDoc } from "../src/lib/phone.ts";
import type { Channel, PhoneState } from "../src/lib/phone.ts";

const CPU = "AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)";
const GPU = "NVIDIA GeForce RTX 5080|Temperature|GPU Core";
const FAN = "Fans|Fan|Fan #1";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const channel = (key: string, thresholds: Channel["thresholds"] = null): Channel => ({
  key,
  thresholds,
});

const state = (channels: Channel[], interval = 5): PhoneState => ({ channels, interval });

/** A document as the server would return it. */
function doc(body: ReturnType<typeof toDoc>): LayoutDoc {
  return { name: "m", created_ts: 1, updated_ts: 2, ...body };
}

const tests: Record<string, () => void> = {
  "a stack encodes as a one-column grid"() {
    const body = toDoc(state([channel(CPU), channel(GPU), channel(FAN)]));
    assert(body.columns === 1, `columns ${body.columns}`);
    assert(
      body.tiles.every((t) => t.x === 0 && t.w === 1 && t.h === 1),
      "a tile carried a rectangle that is not the whole column",
    );
    assert(
      body.tiles.map((t) => t.y).join(",") === "0,1,2",
      `y did not carry position: ${body.tiles.map((t) => t.y)}`,
    );
  },

  "every encoded document satisfies the server's rules"() {
    // These are the checks in `LayoutModel._check_geometry`. Failing them is a
    // 422 that reaches the operator as "layout not saved", so they are asserted
    // here rather than discovered there.
    const body = toDoc(state([channel(CPU), channel(GPU), channel(FAN)]));
    for (const tile of body.tiles) {
      assert(tile.x + tile.w <= body.columns, `tile ${tile.key} runs past the grid`);
      assert(tile.y >= 0 && tile.w >= 1 && tile.h >= 1, `tile ${tile.key} has a bad rectangle`);
    }
    const keys = body.tiles.map((t) => t.key);
    assert(new Set(keys).size === keys.length, "two rows shared one sensor key");
  },

  "order survives a round trip"() {
    const before = state([channel(GPU), channel(CPU), channel(FAN)]);
    const after = fromDoc(doc(toDoc(before)));
    assert(
      after.channels.map((c) => c.key).join("|") === [GPU, CPU, FAN].join("|"),
      `order changed: ${after.channels.map((c) => c.key)}`,
    );
  },

  "y decides the order, not the order tiles happen to appear in"() {
    // The file is hand-editable. Someone renumbering rows by hand should get
    // the order they wrote, not the order they typed it in.
    const shuffled: LayoutDoc = doc({
      columns: 1,
      row_height: 40,
      window_seconds: 900,
      interval: 5,
      tiles: [
        { key: FAN, mode: "readout", x: 0, y: 2, w: 1, h: 1, thresholds: null },
        { key: CPU, mode: "readout", x: 0, y: 0, w: 1, h: 1, thresholds: null },
        { key: GPU, mode: "readout", x: 0, y: 1, w: 1, h: 1, thresholds: null },
      ],
    });
    assert(
      fromDoc(shuffled).channels.map((c) => c.key).join("|") === [CPU, GPU, FAN].join("|"),
      "rows were read in file order rather than by y",
    );
  },

  "the three-valued limit survives a round trip"() {
    // `null` means "use the sensor type's default"; `{null, null}` means the
    // operator turned colour off. Collapsing them hands a default back to
    // someone who refused it — and `/m` has no editor to undo that with.
    const before = state([
      channel(CPU, null),
      channel(GPU, { warm: null, critical: null }),
      channel(FAN, { warm: 800, critical: null }),
    ]);
    const after = fromDoc(doc(toDoc(before)));
    assert(after.channels[0]!.thresholds === null, "a type-default row came back with limits");
    const off = after.channels[1]!.thresholds;
    assert(
      off !== null && off.warm === null && off.critical === null,
      `a deliberately un-coloured row collapsed to the default: ${JSON.stringify(off)}`,
    );
    const partial = after.channels[2]!.thresholds;
    assert(partial?.warm === 800 && partial.critical === null, "a partial limit was not preserved");
  },

  "the interval is view-scoped and survives"() {
    assert(fromDoc(doc(toDoc(state([channel(CPU)], 15)))).interval === 15, "interval lost");
    // A document written before this view existed, or hand-edited to nothing,
    // gets the phone's default rather than the dashboard's 1 Hz.
    const stripped = doc(toDoc(state([channel(CPU)])));
    stripped.interval = 0;
    assert(fromDoc(stripped).interval === 5, "a missing interval did not fall back to 5s");
  },

  "an empty list round-trips as empty"() {
    // And must not read as "never saved" anywhere: an operator who cleared
    // every channel gets a document with no tiles, which is a saved answer.
    const after = fromDoc(doc(toDoc(state([]))));
    assert(after.channels.length === 0, "an empty list came back non-empty");
  },

  "moving a row swaps it with its neighbour"() {
    const channels = [channel(CPU), channel(GPU), channel(FAN)];
    assert(
      moveChannel(channels, GPU, -1).map((c) => c.key).join("|") === [GPU, CPU, FAN].join("|"),
      "moving up did not swap with the row above",
    );
    assert(
      moveChannel(channels, GPU, 1).map((c) => c.key).join("|") === [CPU, FAN, GPU].join("|"),
      "moving down did not swap with the row below",
    );
  },

  "moving past an end does nothing rather than wrapping"() {
    const channels = [channel(CPU), channel(GPU)];
    assert(moveChannel(channels, CPU, -1) === channels, "moving the top row up changed the list");
    assert(moveChannel(channels, GPU, 1) === channels, "moving the last row down changed the list");
    assert(moveChannel(channels, "nothing|at|all", 1) === channels, "an unknown key moved something");
  },

  "moving does not mutate the array it was given"() {
    // The hook passes React's previous state straight in. Mutating it would
    // produce a list that has already changed by the time React compares it,
    // and the re-render would be skipped.
    const channels = [channel(CPU), channel(GPU)];
    const before = channels.map((c) => c.key).join("|");
    moveChannel(channels, CPU, 1);
    assert(channels.map((c) => c.key).join("|") === before, "the input array was reordered in place");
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
