"use strict";

/** Window geometry — and the argument for why it is *here* and not on the
 *  server with the layouts.
 *
 * The brief asks `/mini` to have "its own persisted sensor selection **and**
 * window geometry", which reads like one requirement and is two. The selection
 * is a layout document under the name `mini`, stored by the backend through
 * `state/useLayoutDoc.ts` like the other two views. The geometry is stored
 * here, in the shell's own file under `app.getPath('userData')`. Four reasons,
 * and the first is the one that decides it:
 *
 * 1. **A rectangle is only meaningful against a set of displays.** A saved
 *    `{x: 2600, y: 400}` is a good position with the second monitor attached
 *    and *invisible* without it — which is a laptop being undocked, or a
 *    monitor being switched to another input. Restoring it needs
 *    `screen.getAllDisplays()`, which exists in the main process and cannot be
 *    reached from a Python backend at all. Storing the number on the server
 *    would put the value somewhere that structurally cannot validate it.
 *
 * 2. **`/mini` must work in a plain browser tab**, and the brief says so. A tab
 *    has no geometry to restore and no way to accept one. A field that is
 *    inert on one of the two supported hosts is a field in the wrong document.
 *
 * 3. **It is per-installation, not per-view.** The phone and the desktop share
 *    a backend precisely so a channel list chosen on one is the list on the
 *    other. Window position is the opposite: it describes this machine's
 *    monitors and where this operator likes the window, and syncing it
 *    anywhere would be a bug rather than a feature.
 *
 * 4. **Write frequency, which is the argument step 5 made for layouts and which
 *    comes out the other way here.** A layout changes on a drag — a few times a
 *    session. A window being dragged across a screen fires `move` continuously,
 *    and `LayoutStore.put`'s skip-if-unchanged cannot help, because the value
 *    genuinely changed on every one of them. Sending that over HTTP to a
 *    process whose actual job is sampling hardware every second would be
 *    spending the backend's attention on where a window is.
 *
 * The cost of this split is one real thing, stated rather than glossed: a
 * reinstall keeps the channel list and loses the window position. That is the
 * right way round — the list is the work, the position is a drag.
 */

/** Below this a window is a sliver that cannot be grabbed back. */
const MIN_WIDTH = 200;
const MIN_HEIGHT = 120;

/** How much of a window has to land on a display for the position to be worth
 *  restoring.
 *
 * Not "intersects at all": a window overlapping a work area by four pixels is
 * technically visible and practically lost. Not "entirely contained" either —
 * a window deliberately nudged off the right-hand edge is a normal thing to
 * want, and re-centring it every launch would be the shell overruling the
 * operator. A quarter of the window is the point where it can still be seen
 * and grabbed. */
const MIN_VISIBLE_FRACTION = 0.25;

function intersectionArea(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/** Is this rectangle enough on screen to be usable?
 *
 * Summed across displays rather than tested per display, so a window
 * straddling two monitors — normal on this machine, which has the dashboard on
 * one and everything else on the other — is not judged as a quarter here and a
 * quarter there and rejected for being neither. */
function isVisible(bounds, displays) {
  if (!displays || displays.length === 0) return false;
  const area = bounds.width * bounds.height;
  if (area <= 0) return false;
  const seen = displays.reduce((sum, display) => sum + intersectionArea(bounds, display.workArea), 0);
  return seen / area >= MIN_VISIBLE_FRACTION;
}

function isFiniteRect(bounds) {
  return (
    !!bounds &&
    ["x", "y", "width", "height"].every((key) => Number.isFinite(bounds[key]))
  );
}

/** The bounds to actually open with.
 *
 * Returns the saved rectangle when it is still sane and still on a screen that
 * exists, and the default otherwise. **It never throws and never returns
 * nothing** — a corrupt or stale geometry file must cost the operator a window
 * position, never a window. That is the same instinct as the backend's "falls
 * back rather than refusing to start": this is a viewer, and the failure it can
 * cause by being strict is worse than the one it prevents.
 *
 * Note the deliberate asymmetry with layouts. An unreadable *layout* refuses to
 * be overwritten and shows a banner, because the stored document is the
 * operator's work and a wrong guess destroys it. An unreadable *geometry* is
 * silently replaced with a default, because the stored value is where a window
 * was last week and a wrong guess costs a drag. Same project, opposite answers,
 * and the difference is what is at stake.
 */
function sanitize(saved, displays, fallback) {
  if (!isFiniteRect(saved)) return { ...fallback };

  const bounds = {
    x: Math.round(saved.x),
    y: Math.round(saved.y),
    width: Math.round(Math.max(saved.width, MIN_WIDTH)),
    height: Math.round(Math.max(saved.height, MIN_HEIGHT)),
  };

  // A width larger than every display is a saved maximised-then-unmaximised
  // state from a bigger monitor, or a corrupt number. Clamp rather than reject:
  // the *position* may still be perfectly good.
  const widest = Math.max(...displays.map((d) => d.workArea.width), MIN_WIDTH);
  const tallest = Math.max(...displays.map((d) => d.workArea.height), MIN_HEIGHT);
  bounds.width = Math.min(bounds.width, widest);
  bounds.height = Math.min(bounds.height, tallest);

  return isVisible(bounds, displays) ? bounds : { ...fallback };
}

/** Centre a default on the primary display.
 *
 * Used when there is nothing saved, and when what was saved is no longer on a
 * screen. Coordinates come from the display's `workArea`, not its `bounds`, so
 * the window does not open underneath the taskbar. */
function centred(display, width, height) {
  const area = display.workArea;
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  };
}

/** Opacity is the operator's, within a range where the window is still a
 *  readable instrument. Below about a third it is a ghost of a number over
 *  whatever is behind it, which is worse than useless on a readout — a value
 *  that cannot be trusted to be read correctly is the failure this whole
 *  project is about. */
function clampOpacity(value) {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0.35, value));
}

module.exports = {
  MIN_WIDTH,
  MIN_HEIGHT,
  MIN_VISIBLE_FRACTION,
  centred,
  clampOpacity,
  intersectionArea,
  isVisible,
  sanitize,
};
