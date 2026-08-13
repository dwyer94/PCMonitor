# PCMonitor — orientation for Claude

Self-hosted hardware telemetry for a single Windows 11 desktop: live dashboard,
phone access over the LAN, persisted history so an unexplained shutdown leaves
evidence. Built because an AIO pump died slowly and was caught only by chance.

**Read [hw-dashboard-brief.md](hw-dashboard-brief.md) first** — it is the design
spec and the authority on what to build. [README.md](README.md) covers running
it and this machine's confirmed sensor inventory.

## Where things stand

**All nine steps are complete.** The backend polls real hardware, parses it,
computes derived sensors, records and replays captures, streams over a
WebSocket, persists packed history frames to SQLite with downsampling,
static-sensor filtering and crash detection, evaluates threshold and
baseline-drift alert rules with process snapshots, ntfy push and CRUD on
`/api/alerts`, stores per-view layouts on `/api/layout`, and listens on the LAN
behind a shared token with an mDNS name. The React shell renders it across four
routes — the dashboard, `/m`, `/mini` and `/history` — and an Electron shell
wraps two of them as a thin client.

Step 8's **post-mortem view** is `/history`: a shared time axis, one lane per
channel, alert spans and all five gap classes drawn distinctly, a crosshair,
drag-to-zoom, and an event list that jumps the range and expands to the process
snapshot taken when a rule fired. `GET /api/export` and `GET /api/export/events`
write the same window out as CSV. It was verified against this machine's own
recorded past rather than fixtures — real `process` gaps, a real clean restart,
real threshold and baseline alerts — with `dirty`, `stall` and `unknown` gaps
injected into a *disposable copy* of the database to exercise the three classes
the real one has never recorded.

Step 7's shell: **44/44 pure tests**, **18/18 inside a real Electron process
against live LHM**, **12/12 on the backend-down path**, and all three forced
failure modes actually run rather than reasoned about — backend absent at launch
lands on the launcher, a backend killed under open windows leaves the page's own
critical banner and *no* launcher, and a replay source looping one payload
reaches `frozen` and says so. The NSIS installer builds and both manifests are
`asInvoker`. The operator has inspected the frameless titlebar and the compact
readout on screen and accepted them. One thing is still unverified: the **login
item**, deliberately refused while unpackaged, so it needs the installer
actually run. That is the operator's to do and the README documents it.

**Step 9 finished the build.** The strip chart runs across the
bottom edge of `/`: every non-static Temperature and Fan — 22 on this machine —
overlaid as hairlines, each plotted as its *departure from its own median over
the last hour* on a scale fixed by unit. It is derived from the live catalog and
persists nothing, it costs 0.12% of a core sustained, and it draws a backend
outage as a widening blank at the right edge over a dimmed, hatched record of
the hour before. **82/82 frontend tests** (19 new) and **138/138 backend**.
Step 8's four polish items are done as well: `/history`'s lane header folds
instead of hiding the hardware name and the min/max, its event detail reads
`66s` and `Aug 13 18:42:21` instead of raw floats, `/m` and `/mini` now
disambiguate two channels that would otherwise both read `GPU Core`, and a
process that held a GPU context with no utilisation reading says so.

Verified against real hardware, not fixtures: a forced backend kill and restart,
the resulting real `process` gap read back out of `/history`, and every layout
case measured in the DOM. What remains is not code — see
[HANDOFF-final.md](HANDOFF-final.md) and [TODO.txt](TODO.txt). The shell must
never run elevated, and closing it must not silence an alert — the backend owns
evaluation and ntfy fires regardless.

## Layout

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
  app.py         FastAPI, /api/*, /ws, serves frontend/dist with SPA fallback
  sources/       base, lhm, nvml, synthetic, replay
  alerts/        rules.py (model + JSON store), engine.py (state machine),
                 baseline.py (drift), processes.py (snapshot), notify.py (ntfy)
  static/dev.html  throwaway step-1 harness, now served at /dev only
backend/tests/   test_parsing.py, test_storage.py, test_alerts.py,
                 test_layout.py, test_auth.py, test_export.py — run directly,
                 no pytest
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
                   test_elevation, test_pin — `npm test`. selftest.js runs
                   *inside* Electron via `npm run selftest`
```

## Running it

```bash
cd backend && .venv/Scripts/python.exe -m pcmonitor
```

```bash
cd frontend && npm run dev
```

The backend alone on **8088** serves the last built bundle. `npm run dev` adds
hot reload on **5173**, proxying `/api` and `/ws` back to 8088 — so both ports
run the same same-origin topology and neither needs CORS. `npm run build`
refreshes what 8088 serves; without a build, 8088 falls back to `dev.html`.

Backend on **8088**, LHM on **8087** (not 8085 — something else on this network
uses it). `--source auto` falls back to synthetic when LHM is unreachable, so
the stack always starts. `--source synthetic --scenario runaway` reproduces the
slow thermal failure this project exists to catch.

LHM must run **as Administrator** or it silently omits CPU temps and fan
tachometers. The backend needs no elevation.

## Conventions that matter

- **Sensor keys are `hardware | sensor_type | sensor`.** The type must be in the
  key — a CPU exposes both a temperature and a clock called "Core #1". LHM's
  numeric ids are not stable across restarts, so never key on those.
- **Sources split `fetch()` (raw) from `parse(raw)`.** The recorder stores raw
  payloads so replay re-runs real parsing rather than a shadow implementation.
  Keep `parse` pure.
- **NVML sources are appended last** — readings merge by key, last writer wins,
  so NVML beats LHM on GPU sensors. Intentional; LHM's Blackwell coverage lags.
- **A missing reading is not zero.** `parse_value` returns `None` for blanks and
  placeholders. A fan at 0 RPM is the alert, not a gap.
- **`frozen` is a distinct state from `disconnected`.** LHM wedges and keeps
  serving stale values with HTTP 200. Never let a stale dashboard look live.
- **Hot path avoids pydantic.** A frame is ~250 readings rebuilt every second;
  `models.py` uses slotted dataclasses. Pydantic is for the API boundary.
- **Decimal places are a property of the unit, not the magnitude.** Digits that
  shift width as a value crosses 1000 look cheap.
- Derived sensors emit **nothing** when inputs are absent. Never fabricate.
- **History is one row per frame, never one per reading.** Values are a float32
  blob in layout order; `layouts` maps blob position to sensor. A blob position
  never moves — a changed sensor set writes a *new* layout row and old frames
  keep referencing the old one.
- **NaN in a blob means the sensor was absent from that frame**, and it is not
  zero. Downsampled means skip NaN rather than averaging it in.
- **All SQLite access is on one writer thread.** The poll listener only
  enqueues; an fsync must never stall sampling. Reads open their own
  connections and rely on WAL. Events go through the *public* `add_event` /
  `close_event`, which enqueue onto that same queue — never call `_add_event`
  from outside the writer.
- **Alert rules live in `data/alerts.json`, not in SQLite.** They are
  human-authored config, and CRUD needs a synchronous answer that the
  asynchronous writer thread cannot give. Atomic temp-file replace under a lock.
- **Layouts live in `data/layouts.json` for the same reason**, reached the same
  way rather than by copying it. The one argument that could have gone the
  other way is write frequency: rules change a few times a year, a layout
  changes on every drag. It is handled on the client — one write per gesture,
  debounced — and `LayoutStore.put` skips the write entirely when the document
  is unchanged, so a drag that ends where it started costs nothing. SQLite
  would not have improved on that and would still have cost the synchronous
  answer.
- **One layout document per view, addressed by name.** `dashboard` now; `m` and
  `mini` when steps 6 and 7 need them. The brief gives each of those its own
  persisted selection, and one shared document cannot express that.
- **Nothing seeds a layout, and the 404 is load-bearing.** `alerts.json` ships
  defaults because a machine with no alerts is unprotected; a machine with no
  layout is merely blank, and the starter dashboard is *derived from the live
  catalog* so it survives a CPU swap. A default written server-side would have
  to name sensors. So a first `GET /api/layout/dashboard` returns 404, and that
  is the signal the client acts on.
- **A whole-document `PUT`, and last write wins.** A drag moves one tile and
  displaces others, so the unit of change is always the whole arrangement.
  Two tabs on one view will overwrite each other; guarding it would mean
  `If-Match` and a 409 path that would almost never execute and therefore
  almost never be right, for a single-operator dashboard whose worst case is
  rearranging some tiles again.
- **The layout API validates strictly where the file loader clamps.** The file
  is documented as hand-editable, so one silly width there costs that tile its
  width and nothing else. A rectangle arriving over HTTP was generated by the
  grid code, so an out-of-bounds one is a bug worth a 422 rather than a value
  worth rounding off. Overlap is *not* checked at either end — resolving it is
  the client's packing algorithm, and a second implementation here would exist
  only to disagree with the first.
- **The engine's `on_frame` is synchronous and does no I/O.** Comparisons only.
  The snapshot, the SQLite write, the ntfy push and the 30-day median all go to
  a worker task. Baseline drift runs on a timer, never per poll.
- **The bundle is open; the data is closed.** Everything under `/api` and `/ws`
  needs the token, except `/api/auth`. The page does not, because the page is
  where the token gets typed — gate it and the phone can never get past a blank
  screen. `auth.py` states this as *protected* prefixes rather than a list of
  open paths, so forgetting an entry leaves a new endpoint unprotected (loud,
  findable) instead of leaving the phone unable to load (silent, baffling).
- **Loopback is exempt by default, and that costs nothing already kept.**
  Anything on this machine can read LHM's own unauthenticated server on 8087.
  Requiring a token here would guard a copy of that while making the dashboard,
  the Vite dev proxy and every README `curl` carry a secret.
- **The bind and the token are one setting.** `PCMON_HOST` defaults to
  `0.0.0.0`; `guard_bind` in `__main__.py` drops it back to loopback with a loud
  message when no token is set. It falls back rather than refusing to start —
  this process exists to be recording when something goes wrong, and the
  failure the fallback produces (a phone that cannot connect) announces itself.
- **An unauthorised WebSocket is accepted, then closed with 1008.** Refusing
  the handshake hands browser JavaScript an `error` with no detail, identical
  to a backend that is off — and those two want opposite client behaviour. A
  *cross-origin* socket is refused the other way, before the handshake: it is
  not our client and is owed no diagnostics.
- **A foreign `Origin` is refused before the token is considered.** `fetch` is
  stopped by the same-origin policy and no CORS headers; `WebSocket` is not, so
  a page the operator visits could otherwise open `ws://127.0.0.1:8088/ws` —
  where loopback is exempt from the token. "Anything local could read LHM
  anyway" does not apply: a web page cannot reach LHM's JSON. A **missing**
  `Origin` is allowed, because that is not a browser.
- **The token must never reach a log.** It travels in the query string, and
  uvicorn logs whole URLs. `RedactTokenFilter` is attached to the *loggers*,
  not to a handler — uvicorn installs its own handlers during startup, so a
  handler-level filter is discarded exactly when it starts to matter — and it
  scrubs `record.args` as well as `record.msg`, because access lines carry the
  URL as a `%s` argument that is not part of `msg` until formatting.
- **mDNS failure is never fatal, and a loopback bind advertises nothing.** Port
  5353 is shared with Windows' own responder, so a failure costs a hostname and
  the IP keeps working. And the record points at the LAN address: publishing it
  while nothing listens there is a name that resolves and then hangs, which is
  precisely what a backend that fell back for want of a token must not claim.
- **An export is planned before a byte of it is written.** `export_series`
  settles the tier, the stride and the row count up front and hands back a
  generator, because the filename and headers have to say what the file is and
  cannot discover a stride halfway through sending it. It streams for a reason
  that is not premature: the 1m tier holds 576k rows over its retention and a
  CSV is entitled to all of them.
- **What a stored value *means* has one implementation.** `_describe` and
  `_row_reader` are shared by `query_history` and `export_series`, so "NaN is
  absence" and "a static sensor stands in as its constant" cannot come out
  differently in a CSV than in the chart drawn beside it.
- **An empty field in a CSV is one sensor missing from a frame that was
  recorded; a jump in the timestamp column is time that was not recorded at
  all.** Two different failures, two different shapes, and nothing is
  synthesised for the second. `export.py`'s docstring is the full argument.
- **Absence never fires and never resolves.** A missing reading resets a pending
  timer but leaves an active alert alone — LHM drops sensors for a poll or two,
  and treating that as recovery makes every flap resolve then instantly re-fire.
  A *gate* that cannot be read does disarm, and does resolve: a gate answers
  "does this rule apply", and one we cannot read has not shown that it does.

## Frontend conventions that matter

- **No API base URL, anywhere.** Every request is a relative same-origin path
  and the Vite dev server proxies them. LHM sets no CORS headers, so a
  cross-origin frontend cannot exist; a dev-only base URL would mean developing
  against a topology production never runs.
- **Decimal places come from the unit**, with the sensor *type* as fallback for
  the 44 sensors reporting an empty unit. Never from the current magnitude.
- **Nominal gets no accent.** There is no success colour and no green. A tile
  is coloured only by a limit the operator set, and the connection chip is
  monochrome while `live`.
- **`null` breaks a sparkline path.** Absence is never a point at zero and
  never interpolated across — a straight line drawn through time a sensor was
  not reporting is indistinguishable from a real one. Absence renders as `—`.
- **Stale suppresses threshold colour.** A frozen source serving 100 °C from
  four minutes ago must not paint a live-looking critical tile. The value stays
  on screen — last known state is worth keeping — dimmed and hatched.
- **Alerts accumulate; readings are replaced.** The backend keeps alerts on a
  separate WebSocket queue precisely so they are not evicted by the next frame,
  so the UI must not undo that with a dismissal timer. Only `resolved` and
  `test` notices auto-clear; anything that fired waits to be acknowledged.
- **The starter dashboard is derived from the catalog, not hard-coded.**
  Selecting by hardware and sensor type survives a CPU swap. The fan heuristic
  requires a fan that is actually *turning*, or the starter set lands on an
  empty header showing a permanent 0 RPM; the memory heuristic excludes
  `Virtual Memory`, which sorts first and is the page file.
- **"No layout" and "could not read the layout" are different answers, and
  confusing them destroys a dashboard.** A 404 is the documented first-run
  state and is the *only* thing that grants permission to write a layout that
  was not read from the server. Anything else — backend down, corrupt file,
  proxy in the way — leaves the app in `unavailable`, which shows a banner,
  writes nothing, and does not derive a starter set. This is why `fetchLayout`
  rejects with its own `LayoutMissing` type rather than a status code the
  caller might not check, and why an unreadable layout file 503s on the server
  instead of falling through to a 404.
- **One placement rule, in `settle()`.** Drag, resize, add and remove all end
  by calling it, so there is no arrangement the grid can reach by one route
  that it could not reach by another. It applies **upward gravity** — which is
  what closes the hole when a tile is removed — and it is idempotent, so
  reloading a saved layout gives back exactly what was saved rather than
  nudging it. Reading order (rows, then columns) is the canonical order: it is
  what `settle` returns, what gets written to the wire, and what numbers the
  channels.
- **Gravity is vertical only.** A tile must never drift into a different column
  because a neighbour was removed. The consequence is that a *new* tile cannot
  just be dropped at x=0 and left for gravity to tuck into the gap beside an
  existing tile — it would start a new row and leave the previous one half
  empty. Hence `firstFit`, which scans top-left first.
- **Drag and resize exist only in `arrange` mode.** A dashboard that lives
  fullscreen on a second monitor should not be rearrangeable by a stray
  pointer, and grab cursors and corner grips on a dashboard nobody is
  rearranging are exactly the decoration-that-isn't-data the brief rules out.
  Nothing about the grid changes appearance until the toggle is on.
- **No drag-and-drop dependency, deliberately.** `react-grid-layout` brings its
  own CSS, transform positioning and a resize package; nothing else here will
  use it, because `/m` is a stacked list and `/mini` is a dense readout. What
  was actually needed is one placement rule and two pointer gestures, and the
  placement rule is the part with the decisions in it. `lib/grid.ts` is ~120
  lines and `node tests/test_grid.ts` covers it.
- **One implementation of the layout rules, in `state/useLayoutDoc.ts`.** Both
  views load and save through it. "A 404 is the only thing that grants
  permission to write" is subtle enough that three copies of it — `/`, `/m`,
  and `/mini` next — would mean one being wrong, silently, at the cost of
  someone's layout. A 401 lands in the same branch as any other failure: "I was
  not allowed to find out whether there is a layout" is not "there is none".
- **Seeding is permitted by the server's answer, not by the list being empty.**
  `maySeedRef` is set only when a GET 404s *and* there was nothing to migrate.
  An operator who cleared every tile gets a saved document with none in it, and
  re-deriving a starter set over that is the same bug as deriving one over a
  failed load.
- **`/m` is a stacked list and stores itself as a one-column grid.**
  `columns: 1`, every tile `x:0 w:1 h:1`, `y` carrying order. Literally true,
  and it validates through the same server-side rules with no schema change.
  `fromDoc` **sorts by `y`** rather than trusting file order — the file is
  hand-editable.
- **The phone never widens its subscription.** The dashboard streams every
  sensor while its picker is open; `/m` calls `feed.refresh()` for one snapshot
  instead, because a snapshot carries the full sensor set regardless of the
  subscribed subset. 261 values a poll over a phone radio to browse a list is
  not a trade worth making.
- **The starter channel heuristic lives in `lib/starter.ts`, shared.** Nobody
  compares their first run on a phone against their first run on a desktop, so
  a divergence there would go unnoticed for months.
- **The auth gate must not appear when the backend is simply down.** If
  `/api/auth` cannot be reached, `AuthBoundary` renders the app anyway — a
  token prompt would blame the operator for a machine being off and offer
  nothing that could help. Only a definite `required && !authenticated` gates.
- **A token is checked before it is stored.** Writing first turns a typo into a
  stored credential that fails every request afterwards, on a phone, with no
  obvious way to clear it.
- **Two things break a trace: a `null`, and a hole in time.** The second was
  found on real data in step 8 and is the subtler one — while the backend is
  not running there is no frame at all, so a gap leaves two good readings
  either side and nothing between them. Drawn naively that is a clean line
  straight across the same gap the view is hatching as a shutdown, the chart
  contradicting its own marker. `segments()` takes a `maxStep`, and
  `maxStepFor` derives it from the *median* sample interval — the mean is
  exactly what a gap inflates.
- **`/history` holds no WebSocket, and that is the design.** Its subject is a
  fixed past range; a live stream could only add 261 sensors a second to a page
  that has nothing to do with them, and a chart redrawing under a crosshair
  somebody is reading is worse than one that does not move. The "the backend is
  back" signal the other views take from a socket reopening comes here from a
  range fetch that succeeded — and only when the layout is actually broken.
- **`useSeries` and `useHistory` are deliberately separate.** They call the
  same endpoint and share nothing else: one is a live ring buffer over a fixed
  short window, mutated in place, extended by every frame and trimmed at the
  tail, which hides `tier` and `stride` because a sparkline has nothing to say
  about them; the other is one immutable answer for an arbitrary range that
  must surface exactly those fields alongside the events in it, and must never
  be extended. Merging them would give one hook whose every behaviour is behind
  a flag, which is two implementations sharing a file.
- **The history view's span persists; its window does not.** `window_seconds`
  on the `history` layout document is how much time is on screen. Reopening the
  view on last Tuesday would show nothing about now and give no hint why —
  getting back to Tuesday is one click in the event list, which is the path the
  view is built around.
- **Five gap classes, three tones, so tone cannot be the only signal.** Every
  marker class carries its own hatch as well as its colour, and the legend
  shows the same swatch. `clean` and `process` are both unremarkable and both
  dim; they still must not look alike, and `test_history.ts` asserts that no
  two of the five share both a tone and a pattern.
- **Only failures get said out loud, including about the layout.** There is no
  "saved" indicator, because that is a success signal and this palette has
  none; the top bar shows a mark only while a write is in flight. `layout not
  loaded` and `layout not saved` are **warm, never critical** — the telemetry
  is fine in both, and putting a lost arrangement on the same footing as a
  wedged sensor source would devalue the colour that matters.
- **The strip chart plots departure, not value, and that is what lets it be
  overlaid.** Twenty-two traces with °C and RPM on one axis would be a picture
  of the larger number; twenty-two traces of "how far is this from its own
  median for the hour" is a band that is either calm or not. It needs no y axis
  because a height is a difference, no legend because the traces are
  deliberately indistinguishable, and no colour because nothing on it is a
  claim — except a temperature past its default limit, which takes the same
  warm/critical the tiles take, from the same table.
- **The strip's scale is fixed by unit and its overrange compresses.** ±10 °C
  and ±400 RPM came from measuring |value − hour median| over a real in-use
  hour and a real idle hour, not from taste. A scale derived from the data would
  draw a 0.2 °C wobble exactly like a 20 °C climb. Past the band, `plotY` maps
  with `2 − 1/u`: continuous in value *and* slope at the edge, asymptotic at
  two bands, so an excursion of any size stays on the chart and keeps moving.
  Clipping would hide the one sensor that has gone wrong; clamping would pin it
  flat where it looks like a calm sensor sitting high.
- **The strip persists nothing, and that is the decision.** It has no order (the
  traces are overlaid), no size, and no span (60 minutes is in the brief), so
  there is nothing to arrange and therefore no fifth layout document. Deriving
  the channel set from the live catalog every render also self-corrects the
  provisional-static problem: seconds after a restart this machine calls 162
  sensors static, and a set written down once would freeze whichever moment it
  was first opened in.
- **The strip is a `/` element and widens the dashboard's subscription to about
  forty sensors.** That is nothing over loopback and is exactly the trade `/m`
  refuses on a phone radio, which is why the phone does not get one.
- **`useStrip` is not `useSeries`, for the reason `useHistory` is not either.**
  It is a *decimated ring* — one point per 10 seconds — where `useSeries` is a
  1 Hz buffer. The decimation is not an optimisation: `/api/history` answers an
  hour from the 10s tier, so a 1 Hz buffer seeded from it has a 10s step in its
  old half and a 1s step in its new one, and the median step that `maxStepFor`
  uses to find holes flips as the live half grows — at which moment every seeded
  step becomes "a hole" and the recorded past shatters into 360 fragments.
- **`.app` is a flex column, never `grid-template-rows`.** Two of its four
  children are conditional — `StatusBanner` renders *nothing* when there is
  nothing to report, and `TitleBar` exists only in the shell — so explicit rows
  assign every child one row early and the row meant to flex ends up empty at
  the bottom. This was already true before the strip; it was invisible because
  the slack was ground-coloured.

## Shell conventions that matter

- **Window geometry belongs to the shell; the channel list belongs to the
  server.** The brief asks `/mini` for "its own persisted sensor selection and
  window geometry", which reads as one requirement and is two. The full
  argument is at the top of `electron/geometry.js`; the deciding reason is that
  a rectangle is only meaningful against a set of displays, and the backend
  structurally cannot see them — a saved `x: 2600` is a good position with the
  second monitor attached and invisible without it. Three supporting reasons:
  `/mini` must work in a plain browser tab, which has no geometry to restore;
  the value is per-installation where a channel list is deliberately shared;
  and a window drag fires `move` continuously, which is the one place step 5's
  write-frequency argument comes out the *other* way. The cost, stated: a
  reinstall keeps the channel list and loses the window position.
- **An unreadable geometry file is replaced; an unreadable layout is not.**
  Opposite answers in one project, and the difference is what is at stake. A
  layout is the operator's work and a wrong guess destroys it, so a failed load
  writes nothing and shows a banner. A geometry is where a window was last
  week, so a corrupt one silently becomes a centred default — being strict
  there would cost a window rather than a position.
- **The probe has four verdicts, and only one of them offers a start button.**
  `up`, `unauthorized`, `error`, `down`. Collapsing them is the obvious
  mistake: `PCMON_AUTH_ALLOW_LOOPBACK=false` is supported, and under it the
  shell's unauthenticated probe is *expected* to be refused — reading that as
  "down" would open a launcher on a healthy machine every launch, and the fix
  (typing a token) is on the page it would be refusing to show. `error` means
  something holds the port, so starting a second backend would only fail on it.
  Everything except `down` loads the page, because the page's own banners
  diagnose a wedged backend far better than the shell could.
- **The launcher is a local file with its palette written out longhand.** A
  page served from `127.0.0.1:8088` cannot report that nothing is listening on
  `127.0.0.1:8088`. It is the only copy of those values outside `tokens.css`,
  and the duplication is the point: it has no dependency that can be down.
- **The launcher says alerting is off, and nothing else in the app does.** The
  standing guarantee is that closing the shell never silences an alert. The
  backend being absent is the one case where that is not in force, and an
  operator who has learned the first sentence would otherwise assume the
  second.
- **Notification dedupe lives in the main process because only it sees both
  windows.** The dashboard and `/mini` hold separate sockets, so every alert
  arrives twice. The key is `event:ruleId:backendTs` — nothing per-window. A
  local sequence number is the obvious composition and would dedupe nothing
  while looking correct. The TTL is sized against the shipped rules' shortest
  re-arm delay (300s), not against the network, because swallowing a real
  re-fire is far worse than a duplicate.
- **`startBackend` is refused unless the sender is the local file**, checked in
  `main.js` and not in `preload.js` — a guard inside the thing being guarded is
  not a guard. It is the only IPC call that starts a process.
- **The bridge carries no data surface, and the selftest asserts that.** No
  sensor, layout, history or fetch call. It is what makes "thin client"
  structural rather than a comment: the page cannot get telemetry any way other
  than the HTTP and WebSocket a browser tab uses.
- **Prevention of elevation is in the manifest; the runtime check only audits
  it.** A process cannot drop its own elevation. `asInvoker` plus a
  `perMachine: false` NSIS install to `%LOCALAPPDATA%` means no UAC prompt
  exists to click; `elevation.js` exists to catch the one path around that,
  which is someone right-clicking Run as administrator.
- **The always-on-top control reports the window, not the preference.** They
  differ, because Windows can refuse the request (see the traps). The store
  keeps what the operator asked for and still governs the next launch — the
  constructor path is granted where the setter is refused, so a refusal costs
  this session's float rather than the setting — while `shellState.alwaysOnTop`
  is read back out of the live window. A toggle that paints itself on while the
  window sits behind everything else is worse than one that does nothing, and
  the honest reading is also what makes pressing it again a retry.
- **Reporting the window honestly is not the same as keeping it right, and for
  a while this project had only the first.** The preference reached the window
  through the constructor and nowhere else, so a demotion mid-session was
  permanent — see the trap. `keepMiniPinned` re-asks every 5s whenever the live
  window disagrees with the stored preference. **It asks at `floating` and never
  escalates**, and that restriction is the design, not caution: `screen-saver`
  stays reserved for an explicit pin press, because a *timer* that escalated
  would put a readout over somebody's fullscreen game every few seconds, which
  is exactly what `windows.js` argues a readout has not earned. At `floating`
  the behaviour needs no detection of the cause — under a fullscreen app the
  polite request is refused and costs nothing, and the first tick after it exits
  is granted.
- **A tick that changes nothing broadcasts nothing.** `broadcast()` rebuilds the
  tray menu; doing that every 5s forever to say nothing happened is background
  noise from an app whose whole argument is that only failures are said out
  loud. Hence `pin.js` splitting `plan` from `settle`, and hence `settle`
  distinguishing "no window" from "not floating" — collapsing those would leave
  a reopened window's state unreported because the last thing anyone heard was
  also `false`.
- **Escalating to the `screen-saver` z-order level is a fallback, never the
  ask.** `windows.js` still creates the compact window at `floating` and its
  politeness argument stands. `applyAlwaysOnTop` reaches for the higher level
  only after `floating` has been refused, which provably only happens under a
  fullscreen application — so the choice there is not "polite or insistent", it
  is "insistent or not floating at all". It can still fail, and it says so.
- **`ready-to-show` is the tidy path, not the guarantee.** Both windows also
  show once their load resolves. If that signal never fires the result is a
  tray icon and no window — which is the blank-window failure the brief opens
  the Electron section by ruling out.

## Traps already hit

- `@dataclass` generates `__eq__`, which sets `__hash__ = None`. `Subscriber`
  needs `eq=False` to live in a set.
- The RTX 5080 has **no die hotspot sensor** in either LHM or NVML on driver
  596.49. Don't substitute memory junction — different sensor, wider healthy
  range, and it silently invalidates the >20 °C pad-degradation rule.
- This board's SuperIO temps are unlabeled (`Temperature #1`–`#5`). Which is
  inlet air is unknown; `PCMON_AMBIENT_SENSOR_KEY` overrides the fallback.
- **Six** fans legitimately read 0 RPM at idle, not the five recorded earlier:
  `Fan #3`–`#5` are empty headers and `GPU Fan 1`–`3` are zero-fan. Naive
  `fan == 0` alerts spam. Shipped rules name only the two populated headers and
  gate every zero-RPM rule on temperature.
- Only one process can hold port 8088. Stop the old backend before restarting.
- **Kernel-Power 41 is written by the boot *after* the crash**, a few seconds
  past `LastBootUpTime` — not during the gap. Searching the gap interval for it
  finds nothing and reports every crash as clean. Match it to the boot.
- `values` is a reserved word in SQLite; the frame column is `vals`.
- **Storing 242 sensors at 1 Hz costs ~95 MB/day, not the ~50 MB/day in the
  brief.** That estimate assumed ~150 sensors; the arithmetic was right, the
  sensor count was low. See README for the measurement.
- **`os.stat` lies about size on Windows** for a file another process holds
  open — the directory entry is not refreshed, so it returns the same stale
  number for minutes. Use `page_count * page_size`.
- **Never measure growth including the WAL.** It ramps to ~4 MB once then
  cycles; a window spanning the ramp reported 658 MB/day against a true 95.
- SQLite page granularity makes 212 and 242 sensors cost *the same* on disk —
  both pack 4 rows into a 4 KB page. Trimming a few sensors saves nothing until
  a page boundary is crossed.
- **Static classification must block baseline rules and must NOT block
  threshold rules.** A static sensor is dropped from the packed history, so
  drift against it compares a constant to itself — blocked. But threshold rules
  read the live frame, which still carries every sensor. The GPU idles
  fan-stopped, so `GPU Fan 1` reads a constant 0 RPM and gets classified
  static — and a fan that has genuinely *seized* reads a constant 0 RPM for the
  same reason. Blocking threshold rules on static sensors would disable the fan
  alarm at exactly the moment the fan broke.
- **Alerts need their own WebSocket queue.** The frame queue is depth-1 and
  evicts the stale message, which is right for readings and fatal for an alert:
  the next poll is a second away and would silently throw it out. `Subscriber`
  has a separate `priority` queue and the pump races both, alerts first.
- **ntfy carries the title in an HTTP header**, which is latin-1, not UTF-8.
  Titles here are full of degree signs. The body is a normal UTF-8 request body
  and keeps the real text.
- **psutil ranks `System Idle Process` (pid 0) first on an idle machine** — it
  is the kernel's accounting for unused cycles, reported as ~1600% of one core,
  and it pushes the process that actually mattered out of a five-row snapshot.
  Skip pid 0.
- **`usedGpuMemory` is None for every graphics context on driver 596.49.** The
  running-process calls still enumerate the pids, but VRAM comes back empty, so
  the per-process ranking rests on `nvmlDeviceGetProcessUtilization`. Verified:
  that one does work and returned real SM percentages.
- Closing an alert span uses `json_extract(detail,'$.rule_id')`. The writer
  thread is asynchronous, so the caller never learns the row id it just wrote.
- **This machine is never idle below ~7% CPU.** Measured over 308 live samples:
  median total load 14.7%, min 7.4%. The idle gate started at 15%, which sat
  exactly on the median and discarded half the drift baseline for a 0.1 °C
  difference in the qualifying median. Now 20% (keeps 92.5%). A gate near the
  median is fragile wherever the median sits — and note the measurement was
  taken during an active session, so it is an upper bound on true idle.
- A drift rule that can never accumulate samples fails *quietly but honestly*:
  it reports `insufficient idle history: N/30 recent, M/30 baseline` through
  `/api/alerts` rather than firing or claiming health. Check that field before
  concluding a baseline rule is working.
- **`health.sources` only ever arrives on a snapshot, and the hub sends a
  snapshot on a *layout* change — not on a state change.** A `frame` carries
  nothing but `state` and `values`. So a banner keyed on `sources[...].frozen`
  never fires: the field is whatever it was when the socket opened, forever.
  This silenced the loudest warning in the app in exactly the failure mode the
  brief singles out as the dangerous one. The headline hangs off `state`, which
  arrives on every frame; `/api/health` is polled every 10s for the detail
  behind it, which also keeps the source name honest after a backend restart.
- **A snapshot ignores the subscriber's sensor subset and always carries every
  sensor.** That is what lets the dashboard narrow the stream to its eight
  tiles and still keep a 242-row picker current. Confirmed on the wire:
  242 keys per frame, 2 after narrowing, 242 again after widening, with the
  snapshot full-width throughout.
- **An inline SVG has an intrinsic size from its viewBox.** `height: 100%` on a
  chart inside an auto-height flex parent has no definite height to resolve
  against, falls back to the viewBox aspect ratio, and sizes itself to its own
  width — which made every tile 522px tall. `preserveAspectRatio="none"` does
  not prevent this. Position the chart absolutely so it is out of intrinsic
  sizing entirely.
- **Never point a synthetic or replay run at the real `history.db`.** The
  `runaway` scenario writes 97 °C samples, and the drift rules compare against
  a 30-day median of that same table — a few minutes of it poisons the baseline
  this project exists to trust. Set `PCMON_HISTORY_PATH` and
  `PCMON_ALERTS_PATH` somewhere disposable first.
- **To reproduce `frozen` on demand**, run `--source replay` against a capture
  truncated to a single line with `PCMON_REPLAY_LOOP=true`. The same payload
  every poll is exactly what the staleness watchdog is built to catch, and it
  trips after `PCMON_STALE_POLLS`. There is no other easy way to wedge a source
  deliberately.
- Static detection over-classifies badly at any practical window: after 7
  minutes of real idle, **133 of 236 sensors had never changed** — idle boost
  clocks pinned at 5225 MHz, zero-fan GPU controls, idle NIC byte counters.
  Only ~19 are genuine constants. The threshold is not what makes this safe;
  provisional classification that reverts on the first differing sample is.
- **`pointermove` is a *continuous* event, so React need not have re-rendered
  before the `pointerup` that follows it.** Holding a drag's draft in component
  state and reading it from the handler's render closure therefore reads `null`
  for any gesture whose last moves batched with its release — and the whole
  drag is silently discarded. Measured: a full down/move/up sequence dispatched
  in one task committed nothing at all. The gesture and its draft live in refs,
  written synchronously; the matching state exists only to trigger rendering.
  The symptom in the wild would be a quick flick that appears to do nothing,
  which is the gesture a person then repeats harder.
- **React flushes even discrete-event updates on a microtask**, so a DOM
  assertion in the same synchronous block as the event that caused it reads the
  *old* DOM. This produced two convincing false alarms — a drag that "did not
  commit" and two tiles that "overlapped" — both of which were correct all
  along. Anything driving the UI programmatically has to yield before reading.
- **`ResizeObserver` and `requestAnimationFrame` never fire in a window that is
  not compositing** — a background tab, or a browser pane that is not on
  screen. Measured directly: zero callbacks in 800 ms, while
  `getBoundingClientRect` answered correctly throughout. A grid that learns its
  width only from a `ResizeObserver` therefore renders at the default column
  count forever and never reflows. `Grid` measures synchronously after every
  render and treats the observer as a supplement, not the source.
- **The 1px scribed line between tiles cannot be a rule-coloured grid
  background once the grid is sparse.** An unoccupied cell paints as a solid
  lighter block that reads as a blank tile, and gaps are routine — a 12-column
  row holding a 6-wide and a 3-wide tile leaves one. Each tile now outlines
  itself; two neighbours both paint into the 1px gap they share and it comes
  out as a single hairline, while an empty cell stays ground.
- **An auto margin absorbs free space *before* any flex item grows.**
  `.tile-read` uses `margin-top: auto` to sink the number to the bottom of a
  readout, which was harmless while tiles were auto-height. On a fixed-height
  tile it takes every spare pixel and starves the sparkline to its minimum with
  a gulf above it, so trend tiles zero that margin out.
- **A sparkline tile needs five rows, not four.** The tile's fixed furniture —
  header, sensor name, big readout, footer — costs ~112px, so at `h=4` (163px)
  the chart gets ~35px, collides with its own minimum height and overflows into
  `overflow: hidden`. `h=5` gives a 67px chart with nothing clipped. Switching a
  readout to a trend grows both dimensions for this reason, and never shrinks
  them back.
- **A broken *source* is not a broken backend.** `frozen` and `degraded` say
  nothing about whether the layout can be saved, and both were confirmed to
  leave persistence working — one banner, not two. Only losing the backend
  itself produces `layout not saved`.
- The live sensor count is **261 now** — 242 in step 1, 247 in step 5. Nothing
  in the layout path counts sensors, which is the point, but do not treat any
  of those numbers as a constant.
- **A `cancelled` flag in a load effect that also bails out early will discard
  an in-flight request and never replace it.** The layout load effect re-runs
  whenever `attempt` changes and usually returns immediately because a layout
  is already loaded — but the *cleanup* of the previous run still fired and
  threw away the answer to a fetch still in flight, while the run replacing it
  started nothing. The view sat on `loading` forever. Reached by nothing more
  exotic than the live socket opening before the layout GET came back, which
  means it was latent in the step-5 dashboard too and simply kept winning the
  race. Fixed with a monotonic request id incremented **only when a fetch is
  actually issued**, so a bail-out cannot invalidate anything.
- **`Fan #3` is not always an empty header.** The starter heuristic picked it
  at 970 RPM. The inventory note listing `Fan #3`–`#5` as unpopulated described
  one moment, not the machine — which is exactly why the heuristic tests
  `value > 0` rather than trusting a name. The *alert rules* still name only
  `Fan #1` and `Fan #2`, and that is a separate, deliberate choice.
- **A phone-route input below 16px makes iOS Safari zoom the viewport on focus
  and never zoom back.** The token field and the picker's search box are 16px
  exactly for this reason, not for legibility.
- **An installed iOS home-screen web app gets its own storage container**,
  separate from Safari's, so the token entered in Safari is not visible to it
  and is asked for once more. Not a bug, but it will look like one.
- **Chrome will not offer to install a PWA over plain HTTP**, and a service
  worker cannot register at all outside a secure context. The manifest still
  earns its place through iOS Add to Home Screen, which needs neither.
- **Uvicorn's access log is ON by default, and it logs the whole URL.** A
  comment in `auth.py` asserted the opposite as the justification for putting
  the token in the query string, and the token was going to the console in
  clear for the whole of step 6 —
  `"WebSocket /ws?token=step6-verify-token-abc123" [accepted]`. The lesson is
  narrower than "check your claims": a *security* argument that rests on a
  second component's default is worth verifying against that component, once,
  by reading its output.
- **A `Profile Private` firewall rule covers every Private adapter, including
  VPNs.** This machine has three networks categorised Private — the house
  Ethernet, NordLynx and Tailscale — so "Private only" is not "my house only".
- **A firewall rule cannot be checked from a host to its own address.** Windows
  delivers traffic addressed to a local IP through the loopback shortcut, and
  WFP exempts loopback from filtering — so `curl http://10.5.0.2:8088` answers
  200 whether or not a rule blocks that adapter. The test cannot fail, which
  makes passing it worthless. Verifying a block needs a second host on the far
  side; what *can* be verified locally is that the block has not disturbed the
  paths that must keep working.
- **`Get-NetFirewallRule` displays none of what makes a rule narrow.** Ports,
  addresses, interfaces and programs are separate filter objects reached by
  piping to `Get-NetFirewallPortFilter`, `-AddressFilter`, `-InterfaceFilter`,
  `-ApplicationFilter`. A rule that looks wide open in the default output very
  often is not, and a scary-looking third-party rule is usually program-scoped.
- **`RemoteAddress LocalSubnet` would break Tailscale access.** It means "the
  subnet of the interface the packet arrived on", and Tailscale's interface is
  a `/32`, so it resolves to this host alone and admits no peer. The brief
  plans Tailscale for off-network access, so the shipped rule is Private
  profile with `RemoteAddress Any` and the narrowing is done by *not*
  port-forwarding and by the token.
- **`javascript_tool` probes that `await` for tens of seconds time out**, and a
  rejected browser tool call revokes approval for that origin for the rest of
  the session. Keep probes short and batch the assertions inside one, rather
  than waiting inside them.
- **`execFile("whoami", …)` resolves through `PATH`, and Git for Windows ships
  a POSIX `whoami` at `usr/bin`.** Launched from any shell carrying that — i.e.
  every shell a developer runs `npm start` from — the wrong binary answers,
  rejects `/groups` as "extra operand", exits non-zero, and lands in the
  `catch` that returns "not elevated". **Always.** On a genuinely elevated
  process. Every step of that reasoning is individually correct and together
  they make a safety check that passes whatever is true, which is worse than no
  check. Caught only because the self-test printed the shadowed binary's
  complaint to stderr while its own assertion said `ok`. Use the absolute
  `%SystemRoot%\System32\whoami.exe`, and test the *mechanism* — that the right
  binary runs and emits a parseable `S-1-16-*` — rather than the verdict, which
  was `false` while broken and is `false` when correct.
- **A Node script that destroys its only `BrowserWindow` mid-loop quits
  Electron.** `window-all-closed` defaults to quitting, so a probe iterating
  over window configurations silently stops after the first one and prints one
  line as though that were the whole answer. Register an empty
  `window-all-closed` handler in any such script.
- **`isAlwaysOnTop()` read back `false` in some runs and `true` in others for
  identical code**, which sent one investigation down the wrong path entirely.
  A clean matrix over the shipped option set (`frame`, `skipTaskbar`,
  `maximizable`, `fullscreenable`, `show`, `opacity`) returned `true` 16/16
  across two runs — so the option set is not the cause and the earlier `false`
  readings came from probes that were tearing the app down around themselves.
  **Still unresolved for the app's real path**, which differs by loading a URL
  first. Do not "fix" the window options on the strength of a single read.
- **`setAlwaysOnTop(true)` is refused — and *clears* the flag — while another
  application holds the foreground as a fullscreen window.** This is the
  unresolved step-7 assertion, and it was never an Electron bug or a getter
  lag. Measured out of process against `GetWindowLong(GWL_EXSTYLE)`, so the
  window's own style bit is the witness rather than Electron's opinion of it:
  with a fullscreen game running, `created(true) → set(true)` left a floating
  window **no longer floating**, and `created(false) → set(true)` never came on,
  across a dozen trials in separate processes. With the game closed, every one
  of those passes. Two calls do get through even under a game — `focus()` first,
  or the `screen-saver` level — which is what `main.js`'s `applyAlwaysOnTop`
  escalates to, and only after the polite request has already been turned down.
  The constructor's `alwaysOnTop: true` is granted either way, because the style
  is applied at creation rather than requested afterwards. That asymmetry is the
  whole trap: **the window the shell opens floats, and the toggle that turns
  floating back on does not.**
- **The old note that `isAlwaysOnTop()` "reads back false for the better part of
  a second" was wrong, and believing it cost a session.** The getter is truthful
  in the same turn as the request, at 0ms, on both the granted and the refused
  path — measured against the OS at 0/50/150/400/900ms. What looked like lag was
  a *refusal*. The lesson is the one the elevation trap already taught in
  another key: when a check disagrees with expectation, get a second witness
  from outside the process before theorising about the first one's timing.
- **The topmost *style bit* is not "is in front", and a probe that only reads it
  invites the obvious objection — a newly created window is in front anyway.**
  It is answerable, and worth answering: create the floating window **first**,
  then create an ordinary window after it and focus it. Measured with
  `EnumWindows`, which walks front to back: the floating window sat at rank 1
  with the newer focused window at 12, and the same test with `alwaysOnTop:
  false` put them at 12 and 11 the other way round. **Run the control.** Without
  it, "A is in front" cannot be distinguished from "this test cannot tell".
- **A person using the machine is part of the apparatus.** Several runs of the
  above disagreed with each other because the operator was clicking the game to
  see whether the probe window stayed on top — which changes the foreground, and
  the foreground is the variable. Nothing was wrong with the measurements; the
  environment simply had a human in it. Either record the foreground window
  alongside every sample, or say plainly that the machine needs to be quiet.
- **A fullscreen application does not only *refuse* always-on-top, it takes it
  away — and nothing put it back.** Every note above is about a request being
  turned down, which framed the whole problem as being about the moment the
  operator presses something. The passive half stayed invisible: the window is
  created floating, a game strips `WS_EX_TOPMOST`, and because the preference
  only ever reached the window through the *constructor*, the demotion lasted
  until the app was restarted. Three facts had to line up for it to read as a
  bug rather than a z-order annoyance — the strip, nothing re-asserting, and
  `skipTaskbar: true` leaving no taskbar entry to find the window with. The
  operator's report was that the compact window had closed itself. Reproduced
  without a game at all, which is the useful part: `SetWindowPos(hwnd,
  HWND_NOTOPMOST, …)` **from another process** is the same event, and
  `GetWindowLong(GWL_EXSTYLE)` is the witness. Recovery measured at 3.2–4.3s
  over four trials against a 5s tick, **with the dashboard window as a
  control** — made topmost the same way, in the same process, and it stayed
  stripped for 17s, which is what rules out "Windows would have re-applied it
  anyway".
- **`isAlwaysOnTop()` reads the live style bit on Windows, not a flag Electron
  set earlier**, and the repair above is only possible because of it. Were it a
  cached boolean, a strip this process did not perform could never be observed
  and the disagreement the keeper acts on would never appear. Worth knowing
  before assuming any other Electron getter reports the OS rather than the last
  request that was made of it.
- **`.app` existing does not mean `.titlebar` exists.** `App.tsx` renders it as
  `{shellState && <TitleBar …/>}`, and `shellState` is the resolution of an
  `invoke("shell:get-state")` that starts in an effect *after* first paint. A
  selftest that waited for the dashboard root and then read the titlebar once
  passed all day and failed on a busy run, reporting a frameless window with no
  way to move it. Poll for the thing being asserted, not for a proxy that
  arrives earlier.
- **A chart of history draws a straight line across a gap unless it is told
  not to.** Nulls are not enough: a gap has no rows at all, so nothing marks
  it in the series. Measured on this machine's own record — a real 34s
  `process` gap rendered as one unbroken path per lane while the same view
  hatched it as "not recording". After the fix, two paths per lane. Anything
  drawing recorded history needs a time-step threshold, not just a null check.
- **The tier picker steps to a coarser tier rather than striding, so the point
  budget decides the resolution.** At `max_points=2000` the default one-hour
  view came back as 10s averages, because 3,600 one-second rows do not fit and
  `_pick_tier` drops to the next tier instead. The budget is 4,000 for exactly
  this reason. It is not a bug — an averaged tier beats a strided one — but it
  is invisible unless the tier is on screen, which is why it is.
- **`sensor_stats` is only flushed on the maintenance pass**, so a test that
  drives the writer synchronously sees no units and no static constants at all.
  Nothing before step 8 read that table in a test; the export does, for both.
  Call `_persist_statics()` and commit before asserting on an export.
- **Verify against a *copy* of the real database, on a second port.** The
  operator's backend is the thing recording, and restarting it to test a change
  costs a real gap in the record. `VACUUM INTO` takes a consistent snapshot
  while it runs (a file copy would not, with a 9 MB WAL open), and a second
  backend on 8089 with `PCMON_HISTORY_PATH`, `PCMON_ALERTS_PATH` and
  `PCMON_LAYOUT_PATH` pointed at the scratch directory serves the built bundle
  against real history without touching anything. Injecting the gap classes
  this machine has never recorded — `dirty`, `stall`, `unknown` — into *that*
  copy is how all five were rendered and read back.
- **The key-set separator in `useSeries` was a *literal NUL byte*, and it read
  as a space in every tool that displayed it.** A sensor key is full of spaces
  (`AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)`), so the separator has to
  be something a key cannot contain — and U+0000 is a good choice that is
  invisible in editors, diffs, `Read`, and review. Copying what it looked like
  into a second hook produced a split on a real space, which silently asked the
  backend for a sensor called `AMD` and drew an empty chart. All three hooks
  that use it — `useSeries`, `useHistory` and `useStrip` — now write the
  separator as an escape. The general lesson: **when code that reads
  identically behaves differently, dump the bytes** — `('{0:X4}' -f [int]$_)`
  over the line found it in one command after twenty minutes of theorising.
- **A downsampled tier lags real time by its maintenance interval, and seeding
  from one leaves a hole.** Measured: the newest row in the 10s tier is 40–66s
  old, sawtoothing as the 60s maintenance pass flushes it, while the 1s tier is
  1s behind. A chart seeded from the coarse tier and extended from the socket
  therefore starts with a gap up to a minute wide between the two — which drew
  as a break in all 22 traces at once, i.e. as "the machine was not recorded",
  when the data was simply one tier down. `useStrip` closes it with a second
  tiny request for exactly that interval. Anything else seeding from `auto`
  needs the same treatment.
- **A trace count is the cheapest possible probe and it found both of the
  above.** 0 paths meant the fetch was wrong; 44 paths for 22 sensors meant
  every trace was broken exactly once. Neither was visible in review, and step 8
  learned the same thing from `.spark-trace` counts per lane. Count the elements.
- **`.app` had four grid rows and three children whenever no banner was
  showing**, so every child sat one row early and the `1fr` row was empty at the
  bottom. Latent since step 4 and invisible until something had to be *on* the
  bottom edge. Conditional children and positional grid rows do not mix; see the
  convention above.
- **Node's type-stripping needs a complete import specifier.** A *value* import
  between two files under `src` that a plain-Node test loads must be written
  `./stack.ts`. Measured: extensionless fails, and `./stack.js` fails too —
  Node performs no extension rewriting. Type-only imports are erased before
  Node sees them, which is why no import in `src` had ever needed this before
  `lib/phone.ts` started importing a shared codec at runtime. Hence
  `allowImportingTsExtensions: true`, which permits rather than requires it.
