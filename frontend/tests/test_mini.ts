/** `/mini` channel-list tests.
 *
 * Run directly, no test framework — Node strips the types itself:
 *
 *     cd frontend && node tests/test_mini.ts
 *
 * `test_phone.ts` already covers the one-column encoding itself, and step 7
 * moved that encoding into `lib/stack.ts` so both stacked views share it. What
 * is worth testing here is the seam that move created: **two views with one
 * codec and different defaults**. The failure that seam can produce is quiet —
 * `/mini` opening at the phone's 5s rate, or a hand-cleared interval coming
 * back as somebody else's number — and quiet is the only kind of layout bug
 * that survives to reach an operator.
 *
 * The last two tests are about the thing that would actually be dangerous: the
 * shared codec silently coupling the two documents.
 */

import type { LayoutDoc } from "../src/api/types.ts";
import * as mini from "../src/lib/mini.ts";
import * as phone from "../src/lib/phone.ts";
import type { Channel, MiniState } from "../src/lib/mini.ts";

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

const state = (channels: Channel[], interval = mini.DEFAULT_INTERVAL): MiniState => ({
  channels,
  interval,
});

/** A document as the server would return it. */
function doc(body: ReturnType<typeof mini.toDoc>, name = "mini"): LayoutDoc {
  return { name, created_ts: 1, updated_ts: 2, ...body };
}

const tests: Record<string, () => void> = {
  "a dense readout encodes as a one-column grid"() {
    const body = mini.toDoc(state([channel(CPU), channel(GPU), channel(FAN)]));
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
    // `LayoutModel._check_geometry` on the backend. Failing these is a 422 that
    // reaches the operator as "layout not saved" with no clue why.
    const body = mini.toDoc(state([channel(CPU), channel(GPU), channel(FAN)]));
    for (const tile of body.tiles) {
      assert(tile.x + tile.w <= body.columns, `tile ${tile.key} runs past the grid`);
      assert(tile.y >= 0 && tile.w >= 1 && tile.h >= 1, `tile ${tile.key} has a bad rectangle`);
    }
    const keys = body.tiles.map((t) => t.key);
    assert(new Set(keys).size === keys.length, "two cells shared one sensor key");
  },

  "order survives a round trip, and y decides it"() {
    const after = mini.fromDoc(doc(mini.toDoc(state([channel(GPU), channel(CPU), channel(FAN)]))));
    assert(
      after.channels.map((c) => c.key).join("|") === [GPU, CPU, FAN].join("|"),
      `order changed: ${after.channels.map((c) => c.key)}`,
    );
    // The file is hand-editable, so file order is not the answer — `y` is.
    const shuffled: LayoutDoc = doc({
      columns: 1,
      row_height: 40,
      window_seconds: 900,
      interval: 1,
      tiles: [
        { key: FAN, mode: "readout", x: 0, y: 2, w: 1, h: 1, thresholds: null },
        { key: CPU, mode: "readout", x: 0, y: 0, w: 1, h: 1, thresholds: null },
        { key: GPU, mode: "readout", x: 0, y: 1, w: 1, h: 1, thresholds: null },
      ],
    });
    assert(
      mini.fromDoc(shuffled).channels.map((c) => c.key).join("|") === [CPU, GPU, FAN].join("|"),
      "cells were read in file order rather than by y",
    );
  },

  "the three-valued limit survives a round trip"() {
    // `null` means "use the sensor type's default"; `{null, null}` means the
    // operator turned colour off. `/mini` offers no editor for either, which
    // is exactly why it must not flatten them: a hand-set limit in
    // `layouts.json` would be quietly replaced on this view's next save.
    const after = mini.fromDoc(
      doc(
        mini.toDoc(
          state([
            channel(CPU, null),
            channel(GPU, { warm: null, critical: null }),
            channel(FAN, { warm: 800, critical: null }),
          ]),
        ),
      ),
    );
    assert(after.channels[0]!.thresholds === null, "a type-default cell came back with limits");
    const off = after.channels[1]!.thresholds;
    assert(
      off !== null && off.warm === null && off.critical === null,
      `a deliberately un-coloured cell collapsed to the default: ${JSON.stringify(off)}`,
    );
    const partial = after.channels[2]!.thresholds;
    assert(partial?.warm === 800 && partial.critical === null, "a partial limit was not preserved");
  },

  "an empty list round-trips as empty"() {
    // And must not read as "never saved" anywhere: an operator who cleared
    // every channel gets a document with no tiles, which is a saved answer and
    // is not permission to derive a starter set over it.
    assert(mini.fromDoc(doc(mini.toDoc(state([])))).channels.length === 0, "an empty list came back non-empty");
  },

  "a missing interval falls back to this view's default, not the other's"() {
    // The seam the shared codec created. `/mini` is on loopback beside the
    // machine it measures and defaults to 1 Hz; `/m` is on a radio and defaults
    // to 5s. A document with no usable interval — hand-edited, or written
    // before this view existed — must get its own answer back.
    const stripped = doc(mini.toDoc(state([channel(CPU)])));
    stripped.interval = 0;
    assert(
      mini.fromDoc(stripped).interval === mini.DEFAULT_INTERVAL,
      `a missing interval read as ${mini.fromDoc(stripped).interval}, not ${mini.DEFAULT_INTERVAL}`,
    );
    assert(
      phone.fromDoc(stripped).interval === phone.DEFAULT_INTERVAL,
      "the phone's fallback was contaminated by mini's",
    );
    assert(
      mini.DEFAULT_INTERVAL !== phone.DEFAULT_INTERVAL,
      "the two defaults are equal, so this test proves nothing — pick one deliberately",
    );
  },

  "a set interval is carried, not defaulted over"() {
    for (const seconds of mini.INTERVAL_CHOICES) {
      assert(
        mini.fromDoc(doc(mini.toDoc(state([channel(CPU)], seconds)))).interval === seconds,
        `interval ${seconds} was lost`,
      );
    }
  },

  "the two views encode identically apart from the rate"() {
    // They must, or the shared codec is a lie and one of them is quietly
    // writing a document shape the other cannot read. Anything genuinely
    // per-view has to be a constant passed in — the moment that stops being
    // true, this fails and the codec should be split rather than patched.
    const channels = [channel(CPU), channel(GPU)];
    const asMini = mini.toDoc({ channels, interval: 3 });
    const asPhone = phone.toDoc({ channels, interval: 3 });
    assert(
      JSON.stringify(asMini) === JSON.stringify(asPhone),
      "the two views' encodings have diverged",
    );
  },

  "moving a cell is the shared, non-mutating implementation"() {
    const channels = [channel(CPU), channel(GPU), channel(FAN)];
    assert(
      mini.moveChannel(channels, GPU, -1).map((c) => c.key).join("|") === [GPU, CPU, FAN].join("|"),
      "moving up did not swap with the cell above",
    );
    assert(mini.moveChannel(channels, CPU, -1) === channels, "moving the first cell up changed the list");
    assert(mini.moveChannel(channels, FAN, 1) === channels, "moving the last cell down changed the list");
    assert(
      channels.map((c) => c.key).join("|") === [CPU, GPU, FAN].join("|"),
      "the input array was reordered in place",
    );
    assert(mini.moveChannel === phone.moveChannel, "the two views got separate move implementations");
  },

  "a first run fills the window without needing a scroll"() {
    // Eight is the whole shared starter list, and it is the right number here
    // for the reason the phone takes six: a `/mini` row is one line, so eight
    // is about 220px of window rather than the phone's 600.
    assert(mini.STARTER_ROWS === 8, `starter rows ${mini.STARTER_ROWS}`);
    assert(mini.STARTER_ROWS >= phone.STARTER_ROWS, "the densest view shows the fewest channels");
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
