"use strict";

const path = require("node:path");
const {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  globalShortcut,
  ipcMain,
  nativeImage,
  net,
  shell,
} = require("electron");

const backend = require("./backend");
const config = require("./config");
const geometry = require("./geometry");
const health = require("./health");
const logger = require("./log");
const notifications = require("./notifications");
const pin = require("./pin");
const windows = require("./windows");
const { Store } = require("./store");
const { isElevated } = require("./elevation");

/** PCMonitor's desktop shell.
 *
 * **A thin client, and the brief means it literally.** This process opens
 * windows onto `http://127.0.0.1:8088/` and `/mini` — the same routes, served
 * by the same backend, running the same bundle a browser gets. There is no
 * sensor code here, no parsing, no alert evaluation, and no second copy of
 * anything the backend owns. What it adds is the four things a browser tab
 * cannot do: a frameless window that stays where you put it, one that floats
 * above everything else, a native notification, and being there when you log
 * in.
 *
 * The sentence that governs every decision below: **closing this app must never
 * silence an alert.** The backend evaluates rules whether or not anything is
 * connected, writes the event row, and pushes to ntfy. So a native toast here
 * is a convenience laid on top of a delivery path that already worked, and
 * everything in this file is allowed to fail without costing an alert. Where a
 * choice was between "reliable" and "obviously harmless if broken", it went to
 * the second.
 */

const ORIGIN = config.backendUrl();
const HOTKEY = "Control+Alt+M";
const LAUNCHER = path.join(__dirname, "launcher.html");

/** The probe has to answer with the same authority that will load the page.
 *
 * `globalThis.fetch` in the main process is **Node's**, and Node does not read
 * the Windows certificate store. Against a locally-trusted certificate — mkcert
 * here, a corporate CA elsewhere — it fails with
 * `UNABLE_TO_VERIFY_LEAF_SIGNATURE` while Chromium, which does read that store,
 * loads the very same URL without complaint. Two different trust stores for
 * "can we reach it" and "load it" is not a detail: it puts the launcher in
 * front of an operator, saying nothing is being recorded, about a backend whose
 * dashboard would have rendered perfectly. Measured on this machine the day TLS
 * was turned on, and it cost an evening.
 *
 * `net.fetch` goes through Chromium's stack, so one authority answers both
 * questions. Wrapped rather than passed by reference because it needs its
 * receiver, and it is only valid after `app` is ready — which every caller is.
 */
const probeFetch = (input, init) => net.fetch(input, init);

/** How often the launcher re-probes while it is on screen.
 *
 * Only ever runs when the backend is known to be down, so it is polling a
 * refused connection on loopback — which costs approximately nothing. Three
 * seconds is short enough that starting the backend by hand in another window
 * feels immediate. */
const LAUNCHER_POLL_MS = 3000;

const state = {
  tray: null,
  main: null,
  mini: null,
  quitting: false,
  elevated: false,
  launcherTimer: null,
  pinTimer: null,
  /** Set while the main window is showing the local launcher rather than the
   *  app, which is the only time the poll above should run. */
  showingLauncher: false,
};

const store = new Store(path.join(app.getPath("userData"), "windows.json"), {
  miniOpacity: 1,
  miniAlwaysOnTop: true,
  miniOpen: false,
  mainMaximized: false,
});

const deduper = notifications.createDeduper();
const pinKeeper = pin.createPinKeeper();

/** The version the preload hands the page. Read from the manifest rather than
 *  hard-coded so the titlebar cannot claim a version that is not shipping. */
process.env.PCMON_SHELL_VERSION = app.getVersion();

// ---------------------------------------------------------------- identity

/** Windows will not show a notification from an application it cannot name.
 *
 * The AppUserModelID is how it names one. Packaged, it must match the id the
 * NSIS installer registers, or toasts are silently dropped — no error, no
 * window, nothing, which is a miserable thing to debug. Unpackaged, there is no
 * registered shortcut at all, and pointing it at `electron.exe` is what makes
 * notifications appear during development; they are attributed to Electron,
 * which is honest, because during development that is what is running. */
app.setAppUserModelId(app.isPackaged ? "com.pcmonitor.shell" : process.execPath);

// ------------------------------------------------------------------- state

/** Which window a message came from.
 *
 * Derived from the sender rather than from a flag baked into the window,
 * because the main window has two lives — it shows the local launcher when the
 * backend is down and the app when it is up — and the launcher page needs to
 * know which one it is looking at. The route cannot answer either: a main
 * window pointed at `/mini` is a legal thing to do. */
function windowRole(contents) {
  if (!contents) return "main";
  if (contents.getURL().startsWith("file://")) return "launcher";
  const owner = BrowserWindow.fromWebContents(contents);
  return owner && state.mini && owner.id === state.mini.id ? "mini" : "main";
}

/** What the compact window is *doing*, not what was last asked for.
 *
 * Those differ, which is the whole reason this is a function. Windows refuses a
 * runtime always-on-top request outright under conditions the app does not
 * control — see `applyAlwaysOnTop` — and reporting the stored preference would
 * paint the toggle on while the window sat behind everything else. A control
 * that lies about the thing it controls is worse than one that does nothing.
 *
 * The preference stays in the store and still governs the next launch, because
 * the constructor path is granted where the setter is refused. So a refusal
 * costs this session's float, not the setting.
 *
 * **That last sentence used to be the whole story and it was too comfortable.**
 * "The next launch" is a long time when the demotion did not come from a refused
 * request at all — another application going fullscreen strips the bit passively,
 * and nothing here noticed, so the window stayed demoted for the rest of the
 * session. `keepMiniPinned` below now walks that back at the polite level. What
 * this function does is unchanged: it still reports the window. */
function miniIsAlwaysOnTop() {
  if (state.mini && !state.mini.isDestroyed()) return state.mini.isAlwaysOnTop();
  return store.get("miniAlwaysOnTop") !== false;
}

/** Ask for always-on-top, and find out whether Windows granted it.
 *
 * **Measured, and it was shipping broken.** `setAlwaysOnTop(true)` at the
 * default `floating` level is *refused* while another application holds the
 * foreground as a fullscreen window — which on this machine is a game, and is
 * exactly when a floating readout is worth having. Refused meaning: the
 * `WS_EX_TOPMOST` bit does not appear, and if the window already had it from
 * its constructor, the call **clears** it. Verified out of process against
 * `GetWindowLong(GWL_EXSTYLE)`, so this is the window's real state and not
 * Electron misreporting: create-true then set-true left a window that had been
 * floating no longer floating, and off→set-true never came back on.
 *
 * Two calls do get through, and the choice between them is the decision here:
 *
 * - `focus()` then `setAlwaysOnTop(true)` — works, and steals the foreground
 *   from whatever the operator was doing to win an argument about z-order. For
 *   a control that is normally clicked *in* the compact window, which is
 *   therefore already focused, it would also be doing nothing most of the time
 *   and yanking focus exactly when the window is not the one being used.
 * - `setAlwaysOnTop(true, "screen-saver")` — works, and is only reached here
 *   after the polite level has already been turned down.
 *
 * So: ask politely, and escalate only on refusal. `windows.js` still creates
 * the window at `floating` and its argument for that stands — this is the
 * narrow case where the alternative to insisting is not floating at all. The
 * claim in that file's comment that *neither* level survives a fullscreen game
 * was too strong, and is corrected there.
 *
 * The read-back is immediate: `isAlwaysOnTop()` answers truthfully in the same
 * turn as the request, on both the granted and the refused path, measured at
 * 0ms. There is no settling delay to wait out. */
function applyAlwaysOnTop(window, on) {
  window.setAlwaysOnTop(!!on);
  if (!on || window.isAlwaysOnTop()) return window.isAlwaysOnTop();

  window.setAlwaysOnTop(true, "screen-saver");
  const granted = window.isAlwaysOnTop();
  logger.write(
    granted
      ? "floating always-on-top was refused; granted at the screen-saver level"
      : "always-on-top was refused at both levels; the window will not float",
  );
  return granted;
}

/** One tick of "is the compact window still doing what was asked of it".
 *
 * The policy is in `pin.js`, where a plain Node test can reach it and hold the
 * part that matters — that a tick can only ever ask at `floating`, never
 * escalate. This function is the two reads and the one call that policy needs,
 * and nothing else lives here.
 *
 * The re-read after the request is not ceremony. The request is refused while
 * another application holds the foreground as a fullscreen window, so "what we
 * asked for" and "what the window is" are different values on exactly the runs
 * this exists for, and it is the second one the page and the tray are owed. */
function keepMiniPinned() {
  const window = state.mini;
  const present = !!window && !window.isDestroyed();
  const floating = present ? window.isAlwaysOnTop() : null;

  const { level } = pinKeeper.plan({
    present,
    visible: present && window.isVisible(),
    preferred: store.get("miniAlwaysOnTop") !== false,
    floating,
  });
  if (level) window.setAlwaysOnTop(true, level);

  const settled = present && !window.isDestroyed() ? window.isAlwaysOnTop() : null;
  // Written down before it is broadcast, because the broadcast is transient and
  // this is the only record that survives the session. `track` speaks on a
  // transition and stays silent on the ticks between — see `pin.js`.
  const note = pinKeeper.track({ before: floating, asked: level, after: settled });
  if (note) logger.write(note);
  if (pinKeeper.settle(settled)) broadcast();
}

/** Bring the compact window to the front because somebody asked for it.
 *
 * **Called only after `focus()`, and the ordering is the entire mechanism.**
 * Measured on 2026-08-14 against a fullscreen Unreal title, both cases in the
 * same minute of the same session:
 *
 * - Launch-time restore, which shows the window without focusing it: the
 *   escalation to `screen-saver` was **refused**, and so was `floating` — the
 *   log line reads "refused at both levels".
 * - An explicit pin press, which arrives by IPC from a window the operator has
 *   just clicked in: `floating` refused, `screen-saver` **granted
 *   immediately**, and the window came back after 245 seconds and 51 refused
 *   polite re-asserts.
 *
 * So the thing that decides it is not the level, it is whether this process
 * holds the foreground when it asks. That is why this is a separate function
 * called from the summon paths rather than a handler on the `show` event: the
 * event fires inside `show()`, which is *before* `focus()`, and asserting there
 * asks from the background and is turned down.
 *
 * **The launch-time restore deliberately does not call this.** Winning that
 * case would mean taking the foreground from a fullscreen game at logon to put
 * a readout in front of it, which is worse than the problem — it can minimise
 * the game. So a restore stays polite, the keeper keeps asking at `floating`,
 * and the window comes back when the game lets go. What changed is that it is
 * no longer silent about it: the `LOST` line and its eventual `REGAINED` say
 * how long it took.
 */
function summonMini(window) {
  if (!window || window.isDestroyed()) return;
  const { escalate } = pin.planOnShow({
    preferred: store.get("miniAlwaysOnTop") !== false,
    floating: window.isAlwaysOnTop(),
  });
  if (escalate) applyAlwaysOnTop(window, true);
}

function shellState(contents) {
  return {
    window: windowRole(contents),
    version: app.getVersion(),
    packaged: app.isPackaged,
    elevated: state.elevated,
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    alwaysOnTop: miniIsAlwaysOnTop(),
    opacity: geometry.clampOpacity(store.get("miniOpacity")),
    hotkey: globalShortcut.isRegistered(HOTKEY) ? HOTKEY : null,
    backendUrl: ORIGIN,
    // Answered before the button is drawn, not after it is pressed. A start
    // button that turns out not to work is worse than an absent one with the
    // command printed beside it.
    canStartBackend: backend.resolveBackend().available,
    startCommand: backend.manualCommand(),
  };
}

/** Push state to every live window, and refresh the tray menu with it.
 *
 * Pushed rather than polled because every value in it changes only when this
 * process changes it. The tray menu is rebuilt alongside, or its checkmarks
 * drift away from what the windows are showing — two places claiming different
 * things about one setting is worse than either being wrong. */
function broadcast() {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send("shell:state", shellState(window.webContents));
    }
  }
  buildTray();
}

// ----------------------------------------------------------------- windows

function loadApp(window, route) {
  return window.loadURL(`${ORIGIN}${route}`);
}

/** Show the local "the backend is not answering" page.
 *
 * Local, and it has to be: a page served by the backend cannot tell anyone the
 * backend is down. This is the one screen in the whole project that is not
 * served by the thing it describes, which is exactly why it is a static file
 * with its palette inlined rather than anything that fetches. */
async function showLauncher(detail) {
  if (!state.main || state.main.isDestroyed()) return;
  state.showingLauncher = true;
  await state.main.loadFile(LAUNCHER, {
    // Read by the page for its first paint, so the window does not flash an
    // empty panel before the first probe result arrives over IPC.
    query: { url: ORIGIN, detail: detail || "" },
  });
  startLauncherPoll();
}

/** Keep asking, and swap to the app the moment it answers.
 *
 * The operator may fix this from anywhere — the button on the launcher, a
 * terminal, a Scheduled Task that was simply slower to start than this app
 * was. None of those tell us, so this asks. */
function startLauncherPoll() {
  stopLauncherPoll();
  state.launcherTimer = setInterval(async () => {
    if (!state.showingLauncher) return stopLauncherPoll();
    const result = await health.probe(ORIGIN, probeFetch);
    if (!health.shouldLoadApp(result.verdict)) {
      // Still down. Tell the page what we learned so its detail line stays
      // current rather than freezing on the first error.
      if (state.main && !state.main.isDestroyed()) {
        state.main.webContents.send("shell:probe-result", result);
      }
      return;
    }
    stopLauncherPoll();
    state.showingLauncher = false;
    await loadApp(state.main, "/");
  }, LAUNCHER_POLL_MS);
  if (state.launcherTimer.unref) state.launcherTimer.unref();
}

function stopLauncherPoll() {
  if (state.launcherTimer) clearInterval(state.launcherTimer);
  state.launcherTimer = null;
}

/** Armed once for the life of the process, not per window.
 *
 * The compact window is opened, hidden and closed repeatedly, and a timer whose
 * lifetime had to track that is a timer that eventually leaks or stops. This one
 * no-ops when there is nothing to check — two property reads — so paying for it
 * while `/mini` is closed is cheaper than the bookkeeping that would avoid it. */
function startPinKeeper() {
  if (state.pinTimer) return;
  state.pinTimer = setInterval(keepMiniPinned, pin.REASSERT_MS);
  if (state.pinTimer.unref) state.pinTimer.unref();
}

async function createMainWindow() {
  const window = windows.createMain(store, ORIGIN);
  state.main = window;

  window.once("ready-to-show", () => window.show());

  /** A load that failed at the network level.
   *
   * This is the second of the two backend-down cases and the one that is easy
   * to miss: the first is "down when the app launched", handled below by
   * probing before the first navigation. This is "down by the time a load was
   * attempted" — a reload, or a backend that died between the probe and the
   * navigation. Both have to end at the launcher, or the window shows
   * Chromium's own `ERR_CONNECTION_REFUSED` page, which is a blank window with
   * a dinosaur on it.
   *
   * Sub-frame failures are ignored: an image or a favicon that 404s is not the
   * app failing to load, and treating it as such would throw away a working
   * dashboard. */
  window.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ERR_ABORTED, a navigation we replaced */) return;
    if (url.startsWith("file://")) return; // the launcher itself failing; nowhere to fall back to
    logger.write(`load failed (${code} ${description}) — showing the launcher`);
    showLauncher(`${description} while loading ${url}`);
  });

  /** Close hides. The tray menu quits.
   *
   * Alerting is unaffected either way — that is the whole point of the backend
   * owning evaluation — but a window that disappears for good on a stray click
   * is one nobody leaves open, and this dashboard is meant to be left open. */
  window.on("close", (event) => {
    if (state.quitting) return;
    event.preventDefault();
    window.hide();
  });

  const result = await health.probe(ORIGIN, probeFetch);
  if (health.shouldLoadApp(result.verdict)) {
    // Including `unauthorized`: the backend is up and answering correctly, and
    // the page carries the token gate, which is the only thing that can fix it.
    // A start button here would offer to solve a problem nobody has.
    await loadApp(window, "/");
  } else {
    await showLauncher(result.detail);
  }

  // Belt as well as braces, and the braces are the interesting half.
  // `ready-to-show` above is what avoids a frame of empty window before the
  // first paint, but it is an *optimisation* and the app must not depend on it:
  // if it never fires — and it is a Chromium signal, not a promise this code
  // controls — the result is a process with a tray icon and no window, which is
  // the blank-window failure the brief opens this section by ruling out. So the
  // load completing also shows it. `show()` on a visible window is a no-op.
  if (!window.isDestroyed()) window.show();
  return window;
}

async function openMini({ focus = true } = {}) {
  if (state.mini && !state.mini.isDestroyed()) {
    state.mini.show();
    if (focus) {
      state.mini.focus();
      summonMini(state.mini);
    }
    return state.mini;
  }

  // Checked before the window is created rather than after it fails to load.
  // A 300×260 launcher is not a useful screen, and two windows both saying the
  // backend is down is one more than the fact deserves.
  const result = await health.probe(ORIGIN, probeFetch);
  if (!health.shouldLoadApp(result.verdict)) {
    logger.write("not opening /mini: the backend is not answering");
    if (state.main && !state.main.isDestroyed()) {
      state.main.show();
      state.main.focus();
    }
    return null;
  }

  const window = windows.createMini(store, ORIGIN);
  state.mini = window;
  const reveal = () => {
    if (window.isDestroyed()) return;
    window.show();
    if (focus) {
      window.focus();
      // After the focus, never before it — `summonMini` explains why that is
      // the difference between granted and refused.
      summonMini(window);
    }
  };
  // Same reasoning as the main window: `ready-to-show` is the tidy path, the
  // load completing is the guarantee.
  window.once("ready-to-show", reveal);
  window.on("close", (event) => {
    if (state.quitting) return;
    event.preventDefault();
    window.hide();
    store.set({ miniOpen: false });
    broadcast();
  });
  window.on("show", () => {
    store.set({ miniOpen: true });
    // Politely, and only politely. The escalation lives in `summonMini`, which
    // runs after `focus()` — see there for why the ordering is the whole thing.
    keepMiniPinned();
  });
  window.webContents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    // Nowhere sensible to fall back to at this size, and the main window is
    // already the place that explains a missing backend.
    window.destroy();
    state.mini = null;
  });

  await loadApp(window, "/mini");
  reveal();
  store.set({ miniOpen: true });
  broadcast();
  return window;
}

/** Summon or dismiss, which is what a global hotkey should do.
 *
 * Visible and focused means the operator is looking at it and pressed the key
 * to make it go away. Visible but behind something means they pressed it to
 * find it. Those are different intents and the same keystroke, and getting it
 * wrong makes the hotkey feel broken. */
async function toggleMini() {
  if (state.mini && !state.mini.isDestroyed() && state.mini.isVisible()) {
    if (state.mini.isFocused()) {
      state.mini.hide();
      store.set({ miniOpen: false });
    } else {
      state.mini.show();
      state.mini.focus();
      summonMini(state.mini);
    }
    return;
  }
  await openMini();
}

function showMain() {
  if (!state.main || state.main.isDestroyed()) return;
  if (state.main.isMinimized()) state.main.restore();
  state.main.show();
  state.main.focus();
}

// -------------------------------------------------------------------- tray

function trayImage() {
  const image = nativeImage.createFromPath(path.join(__dirname, "build", "icon.png"));
  // 16px is the tray's logical size; Windows scales from there for high-DPI.
  // Handing it a 512px source produces a blurred smear on some machines.
  return image.isEmpty() ? image : image.resize({ width: 16, height: 16 });
}

function buildTray() {
  if (!state.tray) return;
  const login = app.getLoginItemSettings();
  const menu = Menu.buildFromTemplate([
    { label: "Dashboard", click: showMain },
    {
      label: "Compact readout",
      click: () => {
        toggleMini();
      },
    },
    { type: "separator" },
    {
      label: "Launch at login",
      type: "checkbox",
      checked: login.openAtLogin,
      // Refused unpackaged, because the login item would point at
      // `electron.exe` with this project's path as an argument — which would
      // start something odd at every logon and keep doing it after the checkout
      // moved. Disabled and labelled rather than silently ignored.
      enabled: app.isPackaged,
      click: (item) => setOpenAtLogin(item.checked),
    },
    { type: "separator" },
    {
      // Says what it costs, because the honest answer is "nothing that
      // matters" and an operator who believes otherwise will leave a window
      // open they do not want.
      label: "Quit (alerting continues)",
      click: () => {
        state.quitting = true;
        app.quit();
      },
    },
  ]);
  state.tray.setContextMenu(menu);
  state.tray.setToolTip(
    state.elevated
      ? "PCMonitor — running elevated, which it should not be"
      : `PCMonitor — ${ORIGIN}`,
  );
}

function createTray() {
  state.tray = new Tray(trayImage());
  state.tray.on("click", showMain);
  buildTray();
}

function setOpenAtLogin(enabled) {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({
    openAtLogin: enabled,
    path: process.execPath,
    args: [],
  });
  broadcast();
}

// --------------------------------------------------------------------- ipc

/** Everything arriving here is untrusted, including from our own page.
 *
 * The renderer loads over plain HTTP from a server on this machine. That is a
 * short chain and a local one, but it is still a chain, and the functions on
 * the other side of these handlers position windows and spawn processes. So:
 * every payload is validated, every window handle is resolved from the sender
 * rather than taken as an argument, and the one genuinely privileged call is
 * refused unless it came from the local file.
 */
function senderWindow(event) {
  return BrowserWindow.fromWebContents(event.sender);
}

function registerIpc() {
  ipcMain.handle("shell:get-state", (event) => shellState(event.sender));

  ipcMain.handle("shell:probe", () => health.probe(ORIGIN, probeFetch));

  /** The only handler that starts a process, and the only one with a caller
   *  check.
   *
   * The launcher is a local file this app ships; the app itself is a page
   * fetched over HTTP. Those deserve different trust, and the difference is
   * free to enforce here because only one of them has any use for this. Note
   * the check is on this side of the bridge rather than in `preload.js` — a
   * guard inside the thing being guarded is not a guard. */
  ipcMain.handle("shell:start-backend", (event) => {
    if (!event.sender.getURL().startsWith("file://")) {
      logger.write("refused start-backend from a remote page");
      return { started: false, detail: "not permitted from this page" };
    }
    const result = backend.startBackend();
    logger.write(`start backend: ${result.detail}`);
    return result;
  });

  ipcMain.on("shell:notify", (event, payload) => {
    const shaped = notifications.sanitize(payload);
    if (!shaped) return;
    // Both windows hold their own socket and will both report this. See
    // `notifications.js` — the dedupe has to be here because this is the only
    // place that can see both.
    if (!deduper.accept(shaped.key)) return;
    if (!Notification.isSupported()) return;

    const toast = new Notification({
      title: shaped.title,
      body: shaped.body,
      silent: shaped.silent,
      urgency: shaped.urgency,
    });
    // Clicking a fault should land on the thing that shows it.
    toast.on("click", showMain);
    toast.show();
    void event;
  });

  ipcMain.on("shell:minimize", (event) => senderWindow(event)?.minimize());

  ipcMain.on("shell:toggle-maximize", (event) => {
    const window = senderWindow(event);
    if (!window) return;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });

  /** Closes the window that asked. For the main window that means hiding to
   *  the tray, which its own `close` handler does — this deliberately goes
   *  through `close()` rather than `hide()` so there is one implementation of
   *  what closing means, whether it came from this button or from anywhere
   *  else. */
  ipcMain.on("shell:close", (event) => senderWindow(event)?.close());

  ipcMain.on("shell:open-mini", () => {
    toggleMini();
  });

  ipcMain.on("shell:set-always-on-top", (_event, on) => {
    // The preference is stored as asked; what the window managed to do is read
    // back out of the window by `shellState`. Storing the request and reporting
    // the result is deliberate — see `applyAlwaysOnTop`.
    store.set({ miniAlwaysOnTop: !!on });
    if (state.mini && !state.mini.isDestroyed()) applyAlwaysOnTop(state.mini, !!on);
    broadcast();
  });

  ipcMain.on("shell:set-opacity", (_event, value) => {
    const opacity = geometry.clampOpacity(Number(value));
    store.set({ miniOpacity: opacity });
    if (state.mini && !state.mini.isDestroyed()) state.mini.setOpacity(opacity);
    broadcast();
  });

  ipcMain.on("shell:set-open-at-login", (_event, on) => setOpenAtLogin(!!on));

  ipcMain.on("shell:open-external", (_event, url) => {
    // Only ever a web link, and only ever to the system browser. `openExternal`
    // will happily launch a `file:` or a protocol handler otherwise, which is a
    // way to run something from a page.
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
  });
}

// --------------------------------------------------------------- lifecycle

/** One instance. A second launch — from the Start menu, or from the login item
 *  racing a shortcut — surfaces the window that already exists rather than
 *  opening a second dashboard onto the same backend. */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showMain);

  app.whenReady().then(async () => {
    state.elevated = isElevated();
    // One line per launch, so a log covering an incident says which build was
    // running and whether it was elevated without anyone having to remember.
    logger.write(`shell ${app.getVersion()} started (packaged: ${app.isPackaged})`);
    if (state.elevated) {
      // Said here as well as on the titlebar. Only LHM needs Administrator;
      // this process makes HTTP calls to loopback.
      logger.write(
        "this shell is running ELEVATED. Only Libre Hardware Monitor needs " +
          "Administrator — restart this app as a normal user.",
      );
    }

    registerIpc();
    createTray();
    startPinKeeper();

    if (!globalShortcut.register(HOTKEY, toggleMini)) {
      // Something else on this machine owns it. A hotkey is a convenience, and
      // failing to get one is not a reason to refuse to start — the tray icon
      // and the titlebar button both still summon `/mini`. `shellState`
      // reports null so the UI can say so rather than advertise a key that
      // does nothing.
      logger.write(`could not register ${HOTKEY}; something else has it`);
    }

    if (process.argv.includes("--selftest")) {
      // Kept out of this file entirely. See `tests/selftest.js` for what it
      // asserts and why it has to run inside a real Electron process.
      await require("./tests/selftest").run({
        state,
        store,
        deduper,
        openMini,
        createMainWindow,
        shellState,
        origin: ORIGIN,
      });
      return;
    }

    await createMainWindow();
    if (store.get("miniOpen")) await openMini({ focus: false });
    broadcast();
  });

  // Windows hide rather than close, so this is reached only after a real quit
  // has already been decided. It exists to stop the default behaviour — which
  // is to quit when the last window closes — from ever applying to a tray app.
  app.on("window-all-closed", () => {
    if (state.quitting) app.quit();
  });

  app.on("before-quit", () => {
    state.quitting = true;
    stopLauncherPoll();
    if (state.pinTimer) clearInterval(state.pinTimer);
    state.pinTimer = null;
    store.flush();
  });

  app.on("will-quit", () => globalShortcut.unregisterAll());
}
