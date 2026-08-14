# Hardware Telemetry Dashboard — Build Brief

> **Status: steps 1–6 of 9 complete.** Backend polls real hardware, persists
> packed history frames, alerts on thresholds and baseline drift, stores
> per-view layouts, and now listens on the LAN behind a shared token with an
> mDNS name; the React shell renders it with a sensor picker, readout and
> sparkline tiles on a drag-and-resize grid, plus a `/m` phone route. See
> [README.md](README.md) for how to run it and for this machine's confirmed
> sensor inventory. Everything below is the design spec; where first contact
> with real hardware changed a decision, it is marked **[revised]**.

## Goal

A self-hosted dashboard that reads live hardware sensors from Libre Hardware
Monitor and displays them in a customizable web UI, intended to run fullscreen
on a second monitor. Replaces the NZXT Kraken LCD readout that was lost when
the AIO was retired.

Three jobs, in priority order:

1. **Catch a failure in progress** — alert on threshold breaches *and* on slow
   drift away from baseline, delivered to the phone whether or not anything is
   open on the PC.
2. **Glanceable live state** — temps, fan RPM, clocks, load, power draw.
3. **Post-mortem record** — rolling history persisted to disk, so an unexpected
   shutdown leaves a log of what the sensors were doing beforehand.

Job 1 is why this exists rather than a Rainmeter skin. A recent AIO pump failure
produced a slow thermal runaway caught only by chance. A fixed threshold would
have caught it late; a baseline comparison ("idle CPU package is 9 °C above its
30-day median") pushed to a phone would have caught it early.

## Target machine

- Ryzen 7 9800X3D / Gigabyte X870E Aero X3D / RTX 5080 / 32GB DDR5-6400 / Windows 11
- Air cooled (Thermalright Phantom Spirit 120) — no coolant sensor, no pump RPM
- Python 3.14.3, Node 25.9, NVIDIA driver 596.49
- Developer is comfortable with React/TypeScript/Tailwind and Python/FastAPI

## Architecture

```
Libre Hardware Monitor (Windows, elevated)  →  :8087/data.json
        │  polled every ~1s
NVML (pynvml, in-process)  ──┐
        │                    │  merged into one frame, NVML wins on conflict
        ▼                    ▼
FastAPI backend (:8088, NOT elevated) — Scheduled Task at logon
  ├── normalizes LHM's nested tree into flat sensor records
  ├── merges NVML GPU readings + computes derived sensors
  ├── writes packed history frames to SQLite
  ├── evaluates threshold + baseline-drift alert rules
  ├── pushes alerts to ntfy (phone) and over the WebSocket
  ├── REST for config + history queries
  ├── WebSocket, per-client sensor subset + rate
  └── serves the built React app as static files
        │
        ├──────────────┬─────────────────────┐
        ▼              ▼                     ▼
  Browser (/)     Electron shell        Phone (/m)
  fullscreen      / and /mini           LAN + token
```

The backend is not optional overhead — see the CORS note below. It is also the
single source of truth for alerting: Electron and the phone are both clients.

### Ports **[revised]**

LHM's default is 8085; something else on this network already answers there.
This project uses **LHM on 8087** and **the backend on 8088**.

### Elevation **[revised]**

Only LHM needs Administrator — it loads a kernel driver to read CPU MSRs and
the SuperIO chip over port I/O. Without it, LHM silently omits CPU package
temperatures and fan tachometers.

The backend only makes HTTP calls and needs **no elevation**. The original brief
said to run it at highest privileges "since LHM needs it anyway"; that was
wrong and needlessly widens the attack surface of something that will soon
listen on the LAN.

Start LHM elevated at logon via Task Scheduler (`/rl highest /sc onlogon`), and
clear the default 72-hour `ExecutionTimeLimit` or it dies after three days of
uptime. Do **not** use LHM's own "Start with Windows" — it writes a `Run`
registry key that does not preserve elevation.

## Data sources

### Libre Hardware Monitor

Options → Remote Web Server → Port 8087 → Run. Note that running the app is not
enough; the web server is a separate toggle, off by default.

Gotchas, all handled in code:

- **Administrator required** (above). The backend assesses the first tree and
  reports `likely_not_elevated` rather than rendering a gutted dashboard.
- **No CORS headers.** LHM sets no `Access-Control-Allow-Origin`, so a browser
  app on another origin cannot read `/data.json`. This is why the backend
  proxies it and serves the frontend same-origin. A browser-only build is
  impossible.
- **`/data.json` is a nested tree.** Computer → Hardware → Category → Sensor,
  and hardware nests (motherboard contains its SuperIO chip), so depth varies.
  Leaves are identified by having a `SensorId`; their hardware is the nearest
  ancestor carrying a hardware icon.
- **Values are display-formatted strings** — `"45.0 °C"`, `"1234 RPM"`,
  `"1.325 V"` — in the server's culture, usually with U+00A0 before the degree
  sign. Parsed to float + unit enum, handling locale separators. A single
  separator followed by three digits is ambiguous, resolved by unit: RPM is
  always integral, so `"1,325 RPM"` is 1325, while `"1,325 V"` is 1.325.
- **Sensor IDs are not stable across restarts.** Config is keyed on
  `hardware | sensor_type | sensor`. The type must be in the key: a CPU exposes
  both a temperature and a clock named "Core #1".
- **LHM can wedge**, serving stale values with a healthy HTTP 200 forever. See
  the staleness watchdog.

### NVML for the GPU

`pynvml` in-process. Not `nvidia-smi`: process spawn costs 100–200 ms and would
be paid 86,400 times a day.

NVML sources are appended **last**, and readings merge by key with last-writer-
wins, so NVML takes precedence over LHM for GPU core temp, clocks and package
power. That is intended — LHM's Blackwell coverage lags.

**Confirmed:** driver 596.49 does not expose memory-junction temperature via
NVML on this card. That reading comes from LHM.

### Derived sensors **[revised]**

Computed each poll, first-class (can carry tiles, thresholds, alert rules).
Generic by design: a returning AIO's die-to-coolant delta is the same
computation with a different second term.

- **GPU memory junction − core delta.** Present on this machine.
- **GPU die hotspot − core delta.** *Not available* — neither LHM nor NVML
  reports a die hotspot for the RTX 5080 on driver 596.49. The deriver emits
  nothing rather than substituting memory junction, which is a different sensor
  with a wider healthy range. Recheck after driver/LHM updates; the >20 °C
  pad-degradation warning depends on it.
- **CPU package − ambient delta.** Normalizes out room temperature, which
  otherwise adds seasonal drift to every baseline comparison. This board labels
  its sensors `Temperature #1`–`#5` with no indication of which is inlet air, so
  the deriver falls back to the coolest board sensor and exposes
  `PCMON_AMBIENT_SENSOR_KEY` to pin it once identified empirically.
- **Total package power**, CPU + GPU.

### Staleness watchdog

Per-source signature of the raw payload, compared across polls. Identical for N
polls (default 10) marks the source **frozen** — a distinct state from
disconnected, surfaced all the way to the UI. A stale dashboard that looks live
is worse than one that admits it is broken.

## Backend requirements

### Polling

Configurable interval, default 1s, on a background task independent of connected
clients — the history matters most when nobody is watching. Polls never overlap;
a slow response delays the next tick rather than stacking. Fixed-rate schedule
that skips missed slots rather than bursting to catch up.

Measured cost against real hardware: **9.7 ms per poll** for 244 LHM sensors
plus NVML.

### Persistence — packed frames

One row per **sample frame**, not per sensor per sample. The naive schema is
~150 sensors × 86,400 s = 13M rows/day, roughly 600 MB/day with SQLite overhead,
at a sustained 13k inserts/sec — which cannot be durably flushed.

- `frames(ts INTEGER PRIMARY KEY, layout_id INTEGER, vals BLOB)` where `vals`
  is a float32 array in layout order. **[revised]** `values` is a reserved word
  in SQLite, hence `vals`.
- `layouts(layout_id, sensor_index, hardware, sensor, unit)` maps blob position
  to sensor identity. New layout row whenever the sensor set changes, so old
  frames stay readable.
- **One commit per second**, WAL, `synchronous=FULL`. Genuine crash durability —
  at most one second lost — at a write rate SQLite does not notice.
- Downsample into the same shape: full resolution 24h, 10s averages 7 days,
  1min beyond. Retention cap on the coarsest tier.
- `NaN` means the sensor was absent from that frame. Never shift positions.

**Size, measured [revised].** The ~600 bytes/frame and ~50 MB/day above assumed
~150 sensors. This machine reports 242, and the measured cost is **1056 bytes
per frame and ~91 MB/day** at full resolution. The design is sound — 9% overhead
over the raw float32 payload — but the figure to plan against is roughly 155 MB
within a week and ~750 MB after a year. See the README for the measurement and
the levers if that ever needs reducing.

### Static sensor filtering **[new, from real data]**

~30 of 242 sensors are configuration constants, not telemetry: `Thermal Sensor
High Limit`, `Critical Temperature`, `Temperature Sensor Resolution`. They never
change. Flag any sensor whose value is constant across a long run as static,
exclude it from history and hide it from the sensor picker by default.

### Alert rules

Evaluated each poll.

- **Threshold:** `above` / `below` / `equals` with a sustained duration, e.g.
  "CPU package above 90 °C for 10 seconds".
- **Baseline drift:** rolling statistic against a longer window, e.g. "idle CPU
  package median over the last hour is more than 8 °C above its 30-day median",
  gated on an idle qualifier so gaming sessions do not poison the baseline. This
  is the rule that catches a dying pump before it matters.

  *Decision:* windows and idle threshold ship as sane defaults overridable in
  config, not as per-rule UI. Revisit if the defaults prove wrong in practice.

  **[revised]** They did, on the first measurement. The idle threshold started
  at 15%; this machine's CPU total load has a *median* of 14.7% and never drops
  below ~7%, so the gate sat exactly on the median and discarded half the
  baseline. Now 20%, which keeps 92.5% of samples and moves the qualifying
  median temperature by 0.1 °C. Drift is also evaluated on a timer (5 min), not
  per poll — a 30-day median every second is absurd, and this drift takes hours.

  Two properties keep the rule honest: the baseline window **ends where the
  recent window begins**, so current drift is never folded into the baseline it
  is compared against; and below a minimum of qualifying samples in each window
  the rule reports insufficient history rather than firing.

**Fan-zero rules need care [revised twice].** Five chassis headers on this
machine are unpopulated and the GPU runs zero-fan at idle — **eight** sensors
legitimately read 0 RPM right now (`IT8696E` `Fan #3`–`#5`, `IT87952E`
`Fan #1`–`#2`, and `GPU Fan 1`–`3`). A naive `fan == 0` rule fires constantly.
Rules must target specific named headers, and GPU fan rules must be conditional
on load or temperature. Both are done: nothing shipped targets an empty header,
and every zero-RPM rule carries a temperature gate.

The count climbed from five to six to eight because it was never a count of
fans — it was a count of whatever survived a key collision. Two SuperIO chips
each own a node named `Fans` and each number their headers from `#1`, and the
flattened key kept only one of each pair. **A named header is only specific if
the name includes the chip**: rules target `ITE IT8696E|Fan|Fan #1`, not
`Fan #1`. A gate must also sit clear of where its sensor idles — the CPU gate
is 70 °C because this CPU idles at 59–61, and a gate inside the idle band
resolves and re-fires forever.

**[revised]** Static classification must *not* block threshold rules, only
drift rules. A seized fan reads a constant 0 RPM, which is exactly what gets a
sensor classified static — so blocking there would silence the fan alarm at the
moment the fan broke. Drift rules are blocked, because a static sensor is
excluded from history and its stored series is a constant.

All rules need hysteresis and a re-arm delay or a sensor on the boundary spams.
They solve different problems and both are needed: hysteresis is a band the
value must leave before the alert is over, the re-arm delay is a quiet period
after that.

On fire, all of:

1. Marked event row in SQLite, linked to the frame timestamp.
2. **Process snapshot** — top processes by CPU and GPU at that moment. The
   post-mortem should say what was running, not just how hot it got.
3. Push to ntfy so it reaches the phone regardless of what is open.
4. Push over the WebSocket so connected clients can toast and highlight.

### Crash and shutdown detection

A gap could be a clean reboot or a hard crash, and the difference matters. On
startup: compare the last frame timestamp against system boot time, and check
the Windows Event Log for **Kernel-Power ID 41**, which indicates an unclean
shutdown. Write a gap event marked `clean` or `dirty` so the history view can
render them differently.

**[revised]** Event 41 is stamped by the boot that *follows* the bad shutdown,
not during the gap — measured at ~5 s after `LastBootUpTime` on this machine. It
must be matched against the boot time, or every crash reads as clean. Five
subtypes rather than two: `dirty`, `clean`, `process` (no reboot, backend simply
not running), `stall` (gap while running — sleep) and `unknown`. An unreadable
event log yields `unknown`, never `clean`.

### API

Implemented: `GET /api/auth`, `GET /api/health`, `GET /api/sensors`, `GET /api/sensors/{key}`,
`GET /api/history?sensors=&from=&to=&tier=`, `GET /api/events`,
`GET /api/history/stats`, `GET /api/history/sensors`, `WS /ws`, full CRUD on
`/api/alerts` plus `/api/alerts/status` and `/api/alerts/{id}/test`, CRUD
on `/api/layout`, and **`GET /api/export` plus `GET /api/export/events`** (CSV).

### What a CSV is allowed to say **[decided in step 8]**

The export is the only artefact here that outlives the process that made it, so
the rules are about not letting it disagree with the database:

- **An absent reading is an empty field.** Not `0`, not `NaN`, not the previous
  value carried forward — the same rule that put `None` in the storage layer,
  for the same reason.
- **A gap is a jump in the timestamp column**, never a run of empty rows.
  Nothing is written for time the backend was not recording, so an empty field
  means "one sensor missing from a frame that *was* recorded" and a hole in the
  timestamps means "nothing was recorded". `GET /api/export/events` is the
  companion that says which kind of gap it was, and it is a separate endpoint
  because merging the two would produce a file that is neither a time series
  nor a log.
- **Two time columns**: local ISO-8601 with the offset in force at that instant,
  and the raw epoch seconds the database stores. The second is the one to trust.
- **A strided export says so in its filename**, because the filename is the part
  that survives being downloaded. The row budget is 200k, two orders of
  magnitude above the chart's, since a CSV is not bounded by pixels.
- **A UTF-8 BOM leads the file.** Excel on Windows otherwise opens `°C` as
  `Â°C`; the cost is `encoding="utf-8-sig"` for a pandas reader, which is a
  one-word fix for someone who can make it.

### Layout storage **[decided in step 5]**

Layouts go in `data/layouts.json`, not SQLite, for the reason that put alert
rules there: CRUD needs a synchronous answer and the single writer thread
cannot give one. The decision was re-argued rather than copied, because a
layout differs from a rule in the one respect that could have changed it —
write frequency. A rule changes a few times a year; a layout changes on every
drag. That is absorbed at both ends: the client commits once per gesture and
debounces it, and the store skips the write when the document is unchanged.

Three choices worth recording:

- **One document per view**, addressed by name — `dashboard`, and later `m` and
  `mini`. The brief already gives those their own persisted selections, so a
  single shared document could not express it.
- **Whole-document `PUT`, last write wins.** A drag moves one tile and
  displaces others, so the unit of change is always the whole arrangement.
- **Nothing is seeded, and the 404 is load-bearing.** The starter dashboard is
  derived from the live catalog so it survives a CPU swap; a server-side
  default would have to name sensors. A first GET therefore 404s, and that is
  what tells the client to migrate a browser-local layout or derive a new one.

Which forces a distinction the client must never blur: **"there is no layout"
and "I could not find out whether there is a layout" are different answers**,
and only the first grants permission to write one. A backend briefly down at
page load must not read as an empty dashboard, or it gets a starter set written
over a good saved layout. An unreadable layout file 503s rather than 404ing for
the same reason.

WebSocket clients send `{"sensors": [...], "interval": 2.0}` to narrow the
stream. The phone has no business receiving 242 sensors at 1 Hz. Note that send
intervals quantize up to multiples of the poll interval.

## Network access

- Bind `0.0.0.0`; **one Windows Firewall inbound rule, Private profile only**,
  ideally scoped to the local subnet. Never port-forward.
- **Shared bearer token** in config, entered once on the phone, kept in
  localStorage. Do not skip it because "it's only the LAN".
- **mDNS** via `zeroconf` so the phone can use `pcmonitor.local`.
- **ntfy** for alert push — self-hosted container or a random topic on the
  public server. Web Push was rejected: HTTPS with a phone-trusted certificate
  plus a service worker, for no gain here.
- **Tailscale is already installed on this machine**, so off-network access is
  cheaper than originally assumed. Still deferred; the token comes first.

### What binding to the LAN actually took **[revised in step 6]**

Four decisions the brief left implicit, each of which had exactly one safe
answer once it was written down:

- **The bind and the token are one setting, not two.** `PCMON_HOST` defaults to
  `0.0.0.0` now, but a non-loopback bind with no token configured **falls back
  to loopback and says so loudly**, printing a generated token to paste in. It
  falls back rather than refusing to start, because this process exists to be
  recording when something goes wrong and a configuration mistake must not be
  able to stop it — and the resulting failure, a phone that cannot connect,
  announces itself immediately.
- **The bundle is open; the data is closed.** Everything under `/api` and the
  WebSocket need the token. The page does not, because the page is where the
  token gets typed. Nothing in it is a secret and it shows nothing until an
  authenticated request answers.
- **Loopback is exempt by default.** Anything on this machine can already read
  LHM's own unauthenticated server on 8087, so a token here would guard a copy
  of data sitting open one port away — while making the desktop dashboard, the
  Vite dev proxy and every `curl` in the README carry a secret.
  `PCMON_AUTH_ALLOW_LOOPBACK=false` for anyone who disagrees.
- **The WebSocket takes the token in the query string**, because browsers give
  `WebSocket` no way to set a header, and an unauthorised socket is *accepted
  and then closed with 1008* rather than refused — a refused handshake reaches
  JavaScript as an `error` with no detail, indistinguishable from a backend
  that is switched off, and those two want opposite responses from the client.

### The PWA is a manifest, not a service worker **[revised in step 6]**

The brief asks for "PWA manifest for home-screen install", and that is exactly
what shipped — no service worker, which turns out not to be a shortcut:

- Chrome's install prompt requires a **secure context**. This is served over
  plain HTTP on a LAN, so a service worker could not register here even if one
  existed, and Android will not offer to install the app.
- **iOS Safari's "Add to Home Screen" needs no secure context** and does honour
  the manifest, the icon, `display: standalone` and the dark status bar. That
  is the install path that works today.
- A service worker in front of live telemetry would be a cache in front of the
  one property this dashboard exists to have, so its absence is not a gap to
  close later. If off-LAN access via Tailscale ever brings HTTPS with it, the
  install prompt follows for free.

One consequence worth knowing before it surprises someone: iOS gives a
home-screen web app **its own storage container**, separate from Safari's. The
token entered in Safari is not visible to the installed app, which asks for it
once more on first launch. That is one extra paste, not a bug.

## Frontend requirements

One React bundle, three routes.

### Toolchain **[decided in step 4]**

**Vite 7 + React 19 + TypeScript**, in a `frontend/` sibling to `backend/`.
Plain CSS with custom properties rather than Tailwind: the palette below is
fixed and small, and expressing it as design tokens keeps "nominal gets no
accent" enforceable in one place instead of spread across utility class names.

**The dev server proxies `/api` and `/ws` to 8088 rather than pointing the
client at a second origin.** In production the backend serves the built bundle
same-origin because LHM sets no CORS headers — a cross-origin frontend cannot
exist here at all. If development used an API base URL, it would be exercising
a topology production never runs, and the first thing to break on deploy would
be the thing that was never tested. So there is no base URL, no `VITE_API_URL`,
and no CORS middleware anywhere: every request the client makes is relative.
`vite.config.ts` needs `ws: true` on the `/ws` entry or the upgrade is proxied
as plain HTTP and the live feed silently never connects.

Build output is `frontend/dist`, served by FastAPI from `/`, with unknown
non-API paths falling back to `index.html` so `/mini` and `/m` survive a hard
refresh. An unknown `/api/*` path still returns a JSON 404 — a mistyped
endpoint answering 200 with a webpage is a bad afternoon.

### `/` — fullscreen dashboard

- Configurable tile grid: drag to rearrange, resize, add, remove. Layout
  persisted to the backend.

  **[revised in step 5]** Twelve columns, a 40px row unit, tiles carrying
  `x, y, w, h` in cells, with **upward gravity** so removing a tile closes its
  hole. Gravity is vertical only — a tile must never drift columns because a
  neighbour went away — so new tiles are placed by a first-fit scan rather than
  left for gravity to tuck away. One function settles every arrangement, so
  drag, resize, add and remove cannot disagree.

  Drag and resize live behind an **arrange** toggle, off by default. This
  dashboard is meant to run fullscreen on a second monitor, where a stray
  pointer should not be able to rearrange it, and a permanent grab cursor and
  corner grip are decoration for the overwhelming majority of the time nobody
  is rearranging anything.

  Below the width where a column would be under 90px the saved geometry is
  **given up rather than squeezed**: tiles flow in reading order at a clamped
  width and arrange is disabled. A layout authored on a wide grid cannot be
  honoured by a 4-column viewport, and pretending otherwise yields neither the
  saved layout nor a usable one.

  **No drag-and-drop dependency was taken.** The frontend still has none beyond
  React. `react-grid-layout` would bring its own CSS, transform positioning and
  a resize package, and nothing else here will use it — `/m` is not a shrunk
  grid and `/mini` is a dense list. The placement rule is the part with
  judgement in it; it is ~120 lines with its own test file.
- Tile types: single readout, sparkline, multi-line graph, bar/load meter, text
  list.
- Sensors chosen from a searchable picker grouped by hardware, derived included,
  static sensors hidden by default.
- Per-tile thresholds for normal / warm / critical, user-configured.
- History view: overlay any sensors over any range. Mark alert events and gaps,
  distinguishing clean from dirty shutdowns.

  **[revised in step 8] It is its own route, `/history`, and it overlays by
  sharing a time axis rather than by superimposing traces.** Two decisions,
  both forced by things already settled:

  - A route rather than a panel on `/`, because it has its own persisted
    channel list — which by the step-5 rule means its own layout document,
    named `history`, loaded through the same `useLayoutDoc`. The **span**
    persists on it as `window_seconds`; the absolute window does not, because
    reopening the view on last Tuesday shows nothing about now and gives no
    hint why.
  - **One lane per sensor, one shared axis, markers spanning all of them.**
    "Overlay any sensors" is asking for one comparison — did the fan drop
    *before* the temperature rose — which needs a common time axis and does not
    need a shared y-axis. It could not have one honestly: °C and RPM on one
    scale is a picture of the larger number, and telling superimposed traces
    apart needs either colour, which here means a fault, or a legend the eye
    has to walk back to. Lanes give each series its own scale and leave the
    palette meaning what it means everywhere else.

  **Five gap classes, three tones, so tone cannot be the only signal.** Each
  class also has its own hatch — dense red for `dirty`, opposing diagonals for
  `stall` and `unknown`, and two directions of dim hairline for `clean` and
  `process` — and the legend shows the same swatch, listing only the classes
  actually present. An alert is a wash rather than a weave, because it is a
  verdict about a value and not a hole in the record.

  Clicking an event moves the range to it; expanding one shows the **process
  snapshot**, which is the answer to "what was running" that the alert engine
  has been taking since step 3 and that nothing could read until now.
- Connection state shown honestly with three distinct states: live,
  disconnected, and **source frozen**. Auto-reconnect.

### `/mini` — compact always-on-top

A handful of chosen sensors, dense, readable across the desk. Own persisted
sensor selection and window geometry. Must also work in a plain browser tab.

**[revised in step 7] "Selection and geometry" is one sentence and two
storage decisions.** The selection is a layout document named `mini`, stored
by the backend and reached through the same `useLayoutDoc` rules as the other
two views. The geometry is **not**: it lives in the shell's own file under
`app.getPath('userData')`. Four reasons, of which the first decides it:

- **A rectangle is only meaningful against a set of displays.** A saved
  `x: 2600` is a good position with the second monitor attached and invisible
  without it. Validating it needs `screen.getAllDisplays()`, which the Python
  backend structurally cannot see — so storing the value there would put it
  somewhere that cannot check it.
- **`/mini` must work in a plain browser tab**, and this brief says so. A tab
  has no geometry to restore. A field inert on one of two supported hosts is a
  field in the wrong document.
- **It is per-installation, not per-view.** The phone and the desktop share a
  backend precisely so a channel list chosen on one is the list on the other.
  Window position is the opposite, and syncing it would be a bug.
- **Write frequency, which is the step-5 layout argument coming out the other
  way.** A drag moves a tile a few times a session; dragging a *window* fires
  `move` continuously, and the store's skip-if-unchanged cannot help because
  the value genuinely changed every time.

The cost, stated rather than glossed: a reinstall keeps the channel list and
loses the window position. That is the right way round — the list is the work.

Note also that `/mini` is a stacked list like `/m`, and stores itself with the
same one-column encoding, now shared in `lib/stack.ts`. What differs is
density (one line per channel, not a 76px block), the default rate (1 Hz on
loopback rather than 5s over a radio), and that it takes all eight starter
channels rather than the phone's six.

### `/m` — phone

Not a shrunk grid — drag-and-resize on a 6" screen is unusable. Stacked list of
a chosen subset, large numbers, thresholds coloring the row. Subscribes to only
those sensors at a slower rate. PWA manifest for home-screen install.

**[built in step 6]** Nothing in `lib/grid.ts` or `components/Grid.tsx` is
reached for. The list is ordered by two arrow buttons rather than a drag, which
would compete with the scroll it sits inside. Three things are shared rather
than rebuilt, and one is deliberately not:

- the **sensor picker**, because searching 261 sensors by term is the hard part
  and it was already solved — it gets larger targets and a 16px search field
  below 640px, and nothing else;
- the **starter channel set**, in `lib/starter.ts`, so a first run on a phone
  and a first run on the desktop cannot silently diverge (the phone takes the
  first six);
- the **layout load-and-save rules**, in `state/useLayoutDoc.ts`, because "a
  404 is the only thing that grants permission to write" is subtle enough that
  three copies of it would mean one of them being wrong, silently, at the cost
  of someone's layout.

Not shared: **the subscription is never widened.** The dashboard streams every
sensor while its picker is open so each row ticks; a phone asks for one
snapshot instead — which carries the full sensor set regardless of the
subscribed subset — and shows values current as of the moment the picker
opened. 261 values a poll over a phone radio to browse a list is not a trade
worth making.

The document is stored as a **one-column grid**: `columns: 1`, every tile at
`x:0, w:1, h:1`, and `y` carrying position in the list. Not a trick — a single
column is literally what the layout is — and it means the phone's document
validates through the same server-side rules as the dashboard's, with no schema
change and no second code path.

## Electron shell

A **thin client** owning window behavior and nothing else. Same routes, same
server, no duplicated sensor logic.

- On launch, hit `/api/health`; if the backend is down, say so with a start
  button rather than showing a blank window.
- Never runs elevated.
- **Main window:** `/` dashboard, frameless, custom titlebar, `-webkit-app-region: drag`.
- **Compact window:** separate always-on-top window on `/mini`, frameless,
  remembered geometry, opacity slider, global hotkey to summon/dismiss.
- Launch at login via `setLoginItemSettings`; close to tray.
- Native `Notification` for alerts arriving over the WebSocket — more reliable
  than Python toast libraries. Backend still owns evaluation and ntfy still
  fires, so closing Electron never silences an alert.
- `contextIsolation: true`, no node integration, narrow preload IPC surface.
- electron-builder → NSIS installer.

**Deferred, not cancelled:** tray icon rendering current CPU/GPU temp as text
(needs an offscreen render — `@napi-rs/canvas` or hidden window + `capturePage`),
and click-through overlay via `setIgnoreMouseEvents({ forward: true })`. Neither
works over exclusive-fullscreen games.

## Development tooling

**Replay mode.** Raw payloads recorded to JSONL and replayed through the real
parsers, so a capture stays valid after parsing changes and a real thermal event
can be replayed against the alert engine.

**Synthetic source** with `idle` / `load` / `runaway` scenarios. `runaway` drops
a fan to 0 RPM at t=30s and walks the CPU up ~1 °C every 4 s — the slow-drift
shape a fixed threshold catches too late.

## Design direction

Not a SaaS analytics dashboard. The reference is lab test equipment: a chart
recorder, a scope, a rack-mounted monitor. It runs in a dim room on a second
display and must be readable from across the desk.

- **Palette:** ground `#0B0E11`, panel `#151A20`, rule `#242B33`, text `#D8DEE4`,
  dimmed label `#6B7885`. Amber `#E8A33D` warm, `#D64545` critical. Nominal gets
  no accent at all — color means something is wrong, so a healthy dashboard is
  near-monochrome.
- **Type [revised]:** condensed grotesque for labels; monospace with **tabular figures**
  for every numeric readout. Decimal places are a property of the *unit*, never
  of the current magnitude — a fan reading `841.0` then `1201` as it crosses a
  power of ten is exactly the cheap-feeling jitter to avoid.

  Resolved to **Bahnschrift** for labels and **Cascadia Mono** for numerals,
  both confirmed present on this machine and neither needing a webfont — the
  dashboard will be served to a phone on a LAN that may have no route out.
  Bahnschrift is the DIN-derived variable face Windows ships, which is exactly
  the instrument-panel character this wants. Note that 44 of this machine's
  sensors report an **empty unit**, so decimal places fall back to the sensor
  *type* there (`Factor` wants two places, `Control` none) rather than to a
  single global default.
- **No success colour [revised].** The throwaway dev page had a green "live"
  dot. That spends the one signal this palette has on the state that needs no
  signal at all, so it is gone: `live` is monochrome, and the connection chip
  takes colour only when something is wrong.
- **Signature element:** a continuous strip-chart across the bottom edge,
  scrolling right to left, last 60 minutes of every tracked sensor as thin
  overlaid traces. Ambient rather than precise; it makes slow drift visible
  without anyone reading a number.
- No skeuomorphic gauges, no gradients, no decoration that isn't data.
- Respect `prefers-reduced-motion`.

## Build order

1. ~~Backend poll + parse + merge + WebSocket, recording and replay, throwaway
   page proving live values arrive.~~ **Done.**
2. ~~**Packed-frame SQLite persistence**, downsampling, history endpoint, static
   sensor detection, gap and crash detection.~~ **Done.**
3. ~~Alert engine — thresholds, then baseline drift — with ntfy push and
   process snapshots.~~ **Done.**
4. ~~React shell, sensor picker, readout and sparkline tiles, fixed
   layout.~~ **Done.**
5. ~~Drag-and-resize grid with persisted layout.~~ **Done.**
6. ~~`/m` phone route, LAN binding, token auth, firewall rule, mDNS.~~ **Done.**
7. ~~Electron shell: main window, `/mini` compact always-on-top, notifications,
   launch at login.~~ **Done.** 17/17 in a real Electron process against live
   LHM, all three failure modes forced, NSIS installer built with its
   `asInvoker` manifest verified, and the windows inspected on screen. The
   login item needs the installer run once, which is the operator's to do.
8. ~~History / post-mortem view with event and gap markers, CSV export.~~
   **Done.** `/history` renders the real recorded past of this machine — its
   gaps, its alerts and the process snapshots taken when they fired — and
   `GET /api/export` writes it out as CSV. 29 new pure tests, 17 on the export,
   and every marker class rendered and read back out of the DOM.
9. ~~Strip chart and visual polish.~~ **Done — and with it, the build.** The
   strip carries every non-static Temperature and Fan across the bottom edge of
   `/`, each trace drawn as its departure from its own hour median on a scale
   fixed by unit. "Every tracked sensor" was decided rather than implemented
   literally: Load, Clock, Voltage and Power track *what the machine is doing*
   and would bury the drift this exists to show. 19 new pure tests, verified
   against this machine's own live hardware and a forced backend outage.

Alerting sits ahead of the UI deliberately. The dashboard is the nice part; the
alert is the part that saves the CPU.

## What the strip chart turned out to mean

Written down because the brief's one sentence — "last 60 minutes of every
tracked sensor as thin overlaid traces, ambient rather than precise" — left
three things open, and the answers are what make it readable:

- **Overlaid traces cannot be told apart in this palette**, so they are not
  told apart. Every trace is drawn at one weight in one colour, and what makes
  the picture legible instead is that each is plotted as *departure from its own
  median over the window* rather than as its value. A quiet machine is a tight
  band along the centre line and anything drifting peels out of it. That needs
  no y axis, because a height is a difference and not a value.
- **The scale is fixed by unit** — ±10 °C, ±400 RPM, measured from a real
  in-use hour and a real idle hour on this machine — and never derived from the
  data. A chart that rescales itself draws a 0.2 °C wobble and a 20 °C climb
  identically, which is the opposite of the requirement.
- **Beyond the band the scale compresses rather than clipping or clamping.**
  Clipping hides the one sensor that has gone badly wrong; clamping pins it flat
  against the edge where it looks like a calm sensor sitting high.

## Open decisions

- Which of `Temperature #1`–`#5` is inlet air, VRM and chipset. Resolve
  empirically under sustained load, then set `PCMON_AMBIENT_SENSOR_KEY`.
- Whether a future AIO's pump RPM and coolant temp get a dedicated "cooling
  health" panel. *Leaning:* no — ride the generic derived-sensor mechanism.
- Whether GPU die hotspot becomes available in a later driver or LHM release.
