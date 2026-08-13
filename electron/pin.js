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
  };
}

module.exports = { REASSERT_MS, createPinKeeper };
