# Code map

Every file in the project and what it is for. Split out of
[CLAUDE.md](../CLAUDE.md), which keeps only the top-level shape. The reasoning
behind these files is in [decisions.md](decisions.md); the things that have
already gone wrong in them are in [traps.md](traps.md).

```
backend/pcmonitor/
  config.py      pydantic-settings; env prefix PCMON_, or backend/.env
  auth.py        shared-token check for /api and /ws; loopback exemption
  mdns.py        publishes pcmonitor.local + _http._tcp; never fatal
  models.py      Reading, Frame, Unit/HardwareType/SensorType, sensor_key()
  parsing.py     LHM display-string -> (float, Unit)
  derived.py     computed sensors (deltas, totals)
  poller.py      poll loop, Health, staleness watchdog
  hub.py         WebSocket fan-out, per-client subset + rate
  recorder.py    raw payload capture (JSONL)
  storage.py     packed-frame SQLite, tiers, retention, history queries
  statics.py     constant-sensor detection
  crash.py       boot time, Kernel-Power 41, gap classification
  export.py      CSV writing: what a null is, what a gap looks like, filenames
  layout.py      per-view dashboard layouts (JSON store, atomic replace)
  proactor.py    swallows one Windows asyncio teardown traceback, counts it
  app.py         FastAPI, /api/*, /ws, serves frontend/dist with SPA fallback
  sources/       base, lhm, nvml, synthetic, replay
  alerts/        rules.py (model + JSON store), engine.py (state machine),
                 baseline.py (drift), processes.py (snapshot), notify.py (ntfy)
  static/dev.html  throwaway step-1 harness, now served at /dev only
backend/tests/   test_parsing.py, test_storage.py, test_alerts.py,
                 test_layout.py, test_auth.py, test_export.py,
                 test_sources.py, test_proactor.py — run directly, no pytest
scripts/firewall.ps1  the one inbound rule: Private profile, LocalSubnet only.
                 Written to be run by a human, elevated. Never run it for them

frontend/          Vite 7 + React 19 + TypeScript, and still no runtime
                   dependency beyond React. Built to frontend/dist, which
                   FastAPI serves from / same-origin.
  vite.config.ts   dev proxy: /api and /ws -> 127.0.0.1:8088 (ws: true)
  index.html       manifest link + Apple meta; no service worker, on purpose
  public/          manifest.webmanifest and icons, copied to dist root
  src/main.tsx     route switch (/m, /mini, /history, else App) + the auth gate
  src/App.tsx      the fullscreen dashboard
  src/Phone.tsx    /m — stacked list; touches nothing in lib/grid.ts
  src/Mini.tsx     /mini — dense readout, one line per channel
  src/History.tsx  /history — the post-mortem: range controls, banners, legend,
                   event list with process snapshots, CSV export
  src/api/
    types.ts       wire shapes, mirroring hub.py / engine.py / storage.py
                   / layout.py / auth.py
    auth.ts        token in localStorage, ?token= bootstrap, header + ws URL
    rest.ts        /api/* fetches; every path relative, no base URL.
                   `LayoutMissing` and `Unauthorized` are distinct error types.
                   `downloadExport` fetches with the auth header and hands the
                   blob to the browser — a link could not carry the token
    useLiveFeed.ts socket, reconnect, subscription, alert log, feed state
  src/lib/
    format.ts      unit -> decimal places, absent -> "—", channel numbers
    sensors.ts     hardware grouping and ordering, multi-term search
    thresholds.ts  per-tile warm/critical bands and the nominal rule
    series.ts      what breaks a trace (a null, and a hole in time), the scale
                   rule, and the crosshair's binary search. Shared by the
                   sparkline and the history chart
    grid.ts        placement: collision, gravity, first-fit, narrow-screen fit
    starter.ts     the first-run channel heuristic, shared by every view
    stack.ts       the one-column encoding + move, shared by /m, /mini, /history
    phone.ts       /m's per-view constants over stack.ts
    mini.ts        /mini's per-view constants over stack.ts
    history.ts     /history: range arithmetic, axis ticks, marker vocabulary,
                   the catalog merge and the export URLs
    strip.ts       the strip chart: which sensors it carries, what a height on
                   it means, and the bucket ring. **Read the header** — all
                   three step-9 decisions are argued there, not in the component
    shell.ts       the Electron bridge contract; null in a browser tab
  src/state/
    useLayoutDoc.ts  load/save for ONE view's layout. The 404 rule lives here
    useDashboard.ts  tiles + geometry, backend-backed, localStorage migration
    usePhone.ts      /m's channel list, ordering, rate
    useMini.ts       /mini's channel list, ordering, rate
    useHistory.ts    /history's channels, range, one immutable fetch per range,
                     and the reasons it is not `useSeries`
    useShell.ts      shell state subscription + alert -> native notification
    useSeries.ts     sparkline buffers: history-seeded, live-extended
    useStrip.ts      the strip's 60-minute bucket ring, and the two-request
                     seed that exists because a coarse tier lags real time
  src/components/  TopBar, TitleBar, StatusBanner, Grid, Tile, Sparkline,
                   HistoryChart, StripChart, SensorPicker, AlertToasts,
                   TokenGate
  src/styles/      tokens.css (palette, type), app.css (layout + strip),
                   phone.css (/m), mini.css (/mini), history.css (/history),
                   shell.css (titlebar), gate.css (token screen)
frontend/tests/  test_grid.ts, test_phone.ts, test_mini.ts, test_history.ts,
                 test_strip.ts — `npm test`, no framework; Node strips the
                 types itself

electron/          The step-7 shell. Zero runtime dependencies; electron and
                   electron-builder are devDependencies and nothing else is.
  main.js          lifecycle, windows, tray, login item, hotkey, all IPC
  preload.js       contextBridge; the whole surface the page is given
  windows.js       BrowserWindow creation, security posture, geometry wiring
  geometry.js      pure: sanitize a rectangle against real displays. **Read
                   the header** — it holds the argument for why geometry is
                   not on the server with the layouts
  health.js        pure: /api/health probe, four verdicts not two
  pin.js           pure: is the compact window still floating, and what a tick
                   may do about it. **Read the header** — the level a tick is
                   allowed to ask for is the decision; the interval is not
  notifications.js pure: cross-window dedupe + payload sanitising
  log.js           userData/shell.log: append, roll at 512 KB, never throw.
                   A packaged app has no console, so this is the only place a
                   warning survives the session
  store.js         userData/windows.json, atomic replace, debounced
  elevation.js     am I elevated? (absolute whoami.exe — see the traps)
  config.js        PCMON_SHELL_URL, and where a backend might be started from
  backend.js       spawn the backend: never elevated, detached, reports
                   honestly rather than claiming success
  launcher.{html,css,js}
                   the local "backend is not answering" page. The one screen
                   the backend cannot serve, hence its own inlined palette
  electron-builder.yml
                   NSIS packaging. `asInvoker` + `perMachine: false` is where
                   "never runs elevated" is actually enforced; `files` is an
                   allowlist, and `build/icon.png` is in it because
                   buildResources is otherwise not packed and the tray reads it
  build/icon.png   512px, for electron-builder to mint the .ico
  tests/           test_geometry, test_health, test_notifications,
                   test_elevation, test_pin, test_log — `npm test`.
                   selftest.js runs *inside* Electron via `npm run selftest`
```
