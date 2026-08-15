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

  // --- planOnShow: the one place escalation is allowed ----------------------

  "showing a demoted window escalates"() {
    // The measured case: 51 refused polite re-asserts over 245s under a
    // fullscreen game, because a tick may only ever ask at `floating`.
    assert.equal(pin.planOnShow({ preferred: true, floating: false }).escalate, true);
  },

  "showing a window that already floats leaves it alone"() {
    // An explicit pin press can have put it at `screen-saver`, which reads as
    // floating here. Asking again at `floating` would demote it, and because
    // the demotion is granted nothing would report the loss.
    assert.equal(pin.planOnShow({ preferred: true, floating: true }).escalate, false);
  },

  "showing does not override the pin being switched off"() {
    assert.equal(pin.planOnShow({ preferred: false, floating: false }).escalate, false);
    assert.equal(pin.planOnShow({ preferred: false, floating: true }).escalate, false);
  },

  "an unknown floating state is not treated as demoted"() {
    // `null` is "no window to read", and escalating on it would mean asking
    // the OS about a window that is not there.
    assert.equal(pin.planOnShow({ preferred: true, floating: null }).escalate, false);
  },

  "a tick still cannot escalate, whatever showing may do"() {
    // The reservation the whole file rests on, restated against the new
    // function so that relaxing one cannot silently relax the other.
    const keeper = pin.createPinKeeper();
    for (const floating of [true, false, null]) {
      const { level } = keeper.plan({ ...NOMINAL, floating });
      assert.notEqual(level, "screen-saver", `a tick escalated with floating=${floating}`);
    }
  },

  // --- track: what an incident leaves behind -------------------------------

  "a healthy tick says nothing"() {
    const keeper = pin.createPinKeeper();
    assert.equal(keeper.track({ before: true, asked: null, after: true }), null);
    assert.equal(keeper.track({ before: null, asked: null, after: null }), null);
  },

  "a demotion is stated once, not every tick"() {
    // 24 ticks of "still not floating" would bury the two facts that matter
    // under a transcript of the polling.
    const keeper = pin.createPinKeeper();
    const first = keeper.track({ before: false, asked: "floating", after: false });
    assert.match(first, /LOST always-on-top/);
    for (let i = 0; i < 10; i += 1) {
      assert.equal(
        keeper.track({ before: false, asked: "floating", after: false }),
        null,
        "the demotion was restated on a later tick",
      );
    }
  },

  "the recovery carries the duration and the number of refusals"() {
    // The whole point of writing any of this down: "a minute or two" becomes a
    // number, and the refusal count says whether the re-assert was being turned
    // down or never attempted.
    const keeper = pin.createPinKeeper();
    const t0 = 1_000_000;
    keeper.track({ before: true, asked: "floating", after: false }, t0);
    for (let i = 1; i <= 18; i += 1) {
      keeper.track({ before: false, asked: "floating", after: false }, t0 + i * 5000);
    }
    const note = keeper.track({ before: false, asked: "floating", after: true }, t0 + 95_000);
    assert.match(note, /REGAINED/);
    assert.match(note, /95s/);
    assert.match(note, /19 refused re-asserts/);
  },

  "one refused re-assert is not pluralised"() {
    const keeper = pin.createPinKeeper();
    keeper.track({ before: true, asked: "floating", after: false }, 0);
    const note = keeper.track({ before: false, asked: "floating", after: true }, 3000);
    assert.match(note, /1 refused re-assert\b/);
    assert.ok(!/re-asserts/.test(note), `pluralised a single attempt: ${note}`);
  },

  "a tick that did not ask does not count as a refusal"() {
    // `plan` returns no level while the operator has the pin switched off, and
    // counting those as refusals would invent an argument nobody had.
    const keeper = pin.createPinKeeper();
    keeper.track({ before: false, asked: null, after: false }, 0);
    const note = keeper.track({ before: false, asked: null, after: true }, 10_000);
    assert.match(note, /0 refused re-asserts/);
  },

  "a window closed while demoted is reported as that, not as a recovery"() {
    const keeper = pin.createPinKeeper();
    keeper.track({ before: true, asked: "floating", after: false }, 0);
    const note = keeper.track({ before: false, asked: null, after: null }, 20_000);
    assert.match(note, /closed while still demoted/);
    assert.ok(!/REGAINED/.test(note), "closing was reported as coming back");
  },

  "a fresh incident after a recovery is reported again"() {
    const keeper = pin.createPinKeeper();
    keeper.track({ before: true, asked: "floating", after: false }, 0);
    keeper.track({ before: false, asked: "floating", after: true }, 5000);
    const second = keeper.track({ before: true, asked: "floating", after: false }, 60_000);
    assert.match(second, /LOST always-on-top/, "the second incident went unreported");
  },

  "the counters reset between incidents"() {
    const keeper = pin.createPinKeeper();
    keeper.track({ before: true, asked: "floating", after: false }, 0);
    for (let i = 1; i <= 5; i += 1) {
      keeper.track({ before: false, asked: "floating", after: false }, i * 5000);
    }
    keeper.track({ before: false, asked: "floating", after: true }, 30_000);

    keeper.track({ before: true, asked: "floating", after: false }, 100_000);
    const note = keeper.track({ before: false, asked: "floating", after: true }, 105_000);
    assert.match(note, /5s and 1 refused re-assert\b/, `carried state over: ${note}`);
  },

  "a window that was already demoted when first seen says so"() {
    // Distinguishable from a window that was floating and lost it, because the
    // two have different causes: one is a strip mid-session, the other is a
    // constructor that never got the bit.
    const keeper = pin.createPinKeeper();
    const note = keeper.track({ before: false, asked: "floating", after: false });
    assert.match(note, /already demoted when first seen/);
  },

  "tracking and settling keep their own memory"() {
    // They answer different questions: `settle` asks what the windows and the
    // tray are owed, `track` asks what the log is owed. A shared flag would
    // mean one answering the other's.
    const keeper = pin.createPinKeeper();
    keeper.settle(false);
    keeper.settle(true);
    const note = keeper.track({ before: true, asked: "floating", after: false });
    assert.match(note, /LOST/, "settle's memory swallowed the first tracked loss");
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
