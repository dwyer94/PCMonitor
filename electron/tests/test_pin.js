"use strict";

/** Always-on-top upkeep tests.
 *
 *     cd electron && node tests/test_pin.js
 *
 * Two things are being pinned down here, and only one of them is arithmetic.
 *
 * The first is that a tick can ask at `floating` and at no other level, under
 * *any* input. That is not a style preference — an escalating timer would put
 * the compact readout over a fullscreen game every five seconds, which is the
 * one behaviour `windows.js` sets out to avoid, and it is the sort of rule that
 * gets quietly relaxed later by someone reasonably thinking "it did not come
 * back on, so ask harder". `plan()` returns the level rather than a boolean
 * precisely so that relaxation has to show up here as a failing assertion.
 *
 * The second is that a tick which changes nothing says nothing. `broadcast()`
 * rebuilds the tray menu, and a heartbeat doing that forever to report that
 * nothing happened is background noise from an app whose whole argument is that
 * only failures get said out loud.
 */

const assert = require("node:assert/strict");
const pin = require("../pin");

/** The state a live, visible, pinned window is in when it is behaving. */
const NOMINAL = { present: true, visible: true, preferred: true, floating: true };

const tests = {
  "a demoted window is asked to float again"() {
    // The whole point: nothing in this process took the bit off, so nothing in
    // this process is going to put it back unless something notices.
    const keeper = pin.createPinKeeper();
    assert.equal(keeper.plan({ ...NOMINAL, floating: false }).level, "floating");
  },

  "a window that is already floating is left alone"() {
    const keeper = pin.createPinKeeper();
    assert.equal(keeper.plan(NOMINAL).level, null);
  },

  "an escalated window is never quietly demoted back to floating"() {
    // An explicit pin press can leave the window at `screen-saver`, which reads
    // as floating here. Re-asking at `floating` would be a downgrade of
    // something the operator asked for, so "already floating" has to mean
    // "leave it", not "re-apply my level".
    const keeper = pin.createPinKeeper();
    assert.equal(keeper.plan({ ...NOMINAL, floating: true }).level, null);
  },

  "the preference being off is respected"() {
    // The operator turned the pin off. A keeper that argued with that would be
    // a worse bug than the one it is here to fix.
    const keeper = pin.createPinKeeper();
    assert.equal(keeper.plan({ ...NOMINAL, preferred: false, floating: false }).level, null);
  },

  "a closed or hidden window is not touched"() {
    const keeper = pin.createPinKeeper();
    assert.equal(keeper.plan({ ...NOMINAL, present: false, floating: null }).level, null);
    assert.equal(keeper.plan({ ...NOMINAL, visible: false, floating: false }).level, null);
  },

  "no input produces an escalation"() {
    // Exhaustive over the flags, which is cheap at sixteen combinations and is
    // the assertion the module exists to keep. `floating` carries a third value
    // because "there is no window" is not "the window is not floating".
    const keeper = pin.createPinKeeper();
    const flags = [true, false];
    let asked = 0;
    for (const present of flags) {
      for (const visible of flags) {
        for (const preferred of flags) {
          for (const floating of [true, false, null]) {
            const { level } = keeper.plan({ present, visible, preferred, floating });
            assert.ok(
              level === null || level === "floating",
              `plan asked for '${level}' with ${JSON.stringify({ present, visible, preferred, floating })}`,
            );
            if (level) asked += 1;
          }
        }
      }
    }
    // And the exhaustive sweep is not vacuous — it did reach the asking branch.
    assert.ok(asked > 0, "the sweep never produced a request at all");
  },

  "only a change is worth broadcasting"() {
    const keeper = pin.createPinKeeper();
    // The first observation of any window is news: nothing downstream has been
    // told anything yet.
    assert.equal(keeper.settle(true), true);
    assert.equal(keeper.settle(true), false);
    assert.equal(keeper.settle(true), false);
    // The demotion, which is the event that was previously invisible.
    assert.equal(keeper.settle(false), true);
    assert.equal(keeper.settle(false), false);
    // And the recovery.
    assert.equal(keeper.settle(true), true);
  },

  "a closed window is not the same as a demoted one"() {
    // `null` and `false` collapsing would mean a window reopening in its
    // demoted state reported nothing, because the last thing anyone heard was
    // also `false`. The toggle would then paint itself from a stale value.
    const keeper = pin.createPinKeeper();
    keeper.settle(false);
    assert.equal(keeper.settle(null), true, "closing was not distinguished from demotion");
    assert.equal(keeper.settle(false), true, "the reopened window did not report itself");
  },

  "keepers do not share state"() {
    const a = pin.createPinKeeper();
    const b = pin.createPinKeeper();
    a.settle(true);
    assert.equal(b.settle(true), true);
  },

  "the interval is slow enough to be a heartbeat"() {
    // Sized against what it costs on the far side rather than against how fast
    // a window could come back: while a fullscreen application holds the
    // foreground every tick issues a request that will be refused.
    assert.ok(pin.REASSERT_MS >= 2000, `${pin.REASSERT_MS}ms is a poll, not a heartbeat`);
    assert.ok(pin.REASSERT_MS <= 15000, `${pin.REASSERT_MS}ms is too slow to feel automatic`);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
console.log(`\n${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`);
process.exit(failed ? 1 : 0);
