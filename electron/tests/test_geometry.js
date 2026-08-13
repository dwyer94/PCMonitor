"use strict";

/** Window geometry tests.
 *
 *     cd electron && node tests/test_geometry.js
 *
 * No framework, matching the rest of this project. What is being protected is
 * the one failure a geometry restore can have that the operator cannot fix:
 * **a window that opens somewhere they cannot see or reach.** It does not
 * throw, it does not log, and from the outside it is indistinguishable from the
 * app failing to start — which is why the display arithmetic lives in a pure
 * module rather than inline in a `BrowserWindow` call where nothing could reach
 * it.
 *
 * The displays below are this machine's actual arrangement and the ones it
 * plausibly becomes: two monitors, then one, which is what unplugging the
 * second produces and is the case that strands a saved rectangle.
 */

const assert = require("node:assert/strict");
const geometry = require("../geometry");

const PRIMARY = { workArea: { x: 0, y: 0, width: 2560, height: 1392 } };
const SECOND = { workArea: { x: 2560, y: 0, width: 1920, height: 1032 } };
const BOTH = [PRIMARY, SECOND];
const ALONE = [PRIMARY];

const FALLBACK = { x: 640, y: 296, width: 1280, height: 800 };

const tests = {
  "a saved rectangle that is still on a screen is returned unchanged"() {
    const saved = { x: 100, y: 80, width: 1280, height: 800 };
    assert.deepEqual(geometry.sanitize(saved, BOTH, FALLBACK), saved);
  },

  "a rectangle on a monitor that is no longer attached falls back"() {
    // The case this module exists for. The window was on the second monitor;
    // the second monitor is gone; restoring it opens the dashboard into
    // nowhere and the app looks like it failed to start.
    const saved = { x: 3000, y: 200, width: 1280, height: 800 };
    assert.deepEqual(geometry.sanitize(saved, BOTH, FALLBACK), saved, "should be fine with both");
    assert.deepEqual(geometry.sanitize(saved, ALONE, FALLBACK), FALLBACK, "stranded rect kept");
  },

  "a window straddling two monitors is kept"() {
    // Visibility is summed across displays rather than tested per display. Per
    // display, this window is a third here and two thirds there — and a naive
    // "is it mostly on one screen" test would reject a perfectly ordinary
    // window position.
    const saved = { x: 2160, y: 100, width: 1200, height: 700 };
    assert.deepEqual(geometry.sanitize(saved, BOTH, FALLBACK), saved);
  },

  "a window nudged off the right edge is kept, one dragged nearly off is not"() {
    // Deliberately not "must be fully on screen". Pushing a window past an edge
    // is a normal thing to do and re-centring it every launch would be the
    // shell overruling the operator.
    const nudged = { x: 2200, y: 100, width: 400, height: 300 };
    assert.deepEqual(geometry.sanitize(nudged, ALONE, FALLBACK), nudged, "a nudged window moved");

    const lost = { x: 2545, y: 100, width: 400, height: 300 };
    assert.deepEqual(geometry.sanitize(lost, ALONE, FALLBACK), FALLBACK, "a 4% sliver was kept");
  },

  "a rectangle from a bigger monitor is clamped rather than discarded"() {
    // The position may still be perfectly good; only the size cannot be
    // honoured. Discarding both would move a window that did not need moving.
    const saved = { x: 0, y: 0, width: 5000, height: 3000 };
    const out = geometry.sanitize(saved, ALONE, FALLBACK);
    assert.equal(out.width, 2560);
    assert.equal(out.height, 1392);
    assert.equal(out.x, 0);
  },

  "a sliver of a window is grown to something grabbable"() {
    const out = geometry.sanitize({ x: 10, y: 10, width: 3, height: 2 }, ALONE, FALLBACK);
    assert.equal(out.width, geometry.MIN_WIDTH);
    assert.equal(out.height, geometry.MIN_HEIGHT);
  },

  "nonsense falls back instead of throwing"() {
    // A corrupt settings file must cost a window *position*, never a window.
    // This is the opposite of the rule for layouts, where an unreadable
    // document is refused rather than replaced — there the stored thing is the
    // operator's work, and here it is where a window was last week.
    for (const bad of [
      null,
      undefined,
      {},
      { x: 0, y: 0, width: 100 },
      { x: NaN, y: 0, width: 100, height: 100 },
      { x: 0, y: 0, width: Infinity, height: 100 },
      "not an object",
      42,
    ]) {
      assert.deepEqual(geometry.sanitize(bad, BOTH, FALLBACK), FALLBACK, `survived ${String(bad)}`);
    }
  },

  "no displays at all falls back rather than trusting the saved rectangle"() {
    // Should be impossible. If it ever happens, guessing that the old position
    // is fine is the one answer with no evidence behind it.
    assert.deepEqual(geometry.sanitize({ x: 0, y: 0, width: 400, height: 300 }, [], FALLBACK), FALLBACK);
  },

  "a default is centred on the work area, not the display"() {
    // `workArea` excludes the taskbar. Centring on `bounds` would put every
    // first-run window a taskbar's height too low, which is subtle enough to
    // ship and annoying enough to notice later.
    const withTaskbar = { workArea: { x: 0, y: 0, width: 2560, height: 1392 } };
    const out = geometry.centred(withTaskbar, 1280, 800);
    assert.deepEqual(out, { x: 640, y: 296, width: 1280, height: 800 });
  },

  "a default on a secondary display carries its origin"() {
    // Work areas on a multi-monitor desktop are offset, not zero-based. A
    // centring calculation that ignored `x` would put the window on the
    // primary display every time.
    const out = geometry.centred(SECOND, 300, 260);
    assert.equal(out.x, 2560 + (1920 - 300) / 2);
    assert.equal(out.y, (1032 - 260) / 2);
  },

  "opacity stays inside a range where the readout is still readable"() {
    assert.equal(geometry.clampOpacity(0.5), 0.5);
    assert.equal(geometry.clampOpacity(0), 0.35, "fully transparent was permitted");
    assert.equal(geometry.clampOpacity(-1), 0.35);
    assert.equal(geometry.clampOpacity(3), 1);
    assert.equal(geometry.clampOpacity(NaN), 1, "a corrupt value should read as opaque");
    assert.equal(geometry.clampOpacity(undefined), 1);
  },
};

let failures = 0;
for (const [name, fn] of Object.entries(tests).sort()) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
const total = Object.keys(tests).length;
console.log(`\n${total - failures}/${total} passed`);
process.exit(failures ? 1 : 0);
