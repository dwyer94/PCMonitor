"use strict";

/** Whether the compact window is still floating, and what to do when it is not.
 *
 * **The failure this exists for.** `setAlwaysOnTop` is not the only thing that
 * can take `WS_EX_TOPMOST` off that window — another application going
 * fullscreen takes it too, without asking and without telling us. Nothing in the
 * shell noticed. `main.js` deliberately reports the *window* rather than the
 * stored preference, which is right and is what made the toggle honest; but the
 * preference only ever reached the window through the constructor, so a
 * mid-session demotion was permanent. The window stayed demoted until the app
 * was restarted.
 *
 * That alone is survivable. What makes it read as "the window closed itself" is
 * `skipTaskbar: true` — there is no taskbar entry to find a demoted window with,
 * so the tray icon and the global hotkey stop being *two of several* ways to
 * summon it and become the only two. Neither occurs to somebody who believes the
 * window is gone. The `skipTaskbar` argument in `windows.js` is still sound, but
 * it quietly assumed the window was still floating, which is the assumption this
 * module restores.
 *
 * **Why the level is not negotiable.** The re-assert asks at `floating` and
 * never escalates, which is the one decision here worth arguing.
 * `applyAlwaysOnTop` escalates to `screen-saver` when the polite request is
 * refused, and it is right to: an operator who just pressed the pin button has
 * asked for this window over whatever is in front of it. A *timer* doing the
 * same thing would put a readout over somebody's fullscreen game every few
 * seconds, which is precisely the insistence `windows.js` argues a readout has
 * not earned. So escalation stays reserved for an explicit press, and `plan()`
 * can return exactly one level.
 *
 * At `floating` the behaviour falls out on its own and needs no detection of the
 * thing that caused the demotion: while the other application holds the
 * foreground the polite request is refused and costs nothing — already measured
 * — and the first tick after it exits is granted, and the window comes back
 * without anyone touching it.
 *
 * **What makes any of this possible**: on Windows `isAlwaysOnTop()` reads the
 * live `WS_EX_TOPMOST` bit rather than a flag Electron set earlier, so a strip
 * this process did not perform is visible to it. If that were a cached boolean
 * the disagreement below could never be observed and none of this would work.
 */

/** How often the compact window is checked against its preference.
 *
 * The only real cost is on the far side: while a fullscreen application holds
 * the foreground, every tick issues a `SetWindowPos` that will be refused. Five
 * seconds is the compromise — slow enough that it is not meaningfully poking at
 * anything, fast enough that the window is back before an operator who has just
 * closed a game reaches for it. It is a named constant because if it ever does
 * turn out to disturb something, the fix is this number and nothing else.
 */
const REASSERT_MS = 5000;

/** What an explicit *show* may do, which is more than a tick may.
 *
 * **Measured, and it is why this function exists.** With a fullscreen Unreal
 * game holding the foreground, the compact window came up from its constructor
 * with no `WS_EX_TOPMOST` bit at all — which `windows.js` used to claim could
 * not happen — and then sat demoted for **245 seconds across 51 consecutive
 * refused re-asserts** at `floating`, because that is the only level a tick is
 * allowed to ask for. One escalation to `screen-saver` was granted immediately.
 * The window was doing exactly what it was designed to do, and the design was
 * losing an entire gaming session.
 *
 * The reservation in the header below is unchanged and still right: a *timer*
 * must never escalate, because that is a readout putting itself over somebody's
 * fullscreen game every five seconds forever. An explicit summon is a different
 * event — it happens once, and it happens because the operator pressed the
 * hotkey or clicked the tray.
 *
 * **The launch-time restore is deliberately not one of those, and the reason is
 * measured rather than principled.** The first version of this treated "the
 * operator left `miniAlwaysOnTop` on" as an ask and escalated on every show.
 * Under the same game that produced the 51 refusals, that came back **refused at
 * both levels**: a process that does not hold the foreground is turned down at
 * `screen-saver` too. The escalation that worked arrived from a window the
 * operator had just clicked in. So what decides this is not the level and not
 * the intent, it is *the foreground*, and the only way to win a restore would be
 * to take the foreground from a fullscreen game at logon — which can minimise
 * it, and is worse than the problem. `main.js`'s `summonMini` therefore calls
 * this only from paths that have just focused the window.
 *
 * **Only ever from a demoted state.** A window that already floats is left
 * alone, for the reason `plan()` leaves it alone: an explicit pin press can
 * have put it at `screen-saver`, that reads as floating here, and asking again
 * at `floating` would quietly demote it — the escalation is granted, so
 * `isAlwaysOnTop()` stays true and nothing would report the loss.
 */
function planOnShow({ preferred, floating }) {
  if (!preferred) return { escalate: false };
  return { escalate: floating === false };
}

/** Track the compact window against its preference across ticks.
 *
 * Split into `plan` (pure, decides) and `settle` (remembers) because the two
 * questions have different answers: what to *do* depends only on this tick,
 * while whether to *tell the windows* depends on what they were last told. A
 * tick that changes nothing must broadcast nothing — `broadcast()` rebuilds the
 * tray menu, and doing that every five seconds forever to report that nothing
 * happened is exactly the kind of background noise this app should not make.
 */
function createPinKeeper() {
  /** The last floating state that was reported downstream. `null` means "no
   *  window", which is distinct from `false` — a closed window and a demoted one
   *  are not the same thing, and the first window after a reopen should report
   *  itself rather than be assumed unchanged. */
  let reported = null;

  /** When the window was first seen demoted, and how many re-asserts have been
   *  turned down since. `null` means it is not currently demoted — which is
   *  distinct from "demoted for 0ms", the state one tick after a loss. */
  let lostAt = null;
  let refusals = 0;

  return {
    /** What level to ask for, or `null` to leave the window alone.
     *
     * `floating` or nothing: there is deliberately no input that produces
     * `screen-saver`. A window that is *already* floating is also left alone,
     * which is what stops a tick from quietly demoting a window an explicit pin
     * press had escalated to `screen-saver` — that reads as floating here, and
     * so is never touched. */
    plan({ present, visible, preferred, floating }) {
      if (!present || !visible || !preferred) return { level: null };
      return { level: floating === false ? "floating" : null };
    },

    /** Record where the tick left the window; answer whether that is news.
     *
     * `floating` is `null` when there is no window. */
    settle(floating) {
      const changed = reported !== floating;
      reported = floating;
      return changed;
    },

    /** What is worth writing down about this tick, or `null` for nothing.
     *
     * **Separate memory from `settle`'s on purpose**, and not redundantly: the
     * two answer different questions with different thresholds. `settle` asks
     * "has anything changed that the windows and the tray are owed", which
     * includes the compact window merely opening or closing. This asks "did the
     * thing we cannot otherwise see just happen", which is only ever a demotion
     * and its outcome. Sharing one flag would mean one of the two answering the
     * other's question.
     *
     * **Two lines per incident, not one every five seconds.** A demotion that
     * lasts two minutes is 24 ticks, and 24 identical lines saying the window is
     * still not floating would bury the two facts that matter under a
     * transcript of the polling. So the loss is stated once, the refusals are
     * counted in silence, and the recovery reports how long it took and how
     * many attempts were turned down. A loss with no recovery line after it is
     * a window that never came back, which is the shape of the worst case and
     * should read as one.
     *
     * What this deliberately cannot see is a window that keeps the topmost bit
     * and is simply *below* another topmost window — nothing in this process
     * can read the z-order. That is a feature of the evidence, not a gap in it:
     * an occurrence with nothing in the log is that case, and an occurrence
     * with a LOST line is the other.
     */
    track({ before, asked, after }, now = Date.now()) {
      if (after === false) {
        if (lostAt === null) {
          lostAt = now;
          // A tick that asked and still reads `false` was refused, and that
          // refusal is the first one.
          refusals = asked ? 1 : 0;
          return (
            "compact window LOST always-on-top" +
            (before === false ? " (already demoted when first seen)" : "") +
            (asked ? "; the re-assert at 'floating' was refused" : "")
          );
        }
        if (asked) refusals += 1;
        return null;
      }

      if (lostAt === null) return null;

      const seconds = Math.round((now - lostAt) / 1000);
      const tail = `after ${seconds}s and ${refusals} refused re-assert${refusals === 1 ? "" : "s"}`;
      lostAt = null;
      refusals = 0;
      return after === true
        ? `compact window REGAINED always-on-top ${tail}`
        : `compact window closed while still demoted, ${tail}`;
    },
  };
}

module.exports = { REASSERT_MS, createPinKeeper, planOnShow };
