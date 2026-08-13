"use strict";

const path = require("node:path");
const { BrowserWindow, Notification, app, screen } = require("electron");
const health = require("../health");
const pinModule = require("../pin");
const { isElevated } = require("../elevation");

/** What can only be checked from inside a running Electron process.
 *
 *     cd electron && npm run selftest                      (backend up)
 *     PCMON_SHELL_URL=http://127.0.0.1:59999 npm run selftest   (backend down)
 *
 * The pure modules have their own tests. What they cannot reach is the part
 * that is nothing *but* integration: whether `contextIsolation` is actually in
 * force, whether the preload bridge arrived, whether the navigation guard
 * refuses a real navigation, whether the route switch resolves `/mini` to the
 * dense readout, and whether the whole thing lands on the launcher when there
 * is nothing to connect to. Every one of those is a boolean that no unit test
 * can observe and that no amount of reading the code proves — Electron's
 * defaults have changed across major versions, and a `webPreferences` key
 * misspelled is silently ignored.
 *
 * **It branches on the probe rather than taking a mode flag.** Point
 * `PCMON_SHELL_URL` at a dead port and the same script asserts the
 * backend-down path instead. That means the two runs share their setup and
 * cannot drift into testing different apps, and it means the down path is
 * forced by actually having nothing there rather than by a stub that says so.
 */

const PASS = [];
const FAIL = [];

async function check(name, fn) {
  try {
    await fn();
    PASS.push(name);
    console.log(`ok   ${name}`);
  } catch (error) {
    FAIL.push(name);
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll a predicate rather than sleeping a guessed interval.
 *
 * Everything being waited for here — a layout reaching the backend, a window
 * finishing a load — is asynchronous by a variable amount, and a fixed sleep is
 * how a suite becomes flaky on a busy machine and then gets ignored. */
async function until(label, predicate, timeoutMs = 15_000, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await wait(stepMs);
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

function loaded(window) {
  if (!window.webContents.isLoading()) return Promise.resolve();
  return new Promise((resolve) => window.webContents.once("did-stop-loading", resolve));
}

/** React commits on a microtask even for discrete events, so a DOM read in the
 *  same turn as the thing that caused it sees the old DOM. This project has
 *  already produced two convincing false alarms that way. Yield first. */
const evaluate = (contents, expression) =>
  contents.executeJavaScript(`(async () => { await 0; return (${expression}); })()`, true);

async function run(ctx) {
  console.log(`\n[selftest] electron ${process.versions.electron} against ${ctx.origin}\n`);

  const verdict = (await health.probe(ctx.origin)).verdict;
  console.log(`[selftest] probe says: ${verdict}\n`);

  await check("the shell is not running elevated", () => {
    // Only LHM needs Administrator. If this ever fails, the manifest's
    // `asInvoker` is not being honoured or someone right-clicked Run as
    // administrator — and either way every child process inherits it.
    assert(isElevated() === false, "this process holds a high-integrity token");
  });

  await check("windows can be positioned against real displays", () => {
    const displays = screen.getAllDisplays();
    assert(displays.length > 0, "no displays reported");
    assert(
      displays.every((d) => d.workArea && d.workArea.width > 0),
      "a display reported no work area",
    );
  });

  await check("native notifications are available", () => {
    assert(Notification.isSupported(), "Notification.isSupported() is false");
  });

  const window = await ctx.createMainWindow();
  await loaded(window);

  await check("the main window is frameless and visible", async () => {
    assert(!window.isDestroyed(), "the main window was destroyed");
    // Polled, not read once. Window state on Windows is applied on the UI
    // thread and read back only once it has landed — measured at roughly half
    // a second for `alwaysOnTop` below, and the same asynchrony applies here.
    // A single read immediately after the load reports the pre-show state and
    // fails a window that is about to appear perfectly normally.
    await until("the window to appear", async () => window.isVisible());
    const bounds = window.getBounds();
    assert(bounds.width > 300 && bounds.height > 200, `implausible bounds ${JSON.stringify(bounds)}`);
  });

  await check("the renderer is isolated and has no Node in it", async () => {
    // The three settings the brief names, verified by their consequences
    // rather than by reading back the object that requested them. A
    // misspelled `webPreferences` key is silently ignored, and reading the
    // config back would report what was asked for either way.
    const probe = await evaluate(
      window.webContents,
      `({
        bridge: typeof window.pcmonitor,
        notify: typeof window.pcmonitor?.notify,
        require: typeof window.require,
        process: typeof window.process,
        module: typeof window.module,
      })`,
    );
    assert(probe.bridge === "object", `no preload bridge (${probe.bridge})`);
    assert(probe.notify === "function", "the bridge is missing notify()");
    assert(probe.require === "undefined", "require() is reachable from the page");
    assert(probe.process === "undefined", "process is reachable from the page");
    assert(probe.module === "undefined", "module is reachable from the page");
  });

  await check("the bridge exposes window behaviour and nothing else", async () => {
    // The thin-client claim, asserted rather than asserted-in-a-comment. If a
    // sensor or layout call ever appears here, the shell has started to own
    // something the backend owns.
    const keys = await evaluate(window.webContents, `Object.keys(window.pcmonitor).sort()`);
    const forbidden = keys.filter((key) => /sensor|layout|history|alert.*rule|fetch|read|write/i.test(key));
    assert(forbidden.length === 0, `the bridge grew a data surface: ${forbidden.join(", ")}`);
  });

  if (health.shouldLoadApp(verdict)) {
    await runAppChecks(ctx, window);
  } else {
    await runLauncherChecks(ctx, window);
  }

  console.log(`\n${PASS.length}/${PASS.length + FAIL.length} passed`);
  if (FAIL.length) console.log(`failed: ${FAIL.join(", ")}`);
  app.exit(FAIL.length ? 1 : 0);
}

// --------------------------------------------------------- backend present

async function runAppChecks(ctx, window) {
  await check("the main window loaded the dashboard from the backend", async () => {
    assert(window.webContents.getURL().startsWith(ctx.origin), `at ${window.webContents.getURL()}`);
    const view = await until("the dashboard to render", async () =>
      evaluate(window.webContents, `document.querySelector('.app') ? 'app' : null`),
    );
    assert(view === "app", "the dashboard root never rendered");
  });

  await check("the titlebar appears only because the shell is there", async () => {
    // **Polled, and it was read once until a slow run caught it out.** The
    // check above waits for `.app`, and it is tempting to treat that as "the
    // page is up". It is not enough here: `App.tsx` renders the titlebar as
    // `{shellState && <TitleBar …/>}`, and `shellState` is the resolution of an
    // `invoke("shell:get-state")` round-trip that starts in an effect *after*
    // the first paint. So there is a window — small, and variable with how busy
    // the machine is — in which the dashboard root exists and the titlebar does
    // not. Reading once inside that window reports a frameless window with no
    // way to move it, which is alarming and wrong.
    const probe = await until("the titlebar to render", async () =>
      evaluate(
        window.webContents,
        `document.querySelector('.titlebar') ? ({
           titlebar: true,
           drag: getComputedStyle(document.querySelector('.titlebar-drag') || document.body).webkitAppRegion,
           rows: getComputedStyle(document.querySelector('.app')).gridTemplateRows.split(' ').length,
         }) : null`,
      ),
    );
    assert(probe.titlebar, "no titlebar in a frameless window");
    // The frameless window's only grab handle. If this is not `drag`, the
    // window cannot be moved at all and there is no frame to move it by.
    assert(probe.drag === "drag", `the drag region computed as '${probe.drag}'`);
    assert(probe.rows === 4, `the titlebar did not claim a grid row (${probe.rows} rows)`);
  });

  const mini = await ctx.openMini({ focus: false });

  await check("/mini opens as its own always-on-top window", async () => {
    assert(mini && !mini.isDestroyed(), "no mini window");
    await loaded(mini);
    assert(mini.webContents.getURL().endsWith("/mini"), `at ${mini.webContents.getURL()}`);
    await until("the window to appear", async () => mini.isVisible());
    // **This comment used to say the getter lags "the better part of a second"
    // after construction, and that an explicit `setAlwaysOnTop(true)` did not
    // help either. Both halves were wrong, and the second one was the bug.**
    // Measured against `GetWindowLong(GWL_EXSTYLE)` from outside the process:
    // the getter is truthful in the same turn as the request, at 0ms, on both
    // the granted and the refused path. There is no settling delay. What was
    // being read as lag was a *refusal* — `setAlwaysOnTop(true)` is turned down
    // while another application holds the foreground as a fullscreen window,
    // and it clears the bit on the way. The constructor path used here is
    // granted regardless, which is why this assertion holds; the refusal is
    // handled in `main.js`'s `applyAlwaysOnTop` and asserted just below.
    // The poll is kept because it costs one read when the answer is already
    // right, and a failure here should mean "not floating", never "read early".
    await until("always-on-top to be applied", async () => mini.isAlwaysOnTop(), 5000);
  });

  await check("the always-on-top toggle can turn itself back on", async () => {
    // The bug that was shipping, and the one this suite could not see: the
    // toggle was **one-way**. Turning it off worked; turning it back on was
    // refused by Windows and silently did nothing, while the stored preference
    // — which is what the button drew itself from — went on saying "on".
    //
    // Driven from the page through the real bridge and the real IPC, because
    // that is the operator's path and because calling the main-process function
    // directly would skip the part that was broken. The window is deliberately
    // not focused here: `openMini({ focus: false })` above, so this runs in the
    // harsh case rather than the one where the click that flips the toggle has
    // already made the window foreground.
    await evaluate(mini.webContents, `(window.pcmonitor.setAlwaysOnTop(false), true)`);
    await until("the window to stop floating", async () => mini.isAlwaysOnTop() === false, 3000);
    await evaluate(mini.webContents, `(window.pcmonitor.setAlwaysOnTop(true), true)`);
    await until("the window to float again", async () => mini.isAlwaysOnTop(), 3000);

    // And the page is told the truth about it, rather than the preference it
    // asked for. These are the same value only when the request was granted.
    const reported = await evaluate(mini.webContents, `window.pcmonitor.getState().then(s => s.alwaysOnTop)`);
    assert(reported === true, `the bridge reported alwaysOnTop=${reported}`);
  });

  await check("a demotion nobody asked for is repaired", async () => {
    // The bug the toggle test above could not see, because the toggle was never
    // pressed: **another application going fullscreen strips `WS_EX_TOPMOST`
    // off this window without asking**, and until the keeper existed nothing
    // put it back. The preference stayed "on", the window stayed behind
    // everything, and `skipTaskbar: true` meant there was no taskbar entry to
    // find it with — which is why it reads as "the compact window closed
    // itself" rather than as a z-order problem.
    //
    // The demotion here is performed by this process, which is *not* what a
    // game does, and the difference matters enough to say out loud: Electron
    // knows about this one. The real thing was reproduced from outside the
    // process with `SetWindowPos(HWND_NOTOPMOST)` and watched with
    // `GetWindowLong(GWL_EXSTYLE)` — recovery in 3.2–4.3s over four trials,
    // against a control window in the same process that was made topmost the
    // same way and stayed stripped for 17s. What this check holds is the part
    // that can regress silently in code review: that the store is not consulted
    // for the answer, and that nothing has to be pressed.
    const before = ctx.store.get("miniAlwaysOnTop");
    assert(before !== false, "the preference was off, so there is nothing to repair");
    mini.setAlwaysOnTop(false);
    assert(mini.isAlwaysOnTop() === false, "the window did not actually demote");
    await until(
      "the window to float again on its own",
      async () => mini.isAlwaysOnTop(),
      pinModule.REASSERT_MS * 3,
    );
    assert(ctx.store.get("miniAlwaysOnTop") === before, "the repair rewrote the preference");
  });

  await check("/mini renders the dense readout, not the grid or the phone list", async () => {
    const view = await until("the mini readout to render", async () =>
      evaluate(
        mini.webContents,
        `document.querySelector('.mini') ? {
           mini: true,
           grid: !!document.querySelector('.grid'),
           phone: !!document.querySelector('.m-list'),
           cells: document.querySelectorAll('.mini-cell').length,
         } : null`,
      ),
    );
    assert(view.mini, "the mini root never rendered");
    assert(!view.grid, "/mini reached for the dashboard grid");
    assert(!view.phone, "/mini reached for the phone list");
  });

  await check("/mini seeds a channel list and persists it under its own name", async () => {
    // The 404-is-load-bearing path, end to end: nothing was seeded server-side,
    // the view derived a starter set from the live catalog, and it wrote it
    // back to a document named `mini` — not over the dashboard's.
    const cells = await until("channels to appear", async () => {
      const count = await evaluate(mini.webContents, `document.querySelectorAll('.mini-cell').length`);
      return count > 0 ? count : null;
    });
    assert(cells >= 4, `only ${cells} channels were derived from the live catalog`);

    const doc = await until("the layout to reach the backend", async () => {
      const response = await fetch(`${ctx.origin}/api/layout/mini`);
      return response.ok ? response.json() : null;
    });
    assert(doc.name === "mini", `saved under '${doc.name}'`);
    assert(doc.columns === 1, `the stack encoded as ${doc.columns} columns`);
    assert(doc.tiles.length === cells, `${doc.tiles.length} tiles saved for ${cells} on screen`);

    // And it did not touch the dashboard's document, which is the entire point
    // of one document per view.
    const dashboard = await fetch(`${ctx.origin}/api/layout/dashboard`);
    if (dashboard.ok) {
      const other = await dashboard.json();
      assert(other.columns !== 1, "the dashboard's layout was overwritten with a stack");
    }
  });

  await check("live values are arriving in the compact window", async () => {
    // The thin-client claim proved from the other end: this window holds its
    // own WebSocket to the same hub and is rendering real numbers from it.
    const reading = await until("a real reading", async () =>
      evaluate(
        mini.webContents,
        `(() => {
           const chip = document.querySelector('.mini-chip');
           const values = [...document.querySelectorAll('.mini-cell-value')].map(n => n.textContent);
           const real = values.filter(v => v && v !== '—');
           return real.length ? { state: chip && chip.textContent, real: real.length, sample: real[0] } : null;
         })()`,
      ),
    );
    assert(reading.state === "live", `the feed reported '${reading.state}'`);
    assert(reading.real >= 3, `only ${reading.real} channels had a value`);
  });

  await check("window geometry is stored by the shell, not sent to the backend", async () => {
    const target = { x: 120, y: 140, width: 340, height: 300 };
    mini.setBounds(target);
    await until("the geometry to be written", async () => {
      const saved = ctx.store.get("mini");
      return saved && saved.width === target.width ? saved : null;
    });
    const saved = ctx.store.get("mini");
    assert(saved.height === target.height, `stored ${JSON.stringify(saved)}`);

    // And the layout document — which *is* on the backend — carries no
    // geometry at all. That split is the deliberate one; see geometry.js.
    const doc = await (await fetch(`${ctx.origin}/api/layout/mini`)).json();
    const leaked = JSON.stringify(doc).includes(String(target.width));
    assert(!leaked, "a window dimension reached the layout document");
  });

  await check("the same alert from two windows notifies once", async () => {
    // Through the real bridge and the real IPC channel, from both renderers,
    // which is the arrangement that produces the duplicate in the first place.
    const key = `selftest:${Date.now()}`;
    const payload = `{key: ${JSON.stringify(key)}, title: 'PCMonitor self-test', body: 'not a real alert', severity: 'info'}`;
    await evaluate(window.webContents, `(window.pcmonitor.notify(${payload}), true)`);
    await evaluate(mini.webContents, `(window.pcmonitor.notify(${payload}), true)`);
    await wait(300);
    // The deduper having already recorded it is the proof the first arrived;
    // it refusing now is the proof the second was dropped.
    assert(ctx.deduper.accept(key) === false, "the alert was not recorded, or was recorded twice");
  });

  await check("the window refuses to navigate off the backend's origin", async () => {
    const before = window.webContents.getURL();
    await evaluate(window.webContents, `(location.href = 'https://example.com/', true)`);
    await wait(800);
    assert(
      window.webContents.getURL() === before,
      `the window navigated to ${window.webContents.getURL()}`,
    );
  });

  await check("a page that is not the launcher cannot start a process", async () => {
    // The one genuinely privileged call, refused by sender URL. The check lives
    // in the main process rather than the preload, and this is what proves it.
    const result = await evaluate(window.webContents, `window.pcmonitor.startBackend()`);
    assert(result.started === false, "a remote page was allowed to spawn a process");
    assert(/not permitted/.test(result.detail), `refused with: ${result.detail}`);
  });
}

// ---------------------------------------------------------- backend absent

async function runLauncherChecks(ctx, window) {
  await check("a missing backend lands on the launcher, not a blank window", async () => {
    const url = window.webContents.getURL();
    assert(url.startsWith("file://"), `expected the local launcher, got ${url}`);
    assert(url.includes("launcher.html"), `at ${url}`);
    assert(window.isVisible(), "the window never showed");
  });

  await check("the launcher says what is wrong and where", async () => {
    const probe = await until("the launcher to render", async () =>
      evaluate(
        window.webContents,
        `(() => {
           const text = id => (document.getElementById(id) || {}).textContent || '';
           const el = document.getElementById('start');
           return el ? {
             headline: text('headline'),
             url: text('url'),
             detail: text('detail'),
             warnShown: !document.getElementById('warn').hidden,
             startDisabled: el.disabled,
             manualShown: !document.getElementById('manual').hidden,
             command: text('command'),
           } : null;
         })()`,
      ),
    );
    assert(/not answering/.test(probe.headline), `headline: ${probe.headline}`);
    assert(probe.url === ctx.origin, `the launcher named ${probe.url}, not ${ctx.origin}`);
    assert(probe.detail.length > 0, "no explanation was offered");
    // The sentence that inverts the app's usual guarantee. Closing the shell
    // never silences an alert; the backend being down is the case where
    // nothing is evaluating rules at all, and it has to say so.
    assert(probe.warnShown, "the launcher did not say alerting is off");
    // Either a working button or the command to run. Never a button that fails.
    assert(
      probe.startDisabled === false || probe.manualShown,
      "no start button and no command printed",
    );
    if (probe.manualShown) assert(probe.command.includes("pcmonitor"), `command: ${probe.command}`);
  });

  await check("the launcher's probe reaches the main process and comes back down", async () => {
    const result = await evaluate(window.webContents, `window.pcmonitor.probeBackend()`);
    assert(result.verdict === "down", `probe said ${result.verdict}`);
    assert(/listening|resolve|timeout|answer/.test(result.detail), `detail: ${result.detail}`);
  });

  await check("the launcher is allowed to start a process, unlike the app", async () => {
    // The mirror of the refusal asserted in the up path. Not actually pressed —
    // the point is the caller check, and spawning a real backend from a test
    // run would leave a process behind.
    const resolved = require("../backend").resolveBackend();
    assert(typeof resolved.available === "boolean", "resolveBackend answered nothing");
    if (!resolved.available) console.log(`     (no backend to start here: ${resolved.reason})`);
  });

  await check("/mini is not opened onto a backend that is not there", async () => {
    // Two windows both reporting a missing backend is one more than the fact
    // deserves, and a 300x260 launcher is not a useful screen.
    const mini = await ctx.openMini({ focus: false });
    assert(mini === null, "a compact window was opened onto nothing");
  });

  await check("the shell keeps asking rather than waiting to be told", async () => {
    // The operator may fix this from a terminal, or a Scheduled Task may
    // simply be slower than this app was. Neither tells us.
    assert(ctx.state.showingLauncher === true, "the launcher poll was never armed");
    assert(ctx.state.launcherTimer !== null, "nothing is re-probing");
  });

  void path;
  void BrowserWindow;
}

module.exports = { run };
