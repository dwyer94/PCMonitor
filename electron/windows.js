"use strict";

const path = require("node:path");
const { BrowserWindow, screen, shell } = require("electron");
const geometry = require("./geometry");

/** Window creation, and the security posture both windows share.
 *
 * The two windows differ in almost nothing that matters: same preload, same
 * isolation, same navigation guard, same server. What differs is a rectangle,
 * a route and whether it floats — which is the whole claim behind "thin
 * client", made concrete.
 */

const PRELOAD = path.join(__dirname, "preload.js");

/** The palette's ground colour, set on the window rather than left to
 *  Electron's white default.
 *
 * Not cosmetic. A frameless window paints its background before the renderer
 * has a first frame, so the default gives a white flash on every launch — on a
 * dark instrument panel, in a dim room, which is the stated environment. */
const GROUND = "#0B0E11";

const MAIN_DEFAULT = { width: 1280, height: 800 };
const MINI_DEFAULT = { width: 300, height: 260 };

/** Shared by both windows, and every line is load-bearing.
 *
 * `contextIsolation` and `sandbox` on, `nodeIntegration` off — the brief asks
 * for the first two by name, and the third is what makes them mean anything.
 * The renderer here loads a page over plain HTTP from a server on this machine;
 * treating it as ordinary untrusted web content is the only defensible posture,
 * and it costs nothing because the page never needed Node.
 */
function webPreferences() {
  return {
    preload: PRELOAD,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    sandbox: true,
    webviewTag: false,
    spellcheck: false,
  };
}

/** Keep a window pointed at the two things it is allowed to be.
 *
 * Our own backend's origin, and the local launcher file. Anything else — a link
 * in an error page, a redirect, an injected `location.href` — is refused and, if
 * it looks like a link a person meant to follow, handed to the system browser
 * instead. A shell window that can be navigated somewhere else is a shell window
 * with a preload bridge attached to somebody else's page.
 */
function guardNavigation(window, origin) {
  const allowed = (url) => {
    if (url.startsWith("file://")) return true;
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };

  window.webContents.on("will-navigate", (event, url) => {
    if (allowed(url)) return;
    event.preventDefault();
    console.warn(`[pcmonitor] refused an in-window navigation to ${url}`);
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    // Never a second Electron window. If it is an ordinary web link, the
    // system browser is where it belongs — that browser is sandboxed from this
    // app and has no preload of ours in it.
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
}

/** Restore a rectangle, or fall back to a centred default.
 *
 * `screen` is only queryable after `app.whenReady()`, which is the reason the
 * decision lives here and the arithmetic lives in `geometry.js` where a test
 * can reach it without an Electron process. */
function boundsFor(saved, fallbackSize) {
  const displays = screen.getAllDisplays();
  const fallback = geometry.centred(
    screen.getPrimaryDisplay(),
    fallbackSize.width,
    fallbackSize.height,
  );
  return geometry.sanitize(saved, displays, fallback);
}

/** Persist a window's rectangle as it is moved and resized.
 *
 * `move` fires continuously through a drag, which is exactly what `Store`'s
 * debounce is for. A maximised window deliberately does **not** overwrite the
 * stored rectangle — restoring to "maximised" is the `maximized` flag's job,
 * and letting the maximised bounds land in the same field would lose the size
 * the operator actually chose the moment they un-maximise. */
function persistBounds(window, store, key) {
  const save = () => {
    if (window.isDestroyed() || window.isMinimized()) return;
    const patch = {};
    if (!window.isMaximized()) patch[key] = window.getBounds();
    if (key === "main") patch.mainMaximized = window.isMaximized();
    store.set(patch);
  };
  window.on("move", save);
  window.on("resize", save);
  window.on("maximize", save);
  window.on("unmaximize", save);
  // `immediate`, because after this there may be no event loop left to run a
  // debounce timer on.
  window.on("close", () => {
    if (window.isDestroyed()) return;
    if (!window.isMaximized()) store.set({ [key]: window.getBounds() }, { immediate: true });
    else store.set({ mainMaximized: true }, { immediate: true });
  });
}

/** The dashboard window.
 *
 * Frameless with a custom titlebar, per the brief. `show: false` until
 * `ready-to-show` so the first thing on screen is the dashboard rather than an
 * empty frame — which matters more here than usual, because the alternative is
 * precisely the "blank window" the brief says not to present.
 */
function createMain(store, origin) {
  const window = new BrowserWindow({
    ...boundsFor(store.get("main"), MAIN_DEFAULT),
    minWidth: 560,
    minHeight: 360,
    show: false,
    frame: false,
    backgroundColor: GROUND,
    title: "PCMonitor",
    autoHideMenuBar: true,
    webPreferences: webPreferences(),
  });

  if (store.get("mainMaximized")) window.maximize();
  guardNavigation(window, origin);
  persistBounds(window, store, "main");
  return window;
}

/** The compact always-on-top window.
 *
 * `skipTaskbar` because it is an instrument pinned to a corner rather than an
 * application someone alt-tabs to — and because the tray icon and the global
 * hotkey are already the two ways to summon it.
 *
 * **That second clause assumed the window was still floating, and it is worth
 * saying what it costs when it is not.** Once something has stripped the
 * topmost bit — a fullscreen application does, passively, see `pin.js` — those
 * two routes stop being two of several and become the only two, and neither
 * occurs to somebody who believes the window has closed itself. `skipTaskbar`
 * stands, because the demotion is now repaired rather than merely reported; the
 * line is kept here because if that repair is ever removed, this is where the
 * consequence is written down.
 *
 * The always-on-top level is the default (`floating`) rather than
 * `screen-saver`. `screen-saver` would put this above other applications'
 * fullscreen windows, which is a level of insistence a readout has not earned.
 *
 * **The second half of that argument used to read "and it would not buy the
 * case people actually want, since neither level survives an
 * exclusive-fullscreen game". That was measured and it is wrong.** With a
 * fullscreen game holding the foreground, a runtime request at `floating` is
 * refused — the `WS_EX_TOPMOST` bit never appears — while the same request at
 * `screen-saver` is granted.
 *
 * **The correction that replaced it was also too strong, and it took a second
 * game to show that.** It read: "Constructing the window with
 * `alwaysOnTop: true`, as here, is granted at `floating`: the style is applied
 * when the window is created rather than requested afterwards, and that path is
 * not subject to the refusal." Measured against a fullscreen Unreal title, the
 * window came up from this very constructor **with no topmost bit at all** —
 * the shell's own log recorded it as demoted within a second of launch, then
 * refused 51 consecutive polite re-asserts over 245 seconds. So the constructor
 * path is *not* reliably exempt; what is true is only that `screen-saver` is
 * granted where `floating` is refused, which is what both the explicit press
 * and `pin.planOnShow` now lean on.
 *
 * This line still stands, because the politeness argument for creating the
 * window at `floating` never depended on the constructor being exempt — it is
 * about what a readout should ask for by default. The refusal is handled where
 * it bites, in `main.js`'s `applyAlwaysOnTop` and on the `show` event. Whether
 * a floating window is *drawn* over a given game is a separate question this
 * cannot answer, and the brief still defers it to the click-through overlay.
 */
function createMini(store, origin) {
  const window = new BrowserWindow({
    ...boundsFor(store.get("mini"), MINI_DEFAULT),
    minWidth: geometry.MIN_WIDTH,
    minHeight: geometry.MIN_HEIGHT,
    show: false,
    frame: false,
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: store.get("miniAlwaysOnTop") !== false,
    opacity: geometry.clampOpacity(store.get("miniOpacity")),
    backgroundColor: GROUND,
    title: "PCMonitor mini",
    autoHideMenuBar: true,
    webPreferences: webPreferences(),
  });

  guardNavigation(window, origin);
  persistBounds(window, store, "mini");
  return window;
}

module.exports = { GROUND, MAIN_DEFAULT, MINI_DEFAULT, createMain, createMini };
