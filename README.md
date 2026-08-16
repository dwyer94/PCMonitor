# PCMonitor

Self-hosted hardware telemetry: live dashboard, phone access over the LAN, and
a persisted history so an unexplained shutdown leaves evidence behind.

See [hw-dashboard-brief.md](hw-dashboard-brief.md) for the full design and
[CLAUDE.md](CLAUDE.md) for a code-level orientation. Behind that orientation:
[docs/code-map.md](docs/code-map.md) annotates every file,
[docs/decisions.md](docs/decisions.md) holds the argument behind each one, and
[docs/traps.md](docs/traps.md) records what has already gone wrong.

## Status: all nine steps complete

Verified against real hardware, not just assumed:

- **247 sensors** from LHM + NVML, elevation check passing, **9.7 ms per poll**
  (it was 242 in step 1 — an extra network interface and more per-DIMM
  sensors since; the count is not a constant)
- **Parsing** — 6/6 tests, covering locale separators, non-breaking spaces, and
  a genuine `0 RPM` staying distinct from a missing reading
- **NVML on the actual RTX 5080** — core temp, clocks, power, utilization, VRAM
- **Record → replay** — captures round-trip through the real parsers
- **Staleness watchdog** — trips exactly N identical polls after a source wedges
- **WebSocket** — snapshot on connect, sensor-subset filtering, rate limiting
- **Auto-fallback** — synthetic source when LHM is unreachable
- **Packed-frame history** — 26/26 storage tests, one commit per second at
  `synchronous=FULL`, three tiers, static filtering, crash detection
- **Alert engine** — 37/37 tests. Threshold and baseline-drift rules, process
  snapshots, ntfy push, CRUD on `/api/alerts`. Proven on the `runaway`
  scenario, and proven *silent* against live hardware with six fans reading
  0 RPM
- **React shell** — sensor picker over every sensor, readout and sparkline
  tiles, all three connection failure modes, alert toasts. Driven against live
  LHM *and* against the `runaway` scenario; see [the frontend
  section](#the-dashboard) below
- **Drag-and-resize grid** — 14/14 placement tests plus 19/19 layout-store
  tests. Drag, resize, add, remove and keyboard nudges, persisted to
  `/api/layout`, with a step-4 `localStorage` dashboard migrated on first load.
  Exercised against live LHM and through all three failure modes; see
  [The grid](#the-grid)
- **LAN access with token auth** — 25/25 auth tests, and the whole path forced
  over this machine's real address rather than a mock: loopback exempt,
  `<lan-ip>` refused without a token, the WebSocket closed with 1008 on a
  wrong one, and `pcmonitor.local` resolving from the published mDNS record.
  See [Getting a phone on it](#getting-a-phone-on-it)
- **`/m` phone route** — 10/10 channel-list tests. A stacked list with its own
  persisted selection under the layout name `m`, seeded from the live catalog,
  at a slower per-client rate confirmed on the wire. Driven through all five
  failure modes. See [The phone route](#the-phone-route)

- **Strip chart** — 19/19 tests. Sixty minutes of every non-static Temperature
  and Fan across the bottom edge of `/`, overlaid, each drawn as its departure
  from its own hour median on a scale fixed by unit. Verified against live LHM
  and a forced backend kill and restart. See [The strip
  chart](#the-strip-chart)

### Step 9 is done, and it was the last one

The signature element the brief asks for, plus the four things step 8 left
untidy. Both are described below — [The strip chart](#the-strip-chart) for the
first, and it is worth reading even if the code is not, because the chart has no
axis and no legend entries and the argument for what a height on it means lives
there.

The polish, briefly:

- `/history`'s lane header **folds onto a second row** below 860px instead of
  hiding the hardware name and the min/max. A narrow window is most likely a
  phone, and a post-mortem that silently stops saying which of two
  identically-named sensors you are looking at is worse than one that wraps.
- The event detail is **fields rather than a JSON dump**. `boot_ts` reads
  `Aug 13 18:42:21` and `gap_seconds` reads `66s`, which are the two questions
  a gap event exists to answer. Anything with structure in it — the
  Kernel-Power record behind a crash verdict — is still printed verbatim.
- `/m` and `/mini` **disambiguate two channels with the same sensor name**. A
  GPU reports both a temperature and a load called `GPU Core` and the starter
  set picks both, so a phone showing only names put two rows on screen reading
  `GPU Core / NVIDIA GeForce RTX 5080` with different numbers and nothing to
  tell them apart. `/m` has room for the type on every row; `/mini` adds it only
  where two chosen channels actually collide.
- A process that held a GPU context but reported no utilisation now says
  **`held a context, no sm reading`** instead of `—% sm`, which was honest and
  looked like a number with a unit.

### Step 8 is done

The post-mortem view exists, and it was built against this machine's own
recorded past rather than against fixtures. Step 9 — the strip chart and visual
polish — is the last one; see [HANDOFF-step9.md](HANDOFF-step9.md).

- **`/history`** — 29/29 range, marker and series tests. One shared time axis,
  one lane per channel, alert spans and all five gap classes drawn distinctly,
  a crosshair reading every lane at one instant, drag-to-zoom, and an event
  list that jumps the range and expands to the process snapshot. Its own
  persisted channel list under the layout name `history`, through the same
  `useLayoutDoc` rules as the other three views. See
  [The post-mortem view](#the-post-mortem-view)
- **CSV export** — 17/17 tests. `GET /api/export` streams the same window the
  chart is showing; `GET /api/export/events` writes the markers. An absent
  reading is an empty field and a gap is a jump in the timestamps. See
  [CSV export](#csv-export)
- **Forced rather than assumed** — a real 34s gap drew one unbroken path per
  lane until a time-step threshold was added, which is a bug that only real
  data produces; `dirty`, `stall` and `unknown` gaps were injected into a
  *disposable copy* of the database to render the three classes this machine
  has never actually recorded; an empty range, a 30-day range and a
  never-existed sensor were all driven through the running app

### Step 7 is done

Everything that can be checked from a keyboard has been, and the parts that
needed eyes have been looked at.

Done and proven:

- **`/mini`** — a dense readout, one line per channel, with its own persisted
  selection under the layout name `mini`, seeded from the live catalog by the
  same heuristic `/` and `/m` use. The one-column encoding `/m` introduced is
  now shared in `lib/stack.ts`; `test_phone.ts` passes unchanged through that
  extraction, which is the check that it was a genuine extraction and not a
  rewrite. **34/34 frontend tests** (10 new), typecheck clean.
- **The shell** — `electron/`, with no runtime dependency at all. **44/44
  pure-module tests**, and **18/18 assertions inside a real Electron process**
  against live LHM: renderer isolation (`require`, `process` and `module` all
  unreachable from the page), a bridge with no data surface, `/mini` deriving
  and persisting its own document without touching the dashboard's, live
  values over its own socket, window geometry stored shell-side and **absent
  from the layout document**, a compact window that repairs its own
  always-on-top after something else strips it, cross-window notification
  dedupe through the real IPC, an off-origin navigation refused, and
  `startBackend` refused from a remote page.
- **All three failure modes forced, not assumed.** With nothing on the port,
  the shell lands on its local launcher and keeps re-probing — **12/12**, on a
  path that had been written and never executed. With the backend *killed
  under open windows*, the loaded page reports the drop itself in its own
  critical banner and the shell deliberately does not intervene, leaving the
  window on the app rather than replacing a working diagnostic with a launcher.
  And `--source replay` looping a one-line capture reaches `frozen`, with the
  banner naming the poll count and saying the hardware behind the numbers is
  unobserved.
- **The NSIS installer builds.** `PCMonitor-Setup-0.7.0.exe`, and the two
  claims that matter are verified rather than configured-and-hoped: both the
  app executable and the installer carry `requestedExecutionLevel: asInvoker`
  in their embedded manifests, and `build/icon.png` is confirmed present inside
  `app.asar` — `buildResources` is not packed by default, and the tray icon
  reads that path at runtime.

**Looked at, finally.** Everything above was verified programmatically, so the
dashboard and the compact window were put on screen and inspected by eye: the
frameless titlebar, the compact readout's density and the two windows side by
side all read correctly. That is an eyeball, not an assertion, and it is
recorded as such.

One thing remains unverified: the **login item**, which is deliberately refused
while unpackaged and therefore cannot be exercised until the installer is run.
The installer is built and its manifest checked; running it is left to the
operator — see [Running and installing it](#running-and-installing-it).

Three bugs were found and fixed on the way. Two are worth repeating here
because they generalise.

The elevation check ran `whoami` through `PATH`, which on any machine with Git
for Windows resolves to a POSIX `whoami` that rejects `/groups` — so the check
reported "not elevated" unconditionally, including on an elevated process. A
safety check whose failure mode is indistinguishable from success has to be
verified against the case it is meant to catch.

And the always-on-top assertion that blocked a whole session was **not a test
problem**. Chased with a second witness — `GetWindowLong(GWL_EXSTYLE)` read
from outside the process — Electron's getter turned out to have been honest
every single time: the window genuinely was not floating. The cause was a
fullscreen game holding the foreground, under which Windows *refuses* a runtime
`setAlwaysOnTop(true)` and clears the flag on the way, while granting the same
thing when it is set at window creation. So the shell's window floated and the
operator's toggle could not turn floating back on — a real bug, shipped,
found only because the false assertion was treated as possibly true. The
earlier note in the code claiming the getter merely "lagged" was itself the
misread refusal. See [Always on top is not one setting](#always-on-top-is-not-one-setting).

Then: step 8, the history / post-mortem view with event and gap markers, and
CSV export.

### Storage costs more than the brief estimated

Measured, by writing a full simulated day through the real schema and write
path — see [the note below](#on-disk-growth-measured-not-estimated). The brief
projected ~50 MB/day; the actual figure for this machine is **~91 MB/day** at
full resolution. The method was right, the assumed sensor count was not.

## Running it

```bash
cd backend && .venv/Scripts/python.exe -m pcmonitor
```

Then open <http://127.0.0.1:8088>. The default `--source auto` uses Libre
Hardware Monitor if it can reach it and falls back to the synthetic source
otherwise, so this works before LHM is set up.

That serves the last **built** frontend. To work on the UI:

```bash
cd frontend && npm install && npm run dev
```

which runs Vite on <http://127.0.0.1:5173> with hot reload, proxying `/api` and
`/ws` back to 8088. To update what the backend itself serves:

```bash
cd frontend && npm run build
```

Both ports run the same same-origin topology deliberately — see
[The dashboard](#the-dashboard). If `frontend/dist` does not exist yet, 8088
falls back to the throwaway step-1 page, which also stays available at `/dev`.

Useful flags:

| Flag | Default | Notes |
|---|---|---|
| `--source` | `auto` | `auto`, `lhm`, `replay`, `synthetic` |
| `--scenario` | `load` | Synthetic only: `idle`, `load`, `runaway` |
| `--port` | `8088` | Backend port |
| `--interval` | `1.0` | Poll seconds |
| `--record` | off | Append raw payloads to `backend/data/capture.jsonl` |
| `--reload` | off | Autoreload while developing |

Anything settable by flag is also settable by env var with a `PCMON_` prefix
(`PCMON_PORT=9000`) or in `backend/.env`. Most settings have no flag and are
env-var only:

| Setting | Default | Notes |
|---|---|---|
| `PCMON_HOST` | `0.0.0.0` | **Falls back to `127.0.0.1` with no token set** — see [Getting a phone on it](#getting-a-phone-on-it) |
| `PCMON_AUTH_TOKEN` | unset | Shared bearer token. Unset means loopback-only; nothing is generated for you |
| `PCMON_AUTH_ALLOW_LOOPBACK` | `true` | `false` demands the token from 127.0.0.1 too |
| `PCMON_SSL_CERTFILE` | unset | TLS certificate. Setting this makes the port **HTTPS-only** — every `http://` URL to it stops answering. See [Installing it as an app](#installing-it-as-an-app) |
| `PCMON_SSL_KEYFILE` | unset | Private key for the above. **Both or neither**: half a pair logs the missing half and serves plain HTTP rather than refusing to start |
| `PCMON_MDNS` | `true` | Publishes `pcmonitor.local` and an `_http._tcp` service — `_https._tcp` when serving TLS. Never fatal |
| `PCMON_MDNS_HOSTNAME` | `pcmonitor` | The name before `.local` |
| `PCMON_MDNS_ADDRESS` | auto | Pins the advertised address; auto picks the one the routing table would use |
| `PCMON_FRONTEND_DIST` | `frontend/dist` | Built React bundle served from `/`. Missing is not an error — `/` falls back to the step-1 page |
| `PCMON_LHM_URL` | `http://127.0.0.1:8087/data.json` | |
| `PCMON_LHM_TIMEOUT` | `2.0` | Per attempt |
| `PCMON_LHM_STARTUP_WAIT` | `30.0` | How long `auto` keeps probing before falling back. `0` falls back on the first failure, which is what a machine with no LHM installed wants |
| `PCMON_ENABLE_NVML` | `true` | |
| `PCMON_STALE_POLLS` | `10` | Identical polls before a source is called `frozen` |
| `PCMON_KEEPALIVE_TIMEOUT` | `30` | Seconds an idle connection is held. Must stay above the frontend's 10s health poll, or every poll rebuilds a connection — uvicorn's own default of `5` is below it and cost six TLS handshakes a minute |
| `PCMON_AMBIENT_SENSOR_KEY` | unset | Pins inlet air; see the open question below |
| **History** | | |
| `PCMON_HISTORY` | `true` | `false` disables persistence entirely; `/api/history` then 503s |
| `PCMON_HISTORY_PATH` | `backend/data/history.db` | |
| `PCMON_HISTORY_ALLOW_FAKE` | `false` | Lets a synthetic or replay source write history. Only with `PCMON_HISTORY_PATH` redirected — see [Fabricated sources are never recorded](#fabricated-sources-are-never-recorded) |
| `PCMON_HISTORY_COMMIT_INTERVAL` | `1.0` | Seconds per commit. This is the durability knob |
| `PCMON_HISTORY_RETAIN_FULL_HOURS` | `24` | Full-resolution tier. Dominates disk use |
| `PCMON_HISTORY_RETAIN_10S_DAYS` | `7` | |
| `PCMON_HISTORY_RETAIN_1M_DAYS` | `400` | Cap on the coarsest tier |
| `PCMON_HISTORY_QUEUE_MAX` | `3600` | Frames buffered before the writer drops; drops are counted |
| `PCMON_HISTORY_GAP_THRESHOLD` | `15.0` | Seconds between frames before a gap event is written |
| `PCMON_HISTORY_PRUNE_ABSENT_HOURS` | `6.0` | A sensor gone this long leaves the packed layout |
| `PCMON_HISTORY_MAINTENANCE_INTERVAL` | `60.0` | Downsample + retention + growth-sample pass |
| `PCMON_HISTORY_MAX_POINTS` | `5000` | Point budget before `/api/history` strides |
| **Static sensors** | | |
| `PCMON_STATIC_DETECTION` | `true` | |
| `PCMON_STATIC_MIN_SAMPLES` | `1800` | 30 min at 1 Hz. See the caveat below — this is not a safety mechanism |
| **Crash detection** | | |
| `PCMON_CRASH_DETECTION` | `true` | Startup boot-time + event-log check. Needs no elevation |
| **Alerting** | | |
| `PCMON_ALERTS` | `true` | `false` stops all evaluation; `/api/alerts` still serves rules |
| `PCMON_ALERTS_PATH` | `backend/data/alerts.json` | Rules. Hand-editable |
| `PCMON_ALERTS_SEED_DEFAULTS` | `true` | Writes the starter set only when the file is absent |
| **Layouts** | | |
| `PCMON_LAYOUT_PATH` | `backend/data/layouts.json` | Dashboard layouts, one document per view. Hand-editable. **Nothing is seeded** — see [The grid](#the-grid) |
| `PCMON_ALERT_IDLE_SENSOR_KEY` | auto | Discovered from the frame; pins the idle qualifier |
| `PCMON_ALERT_IDLE_MAX_LOAD` | `20.0` | CPU load below which a sample counts as idle. See below |
| `PCMON_ALERT_IDLE_DWELL` | `120.0` | Seconds the *mean* load must have stayed under that gate before a sample counts. `0` restores the per-sample gate |
| `PCMON_ALERT_MIN_RECENT_SPAN` | `1800.0` | Recorded history the recent window must reach back before a drift rule will answer at all |
| `PCMON_ALERT_RECENT_WINDOW` | `3600` | Recent side of a drift comparison |
| `PCMON_ALERT_BASELINE_WINDOW` | `2592000` | 30 days. Ends where the recent window begins |
| `PCMON_ALERT_BASELINE_INTERVAL` | `300` | How often drift rules run. Never per poll |
| `PCMON_ALERT_BASELINE_MIN_SAMPLES` | `30` | Qualifying samples each window needs before a verdict |
| `PCMON_ALERT_PROCESS_SNAPSHOT` | `true` | Capture top processes when a rule fires |
| `PCMON_ALERT_PROCESS_TOP` | `5` | Rows per list |
| `PCMON_ALERT_PROCESS_CPU_INTERVAL` | `0.5` | CPU% sampling window. psutil needs an interval |
| `PCMON_ALERT_NTFY_TOPIC` | unset | **No topic means no push.** Nothing is invented for you |
| `PCMON_ALERT_NTFY_URL` | `https://ntfy.sh` | Point at a self-hosted container instead |
| `PCMON_ALERT_NTFY_TOKEN` | unset | Bearer token, for a protected topic |
| `PCMON_ALERT_NOTIFY_RESOLVE` | `true` | Recovery notices, at minimum priority so they never buzz |

History lives under `backend/data/`, which is gitignored along with captures.

### Ports

LHM's default is 8085; something else on this network already answers there,
so this project uses **8087 for LHM** and **8088 for the backend**.

### Setting up Libre Hardware Monitor

Installed and confirmed working on this machine. For a fresh setup:

1. Download the latest release from the LibreHardwareMonitor GitHub releases page.
2. **Run it as Administrator.** Without elevation it silently omits CPU package
   temperatures and fan tachometers. The backend detects this and says so
   rather than rendering a plausible-looking but gutted dashboard.
3. Options → Remote Web Server → Port **8087** → Run.
4. Restart the backend; `--source auto` will pick it up. Confirm with
   `curl http://127.0.0.1:8088/api/health` — `source` should read `lhm`.

GPU readings come from NVML in-process regardless, so the GPU works without LHM.
Driver 596.49 does **not** expose the memory-junction temperature through NVML,
so GPU hotspot depends on LHM.

#### Starting it automatically

LHM's Options menu has *Run On Windows Startup*, and it registers a **Task
Scheduler** entry rather than a `Run` key specifically so the task can carry
"run with highest privileges" — which is what lets it start elevated with no
UAC prompt. Combined with *Start Minimized* and *Minimize To Tray* there is no
window and no manual step. Verify with:

```bash
powershell -c "(Get-ScheduledTask LibreHardwareMonitor).Principal | Format-List RunLevel,LogonType"
```

`RunLevel: Highest` is the property that matters. Two things it does *not* give
you: the trigger is at **logon**, not at boot, so nothing is recorded between
power-on and sign-in; and moving the LHM folder leaves the task pointing at the
old path, silently — re-register it by toggling *Run On Windows Startup* off and
on after the move.

#### Fabricated sources are never recorded

`auto` picks a source **once**, at startup, and never revisits it. Two things
follow, and both are in `app.py`:

The probe **retries** for `PCMON_LHM_STARTUP_WAIT` before falling back. LHM is
launched by that logon-triggered task and has to build its whole hardware tree
before it listens, while the backend only has to bind a port — so on a shared
logon the backend usually wins the race, and a single failed probe would then
be permanent for the session.

And a synthetic or replay source is **not wired to the recorder at all**,
whatever `PCMON_HISTORY` says. Their sensor keys deliberately match this
machine's real ones — `synthetic.py` says so in its docstring, so that moving to
the real source is not a rename exercise — which means recording them does not
add a distinguishable run alongside the history, it edits the history, and the
baseline drift rules take a 30-day median of that table. A convincing forgery of
a healthy machine is the one thing this project must not write down. Set
`PCMON_HISTORY_ALLOW_FAKE=true`, with `PCMON_HISTORY_PATH` redirected, to
populate a scratch database on purpose.

### Starting the backend at logon

LHM's task above is half of it. The backend needs its own, and the two are not
symmetrical: **LHM's must be elevated and the backend's must not.** That is why
this is a second task rather than one script starting both — a single task
carrying "highest privileges" would hand the backend an authority the whole
design spends effort not needing.

Register it from a **normal, unelevated** PowerShell:

```bash
powershell -ExecutionPolicy Bypass -File scripts\register-backend-task.ps1
```

The script refuses to run elevated rather than trusting you to remember, and
`-Remove` unregisters it. It will not register a task if `backend\.venv` has no
interpreter, because that task would succeed at every logon and record nothing.

Then sign out and back in, or `Start-ScheduledTask -TaskName 'PCMonitor backend'`.
Verify the way this file verifies everything else — by asking the running
process, not by reading the task state:

```bash
curl http://127.0.0.1:8088/api/health
```

`source` must read `lhm`. A task in state `Ready` and a machine recording
nothing look identical from Task Scheduler.

#### Why there is a .vbs in a project with no other scripting

`scripts\start-backend.vbs` looks like an affectation and is not. Both obvious
task actions fail, and the second fails silently:

| Action | What happens |
| --- | --- |
| `python.exe -m pcmonitor` | Works, and Task Scheduler gives an interactive console app **a console window** at every logon. There is no setting that hides it — the task's own *Hidden* checkbox hides the task, not the window — and closing that window kills the recorder. |
| `pythonw.exe -m pcmonitor` | Opens no window and **exits 1 immediately.** `pythonw` has no stdout, and the logging handlers write to it during startup. |

The second was measured rather than reasoned about: the identical invocation
succeeds when stdout and stderr are redirected to files and fails when they are
not. Nothing reaches Event Viewer beyond an exit code, so it presents as a task
that ran fine.

So the streams have to go somewhere, which needs a shell, and the shell has to
start hidden — `WScript.Shell.Run <cmd>, 0, False`. Output is appended to
`%LOCALAPPDATA%\PCMonitor\backend.log`, never truncated, because a startup
failure is most of what that log is for. It is not rotated; it grows about a
line a second while the poll loop is healthy.

Two settings in the task are load-bearing. The trigger carries a **20-second
delay**, because LHM has to enumerate every chip before it answers on 8087 while
the backend only has to bind a port — the `auto` probe survives losing that race
on its own, but there is no reason to make it. And `ExecutionTimeLimit` is zero,
meaning never terminate: the default is three days, and a recorder killed on day
three is exactly the gap this project exists to make impossible to miss.

If you edit that script, keep its **UTF-8 BOM**. `powershell.exe` 5.1 reads a
BOM-less UTF-8 file as ANSI, and the em-dashes in its comments then break the
parse with an error that points at an unrelated line. `firewall.ps1` is pure
ASCII and so never needed one.

## This machine's sensor inventory

Confirmed against live LHM (266 sensors, elevation check passing):

| Hardware | Sensors | Notes |
|---|---|---|
| AMD Ryzen 7 9800X3D | 64 | `Core (Tctl/Tdie)` and `CCD1 (Tdie)` only — AMD exposes no per-core temps |
| NVIDIA RTX 5080 | 41 | `GPU Core`, `GPU Memory Junction` — **no die hotspot**. Includes `D3D Copy #1`–`#6` |
| ITE IT8696E (SuperIO) | 25 | `Temperature #1`–`#5` unlabeled; `Fan #1`–`#5` |
| ITE IT87952E (SuperIO) | 17 | the second chip; `Fan #1`–`#3` |
| Samsung 990 EVO Plus 4TB | 21 | temps, wear level, TBW |
| 2× Micron DDR5 | 42 | per-DIMM temps |
| 10 network interfaces | 50 | includes Tailscale and two NordVPN adapters |
| Total / Virtual Memory | 6 | |

11 fans across three devices: 5 headers on `IT8696E`, 3 on `IT87952E`, 3 on the
GPU. **There is no hardware called `Fans`** — that was the category node the
step-9 fan bug mistook for a device, and an inventory that lists one is
describing the bug. Each fan is attributed to the chip that owns it.

The count moved from 242 to 266 across two fixes, and none of it is new
hardware: attributing fans to their chips and numbering the GPU's repeated
engine sensors both recovered readings that were being overwritten before they
reached a frame.

### Known gaps to resolve

**No GPU die hotspot.** Neither LHM nor NVML (driver 596.49) reports one for
Blackwell, so the >20 °C pad-degradation early warning is unavailable on this
card. `gpu_hotspot_delta` correctly emits nothing rather than substituting
memory junction, which is a different sensor with a wider healthy range.

**Board temperatures are unlabeled.** Which of `Temperature #1`–`#5` is inlet
air, VRM or chipset is not knowable from LHM. `CPU Package Over Ambient`
currently falls back to the coolest (`#1`, ~39 °C), which is a reasonable proxy
but unverified. To pin it down, run a sustained CPU load and watch which sensor
tracks VRM heat, then set:

```
PCMON_AMBIENT_SENSOR_KEY=ITE IT8696E|Temperature|Temperature #1
```

**~30 sensors are static configuration, not telemetry** — `Thermal Sensor High
Limit`, `Critical Temperature`, `Temperature Sensor Resolution` and similar.
Handled in step 2: a sensor observed `PCMON_STATIC_MIN_SAMPLES` times (default
1800, i.e. 30 minutes at 1 Hz) without ever changing is classified static,
dropped from the packed blob and hidden from the picker by default.

Two properties keep that honest. **Classification is provisional forever** — the
first differing value flips a sensor back to dynamic permanently, and does so
before the frame carrying that value is written, so the transition sample itself
is recorded. This is not hypothetical: the GPU idles fan-stopped, so `GPU Fan`
reads a constant 0 RPM for hours and will be classified static before the first
game launches. **Absent is not constant** — a `None` reading advances no
counter, so a sensor that vanishes for an hour has not thereby proved itself
unchanging.

The window length matters more than it looks, and measurement here was
sobering. After **421 samples (7 minutes) against live hardware, 133 of 236
sensors had not changed once** — four times the ~30 genuine constants. The
false positives are all real telemetry that simply had not moved yet at idle:

| Sensor | Value held | Why it is not a constant |
|---|---|---|
| `Core #1` / `#6` / `#8` Clock | 5225 MHz | Pinned at idle boost; moves under load |
| `GPU Fan 1–3` Control | 0 % | Zero-fan idle — the exact trap called out below |
| `Data Downloaded` (9 NICs) | 0 GB | Idle interfaces; a counter, not a constant |
| `Data Uploaded` | 0 GB | Same |

Only about 19 matched a genuine configuration-constant name (`Critical
Temperature`, `Thermal Sensor Critical High Limit`, `Temperature Sensor
Resolution`, `GPU Power Limit`, `Total Space`).

The lesson is that **no window length makes this safe on its own** — 30 minutes
will still over-select, because an idle machine is full of numbers that have not
moved yet. What makes it correct is that classification is provisional and
reverts on the first differing sample, with the layout rebuilt before that frame
is written. The threshold only controls how much clutter is hidden in the
meantime; it is never load-bearing for correctness.

**Six fan `Control` sensors report no value at all, and they are the only
nulls on this machine.** `ITE IT8696E|Control|Fan #1`–`#6` appear in the sensor
list with a `null` reading — present in the metadata, absent from every frame —
and they are the *whole* set: 6 of 242. Measured live, the four
`NVIDIA ... |Control|GPU Fan n` sensors sitting right beside them report a
genuine `0`.

That adjacency is the cleanest test case in the inventory, because the
distinction is the one this project keeps insisting on and here it sits between
two sensors of the same type on the same screen: the board's controls report
*nothing*, the GPU's report *zero*, and rendering both as `0` would invent six
readings. Anything targeting fan control percentages on this board gets
nothing back.

**Idle fans read 0 RPM legitimately.** Five chassis headers are unpopulated and
the GPU runs zero-fan at idle — **eight** sensors in total (`IT8696E` `Fan #3`–
`#5`, `IT87952E` `Fan #1`–`#2`, and `GPU Fan 1`–`3`), so a naive `fan == 0`
alert would fire constantly. Handled in step 3: nothing shipped targets an
empty header, and every zero-RPM rule carries a temperature gate. See
[Fan rules](#fan-rules).

**Fan keys carry the chip that owns the header.** This board has two SuperIO
chips, `ITE IT8696E` and `ITE IT87952E`, and each numbers its own headers from
`Fan #1`. Both expose them under a child node named `Fans`, which LHM draws
with a hardware icon — so for several sessions every fan on the machine was
keyed `Fans|Fan|…` and the two chips' headers overwrote each other. The
tachometers you want are `ITE IT8696E|Fan|Fan #1` and `#2` (the chassis fans,
~1100–1300 RPM) and `ITE IT87952E|Fan|Fan #3` (~985 RPM). If a fan appears to
have stopped between restarts, check `health.collisions` before checking the
fan.

## Persistence

History lives in `backend/data/history.db`. One row per **sample frame**, not
one per sensor per sample — the naive schema would be 21M rows a day at 242
inserts/sec, which cannot be durably committed.

```
frames(ts, layout_id, vals)        vals = float32 array in layout order
layouts + layout_sensors           blob position -> sensor identity
frames_10s, frames_1m              same shape, averaged, with a sample count
sensor_stats                       per-sensor variation, static classification
events                             gaps and alerts, one timeline
growth_samples                     periodic size samples, to measure growth
```

The `events` table is deliberately generic, so alert events land in the same
place as gaps and the history view can render one timeline:

```sql
events(id, ts, ts_end, kind, subtype, severity, sensor_key, message, detail)
```

`ts`/`ts_end` are epoch **milliseconds** (seconds at the API boundary), `kind`
is `gap` or `alert`, `severity` is `info` / `warning` / `critical`, and `detail`
is free-form JSON — carrying the process snapshot for an alert. `sensor_key` is
null for gaps and set for alerts. Events are written on the storage writer
thread, inside the same one-per-second commit as the frames, so an alert and
the frame that triggered it land atomically.

Anything outside the writer thread files an event through the public
`add_event` / `close_event`, which enqueue onto that same queue rather than
opening a second write path. `close_event` finds the row to stamp by
`json_extract(detail,'$.rule_id')`, because the writer is asynchronous and the
caller never learns the id of the row it just wrote.

- **WAL, `synchronous=FULL`, one commit per second.** A real fsync, so a hard
  power loss costs at most the last second. Cheap only because frames are
  packed: at one transaction per second SQLite does not notice.
- **All writes are on one dedicated thread.** The poll listener only enqueues,
  so an fsync can never stall sampling.
- **`NaN` means the sensor was absent from that frame.** Never zero. Blob
  positions never shift; a changed sensor set writes a new layout row and old
  frames stay readable against the layout they were written under.
- **The layout does not churn.** LHM drops a sensor for a poll or two; that
  writes NaN rather than minting a new layout. A new layout is only created for
  genuinely new keys, a static reclassification, or a sensor absent 6 hours.
- **Tiers:** full resolution 24h, 10s averages 7 days, 1min beyond, capped at
  400 days. Both coarse tiers are built from full resolution rather than
  chaining 1m off 10s — chaining would need per-sensor sample counts to weight
  the means correctly, since a sensor can be NaN in only some frames of a
  bucket. Averages skip NaN rather than counting it as zero.

### Gaps and crash detection

A hole in the history is not self-explaining, so it is classified at startup and
written to `events` rather than left for a human to infer from a blank stretch
of chart. `GET /api/events?kind=gap` returns them.

| Subtype | Severity | Meaning |
|---|---|---|
| `dirty` | critical | Rebooted with a Kernel-Power 41 — unclean shutdown |
| `clean` | info | Rebooted with a shutdown-initiated event (1074) |
| `process` | info | No reboot; the machine was up, the backend was not recording |
| `stall` | warning | Gap while the backend was running — sleep, or sampling stalled |
| `unknown` | warning | Rebooted, but the cause could not be established |

Both facts come from Windows and both are readable **without elevation**:
`Win32_OperatingSystem.LastBootUpTime` via CIM, and the System event log via
`Get-WinEvent`. One PowerShell spawn at startup, never per query.

**The trap worth remembering:** event 41 is not written when the machine dies —
it cannot be, the machine is dying. It is written by the *next* boot to report
that the previous shutdown was unexpected, so its timestamp sits a few seconds
**after** `LastBootUpTime`, not inside the gap. Verified on this machine: boot
at 15:07:37, event 41 at 15:07:42. Searching the gap interval for it finds
nothing and reports every crash as clean, which is the exact failure mode that
would make this feature worse than useless.

`BugcheckCode` separates a bugcheck (BSOD, non-zero) from a power loss or hard
reset (zero). Absence of evidence is never treated as evidence: if the event log
cannot be read at all, the gap is `unknown`, never `clean`.

### On-disk growth, measured not estimated

The brief projected ~600 bytes/frame and **~50 MB/day**. Writing a full
simulated day through the real schema and write path gives:

| Sensors in layout | Bytes/frame on disk | Full-resolution MB/day |
|---|---|---|
| 102 | 505.6 | 43.7 |
| 212 | 1056.1 | 91.3 |
| 242 | 1056.1 | 91.3 |

Confirmed live against LHM at 242 sensors: **1157 bytes/frame, 95.4 MB/day**
measured over a 301-second window. The extra ~100 bytes over the benchmark is
the 10s and 1m tier rows plus `sensor_stats`, which the benchmark excluded.

**It does not match, and the shortfall is the sensor count, not the design.**
150 sensors × 4 bytes × 86,400 s is 51.8 MB/day, which is exactly where ~50
came from. This machine has 242 sensors, and 242 × 4 × 86,400 is 83.6 MB/day of
pure payload before any overhead. The packing itself is efficient — 1056 bytes
on disk for 968 bytes of floats is 9% overhead.

Note that **212 and 242 sensors cost the same**: at a 4 KB page size both pack
4 rows per page, so dropping the ~30 static sensors saves nothing on disk until
a page boundary is crossed. Static filtering earns its place by decluttering the
picker, not by saving space at this width.

Same effect, measured again when splitting the GPU's six `D3D Copy` engines
into six keys: 259 sensors and 266 sensors produced **byte-identical databases**
over 600 frames in a scratch copy. Recovering a lost reading is free until the
row crosses a page boundary, which is the argument for never trading a key away
to save space.

Steady state, with retention applied:

| Tier | Retention | Steady size |
|---|---|---|
| full (1 Hz) | 24 h | ~91 MB |
| 10s | 7 days | ~64 MB |
| 1m | 400 days | ~1.5 MB/day, ~600 MB at the cap |

So roughly **155 MB within a week, approaching ~750 MB after a year** — fine
for a 4 TB drive, but worth knowing rather than discovering.

`GET /api/history/stats` reports growth measured between two size samples and
returns `null` until the window is at least 300s. Two traps are baked into that
measurement, both of which produced badly wrong numbers before being fixed:

- **Dividing total size by uptime** charges the file's whole fixed overhead to
  however long the process has been up. It reported 1,605 MB/day after 26
  seconds.
- **Counting the WAL** ramps to its ~4 MB high-water mark once and then cycles
  in place, so any window spanning the ramp is inflated by a one-off 4 MB. That
  reported 658 MB/day over a 7-minute window. Growth is measured on the
  database only; the WAL is reported separately and is bounded.

Note also that **`os.stat` cannot be trusted for size here**: Windows serves the
size from the directory entry, which is not updated while the writer holds the
file open, so polling it returns the same stale number for minutes at a time.
The size comes from SQLite's own `page_count × page_size`.

If 91 MB/day is ever unwelcome, the levers in rough order of value are: shorten
full-resolution retention (it dominates), compress blobs (float32 telemetry
zlibs reasonably, at CPU cost on read), or record full resolution for a chosen
subset. None are implemented — the numbers do not currently justify them.

## Alerting

Rules live in `backend/data/alerts.json`, not in `history.db`. They are
human-authored configuration that changes a few times a year, and CRUD needs a
synchronous answer that the asynchronous SQLite writer thread cannot give.
Written with an atomic temp-file replace under a lock.

Two kinds of rule share one shape:

**Threshold** — `above` / `below` / `equals` against the live frame, sustained
for a duration. Catches a failure that has already happened.

**Baseline drift** — a rolling median over a recent window against a much
longer one, gated on the machine being idle. Catches a failure that is still
happening slowly. This is the rule the project exists for, and it is evaluated
on a timer (default every 5 minutes), never per poll: recomputing a 30-day
median every second would be absurd, and drift that matters takes hours.

Per the brief, drift windows and the idle threshold are global config, not
per-rule UI. They describe this machine's habits, not one sensor's.

### The rules that ship

Written to `alerts.json` the first time it is absent, and never again — a
deleted default stays deleted. Keyed to this machine's confirmed inventory, so
they are a starting point rather than a general-purpose set.

| Rule | Fires when | Gated on |
|---|---|---|
| CPU package critical | `Core (Tctl/Tdie)` above 90 °C for 10s | — |
| CPU package sustained hot | `Core (Tctl/Tdie)` above 85 °C for 120s | — |
| GPU memory junction critical | `GPU Memory Junction` above 100 °C for 30s | — |
| CPU-side fan stopped while hot | `IT8696E Fan #1` equals 0 RPM for 15s | CPU above 70 °C |
| Second chassis fan stopped while hot | `IT8696E Fan #2` equals 0 RPM for 15s | CPU above 70 °C |
| GPU fans stopped while hot | `GPU Fan 1` equals 0 RPM for 30s | GPU Core above 65 °C |
| Idle CPU temperature drifting up | median 8 °C above its 30-day median | idle |
| Idle CPU-over-ambient drifting up | median 6 °C above its 30-day median | idle |
| GPU memory junction delta drifting up | median 5 °C above its 30-day median | idle |

The last three are the ones that matter. The first six catch a failure that has
already happened; those three catch one still happening. `CPU Package Over
Ambient` is there because it normalises out room temperature, so a hot summer
does not read as a failing cooler. The memory-junction delta stands in for pad
degradation — the die hotspot sensor this card does not have.

Note that no rule targets an unpopulated header: `IT8696E Fan #3`–`#5` and
`IT87952E Fan #1`–`#2` are all empty. The CPU gate is 70 °C rather than 60
because this CPU idles at 59–61 °C, and a gate inside the idle band opens and
shuts every few seconds — each closure resolving whatever is active, and every
resolve is a push.

### The rule file

Two of the shipped rules, trimmed to the fields each kind actually uses. The
file is written back whenever a rule changes through the API, so hand edits are
best made while the backend is stopped.

```jsonc
{
  "version": 1,
  "rules": [
    {
      "id": "a1b2c3d4e5f6",
      "name": "CPU-side fan stopped while hot",
      "kind": "threshold",
      "sensor_key": "ITE IT8696E|Fan|Fan #1",
      "comparison": "equals",          // above | below | equals
      "enabled": true,
      "severity": "critical",          // info | warning | critical
      "threshold": 0.0,
      "tolerance": 0.0,                // band for `equals`; 0 is exact
      "for_seconds": 15.0,             // sustained before firing
      "hysteresis": 100.0,             // must come back this far to clear
      "rearm_seconds": 300.0,          // quiet period after clearing
      "when": [                        // ALL must hold, or the rule disarms
        {
          "sensor_key": "AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)",
          "comparison": "above",
          "value": 60.0,
          "tolerance": 0.0
        }
      ],
      "notify": true                   // false records but does not push
    },
    {
      "id": "f6e5d4c3b2a1",
      "name": "Idle CPU temperature drifting up",
      "kind": "baseline",
      "sensor_key": "AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)",
      "comparison": "above",           // `equals` is rejected for drift
      "enabled": true,
      "severity": "warning",
      "delta": 8.0,                    // how far from baseline is too far
      "statistic": "median",           // median | mean
      "require_idle": true,
      "hysteresis": 2.0,               // must be smaller than delta
      "rearm_seconds": 21600.0,
      "notify": true
    }
  ]
}
```

`sensor_key` is always the full `hardware | sensor_type | sensor`. Never a bare
sensor name: this machine has a temperature *and* a clock both called `Core #1`.
Unknown fields are ignored on load, and a single unparseable rule is skipped
with an error rather than taking the rest of the file down.

### What fires, and what deliberately does not

Every rule carries a **sustained duration**, a **hysteresis band** and a
**re-arm delay**, because they solve three different problems. The duration
kills a single noisy sample. Hysteresis kills a sensor resting exactly on its
threshold — without it, 89.9 / 90.4 / 89.8 fires, clears and re-fires on every
sample. The re-arm delay kills a genuine excursion that keeps recurring.

Four rules about *not* firing, each of which is a test:

- **Absence is not a breach.** A missing reading is `None`, never 0, so a
  `below 300 RPM` rule does not fire every time LHM omits that sensor.
- **Absence is not recovery either.** LHM drops a sensor for a poll or two
  routinely. If that resolved alerts, every flap would resolve and instantly
  re-fire the alert it just resolved.
- **A gate that cannot be read is a gate that is shut.** Conditions answer
  "does this rule apply right now", and one we cannot read has not shown that
  it does — so the rule disarms, and an active alert resolves.
- **Too little history is not a verdict.** Below the minimum qualifying samples
  in *each* window, a drift rule reports insufficient history and does not
  fire. A baseline nobody has established is not evidence of health.

### Fan rules

Eight sensors on this machine read 0 RPM at idle: five unpopulated headers
across the two SuperIO chips (`IT8696E` `Fan #3`–`#5`, `IT87952E` `Fan #1`–`#2`)
and `GPU Fan 1`–`3`, stopped by design. A naive `fan == 0` rule is true almost
always and means nothing. So the shipped rules:

- name only populated headers, and name them with the chip that owns them —
  nothing targets an empty header at all, and a bare `Fan #1` would be two
  different fans;
- gate every zero-RPM rule on temperature, so `GPU Fan 1 equals 0` only counts
  while `GPU Core` is above 65 °C.

Gated that way the rule reads as "the GPU is hot and its fans are not turning",
which is worth waking a phone for.

**Static classification blocks drift rules and deliberately does not block
threshold rules.** A static sensor is excluded from history, so drift against
it compares a constant to itself. But threshold rules read the live frame, and
a fan that has genuinely seized reads a constant 0 RPM — which is exactly what
gets a sensor classified static. Blocking threshold rules there would disable
the fan alarm at the moment the fan broke.

### The idle gate, measured

The gate is what stops a gaming session poisoning the baseline, and it is the
one number that decides whether the drift rule ever has enough data to speak.
Measured over 308 live samples on this machine:

| | min | p25 | median | p75 | p90 | max |
|---|---|---|---|---|---|---|
| CPU total load | 7.4% | 12.2% | **14.7%** | 17.0% | 19.4% | 31.5% |

| Gate | Samples kept | Median temp of those |
|---|---|---|
| 5% | 0.0% | — |
| 10% | 4.2% | 45.3 °C |
| 15% | 53.6% | 45.8 °C |
| **20%** | **92.5%** | **45.9 °C** |
| 25% | 98.1% | 45.9 °C |

This machine is never idle in the strict sense — a 5% gate keeps *nothing*. The
original 15% default sat exactly on the median, throwing away half the baseline
for a 0.1 °C difference in the qualifying median, so **the default is now 20%**.

One caveat worth stating: this was measured during an active session, so it is
an upper bound on true overnight idle. The direction holds regardless — a gate
near the median is fragile wherever the median sits.

#### The gate has to have held

The level is only half of it. A sample also has to sit inside a stretch the
machine spent at rest, because load falls to idle between one poll and the next
while the die needs tens of seconds to follow it. Testing each sample on its own
therefore selects idle *instants*, and every momentary dip in a busy hour
donates a cooling-curve temperature to a median that is supposed to describe
rest. That was the cause of all eight false drift alerts this machine raised
between 08-11 and 08-15: in the hour behind the worst of them, 45 of 3582
samples passed the level test and every one had been above 20% load within the
preceding minute, while the longest genuinely quiet stretch in that hour was
five seconds.

So `PCMON_ALERT_IDLE_DWELL` (default 120s) requires the **mean** load over the
preceding window to be under the gate before a sample counts.

The mean rather than every sample in the window, which is worth stating because
the stricter rule is the tempting one and it disables the alarm outright here —
with a 14.7% median against a 20% gate, load crosses the limit on background
noise every few seconds and the recorded history contains no 120-second stretch
in a whole day of idle where every sample is under. Replayed over the real
database, the all-samples rule reached a verdict at 2 of the 23 points where a
full window existed; the trailing mean reached one at 14, refused every window
that had produced a false alert, and moved the surviving verdicts by less than
half a degree.

`PCMON_ALERT_MIN_RECENT_SPAN` (default 1800s) covers the other two false
alerts, which were not the gate at all: both fired 5.5 minutes after a restart,
because the sample minimum is met within a minute of a cold boot while the board
— the reference the derived over-ambient sensors subtract — is still about six
degrees below its steady state. Until the recent window reaches back that far,
the rule answers "too soon after a restart to compare" instead of guessing.

### On fire

All four, per the brief:

1. **An event row** in the shared `events` table, `kind='alert'`, linked to the
   frame timestamp, written on the storage writer thread inside the same
   one-per-second commit as the frames — so an alert and the frame that caused
   it land atomically. `ts_end` is stamped when the alert resolves, so the
   history view gets a span to shade rather than a point.
2. **A process snapshot** — top processes by CPU and by GPU. A 94 °C package
   with a shader compile on it is a different story from 94 °C at idle, and by
   the time anyone reads the event the processes are long gone.
3. **An ntfy push**, so it reaches the phone regardless of what is open.
4. **A WebSocket push**, so connected clients can toast.

The poll loop does none of that. `on_frame` is comparisons only; everything
with latency goes to a worker task.

`POST /api/alerts/{id}/test` drives the whole delivery path once without
touching rule state. A push pipeline nobody has exercised is a push pipeline
that does not work, and the moment to discover that is not during a runaway.

### On adding psutil

The GPU side needed no new dependency — NVML already reports per-process usage.
The CPU side did. `wmic` is gone from recent Windows 11; a PowerShell spawn
costs 100–300 ms and returns cumulative CPU *time*, not a share of an interval;
and `ctypes` against `EnumProcesses` + `GetProcessTimes` is a few hundred lines
of Win32 that, if subtly wrong, makes the post-mortem lie. psutil ships a
prebuilt abi3 wheel, needs no elevation, and the snapshot runs only when a rule
fires. Taken.

Two things surfaced immediately on real hardware:

- **`System Idle Process` (pid 0) is not a process.** It is the kernel's
  accounting for unused cycles, reported by psutil as ~1600% of one core, and
  it pinned the top of every snapshot and pushed out the process that mattered.
  Skipped.
- **`usedGpuMemory` is `None` for every graphics context on driver 596.49.**
  The running-process calls still enumerate the pids, so the per-process
  ranking rests on `nvmlDeviceGetProcessUtilization` — which does work here,
  and returned real SM percentages (`claude.exe` 7%, `dwm.exe` 1%).

### ntfy

No topic is configured by default and none is invented. On the public server a
topic is a shared secret in the weakest sense — anyone who guesses it can read
this machine's telemetry. Set `PCMON_ALERT_NTFY_TOPIC` to a random string, or
point `PCMON_ALERT_NTFY_URL` at a self-hosted container.

A failed push is not a lost alert: the SQLite event is written by a different
path, so a dead network costs the notification and never the record. Severity
maps to ntfy priority, with `critical` at max so it bypasses do-not-disturb.

Note that ntfy carries the title in an HTTP header, which is latin-1 rather
than UTF-8 — and these titles are full of degree signs. The title is folded to
latin-1; the body is a normal UTF-8 request body and keeps the real text.

### Proof it works

The `runaway` scenario exists for exactly this. Fan dies at t=30 s, CPU climbs
~1 °C every 4 s. Run with compressed windows (45 s recent, 240 s baseline):

```bash
cd backend && PCMON_ALERT_RECENT_WINDOW=45 PCMON_ALERT_BASELINE_WINDOW=240 PCMON_ALERT_BASELINE_INTERVAL=15 PCMON_ALERT_BASELINE_MIN_SAMPLES=20 PCMON_ALERT_IDLE_MAX_LOAD=60 .venv/Scripts/python.exe -m pcmonitor --source synthetic --scenario runaway
```

What came out of `/api/events?kind=alert`, in order:

```
[threshold/critical] Core (Tctl/Tdie) is 93.4 °C (above 90 °C for 11s)
[baseline/warning]   Core (Tctl/Tdie): idle median over the last 45s is 100.4,
                     29.2 above its 240s median of 71.2 (limit 8)   -> +123s
[baseline/warning]   CPU Package Over Ambient: idle median ... 29.1 above ...
[threshold/warning]  Core (Tctl/Tdie) is 101.1 °C (above 85 °C for 120s)
```

Both drift rules fired and both spans closed (`+123s`, `+124s`) once the
synthetic temperature saturated at its cap and the drift fell back under the
limit. The memory-junction-delta drift rule stayed silent throughout — the
synthetic delta is constant — which is the negative control.

And the check that matters as much: **against live LHM, 308 frames with six
fans reading 0 RPM produced zero alerts**, and the drift rules reported
`insufficient idle history: 1/30 recent, 0/30 baseline` rather than guessing.

## Getting a phone on it

Three things have to be true, and they are independent — the token is not a
substitute for the firewall rule and neither is a substitute for not
port-forwarding this.

### 1. Set a token

```bash
cd backend && .venv/Scripts/python.exe -m pcmonitor --new-token
```

That prints a token and the two URLs to open it with, and stores nothing. Put
it in `backend/.env` as `PCMON_AUTH_TOKEN=...` (or `setx`), and restart.

**Without a token the backend will not go on the network.** `PCMON_HOST`
defaults to `0.0.0.0`, but a non-loopback bind with no token falls back to
`127.0.0.1` and prints why, with a generated token to paste in:

```
REFUSING to bind 0.0.0.0 with no token - falling back to 127.0.0.1.
    Everything under /api and the live feed would have been readable by
    anything on this network, including a full record of when this machine
    is in use. Set a token and restart:

        setx PCMON_AUTH_TOKEN P5ULjAUQ-7AUR_S-Lr5Nq9D_kI_5jnRN
```

It falls back rather than refusing to start. This process exists to be running
and recording when something goes wrong, so a configuration mistake must not be
able to stop it — and the failure this produces, a phone that cannot connect,
announces itself immediately and costs nothing.

There is deliberately **no `--token` flag**: a token on a command line is in the
process list and the shell history.

### 2. Open the firewall, narrowly

```bash
powershell -ExecutionPolicy Bypass -File scripts\firewall.ps1 -Action Add
```

Elevated, once. `-Action Status` needs no elevation and also reports any *other*
enabled inbound rule covering this port on a Public profile — a stray "Allow"
click from months ago makes the narrow rule below decorative, and nobody
remembers doing it.

The rule is Private profile only, TCP, inbound, and scoped to `LocalSubnet`. The
default Windows popup ticks both profiles and scopes to `Any`, which is why
this script exists rather than a sentence telling you to click Allow.

### 3. Open the link on the phone

```
http://pcmonitor.local:8088/m?token=<token>
```

The token is lifted out of the URL, stored in `localStorage`, and **removed from
the address bar** — left there it survives into history, into a bookmark title
and into any screenshot. There is also a field to type it into, checked before
it is stored so a typo does not become a stored credential that fails every
request afterwards.

`pcmonitor.local` is published by the backend over mDNS along with an
`_http._tcp` service, so a phone bookmark survives a DHCP lease change.
**Nothing is advertised while the backend is bound to loopback**, even with
`PCMON_MDNS=true`: the record points at this machine's LAN address, and
publishing it while nothing listens there is a name that resolves and then
hangs — which is what a backend that fell back for want of a token would
otherwise announce about itself.

**The name does not work from this machine's phone, and the earlier claim that
it was "confirmed working" was wrong.** What had been confirmed was
`pcmonitor.local` resolving *from this machine*, over loopback, which WFP
exempts from filtering — a test that could not fail and therefore proved
nothing about the phone. Two separate things were in the way, and neither was
visible from here:

- Inbound UDP 5353 was blocked for `python.exe`, so the responder never heard
  the query. The built-in `mDNS (UDP-In)` rules are scoped to `svchost.exe` and
  do not cover it. See [docs/traps.md](docs/traps.md).
- **Chrome on Android does not resolve `.local` at all**, regardless of the
  responder. This was measured, not inferred.

So on Android the name is not the answer and no firewall rule makes it one.
Windows 10+ and iOS do resolve `.local` natively, and the rule is worth having
for those. **The IP address remains the answer that always works** — pin it
with a DHCP reservation and the bookmark is as durable as the name would have
been. It is printed at startup for this reason.

### Installing it as an app

Optional, and off by default. The page already carries a web manifest and icons
([index.html](frontend/index.html)), but a browser only offers to *install* a
page as a standalone app from a **secure context** — and Chrome on Android will
not do it over plain HTTP. Without TLS you get a home-screen shortcut that opens
in a browser tab with the address bar; with it you get the dashboard on its own.

That is the entire reason TLS exists here. It is not secrecy: the token already
closes the data and none of this leaves the LAN.

**1. Issue a certificate for the LAN address.** [mkcert](https://github.com/FiloSottile/mkcert)
issues one carrying an IP in its SANs, signed by a local CA, so a private
address becomes a secure context with no public DNS and no real authority
involved:

```bash
mkcert -cert-file "$env:LOCALAPPDATA\PCMonitor\certs\pcmonitor.pem" -key-file "$env:LOCALAPPDATA\PCMonitor\certs\pcmonitor-key.pem" <lan-ip> pcmonitor.local localhost 127.0.0.1 ::1
```

Create that directory first — mkcert does not create parents. Keep the key out
of the repo. `localhost` and `127.0.0.1` belong in the list so the Electron
shell validates against the same certificate.

**2. Install mkcert's root CA on the phone.** `mkcert -CAROOT` gives the path;
transfer `rootCA.pem` and add it under Android's *Encryption & credentials →
Install a certificate → CA certificate*. Two consequences worth accepting
deliberately: Android shows a standing "network may be monitored" notice while a
user CA is present, and that CA can vouch for anything it signs on that phone.

**3. Point the backend at the pair**, in `backend/.env`:

```
PCMON_SSL_CERTFILE=C:/Users/you/AppData/Local/PCMonitor/certs/pcmonitor.pem
PCMON_SSL_KEYFILE=C:/Users/you/AppData/Local/PCMonitor/certs/pcmonitor-key.pem
```

**4. Move the shell with it.** The shell reads `process.env` only — it has no
`.env` and, installed under `%LOCALAPPDATA%\Programs\`, no way to find the
checkout's. One `setx` persists in `HKCU\Environment` and is inherited by every
future logon launch:

```bash
setx PCMON_SHELL_URL https://127.0.0.1:8088
```

If that variable ever goes missing the shell falls back to `http://127.0.0.1:8088`
and reports an unreachable backend — which points at the backend rather than at
the missing variable. It cannot show stale or wrong data, so it is an annoyance
rather than a correctness problem, but it is worth recognising.

**This is a cutover, not an addition.** The port becomes HTTPS-only the moment
the pair is set; every `http://` URL to it stops answering at once, including
existing phone bookmarks and any home-screen shortcut, which must be re-added.
Serving both schemes would need a reverse proxy in front of *one* backend —
never a second instance, which would put two recorders on one `history.db`.

Verify in this order, because each step isolates one failure:

| Check | Proves |
|---|---|
| Padlock is clean on the phone | The CA is trusted and the cert covers that address |
| **Numbers are moving**, not just the page loading | `wss://` and the `Origin` check both hold — this is the one that fails silently |
| Chrome offers "Install app", not "Add to Home screen" | The point of the exercise |
| Shell reconnects; `/api/health` still 200 from loopback | Nothing on this machine regressed |

Rolling back is deleting those two `.env` lines and restarting. The frontend
needs no change — the socket scheme is derived from `location.protocol`.

**The shell did need one, and it is worth knowing why.** Its health probe used
`globalThis.fetch`, which in Electron's main process is *Node's*, and Node does
not read the Windows certificate store. Chromium does. So the probe rejected the
mkcert certificate with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` while every window and
the phone loaded the same URL happily, and the shell showed "the backend is not
answering, nothing is being recorded" over a backend that was recording. It now
passes `net.fetch` — Chromium's stack — so the question "can we reach it" is
answered by the same authority that will load the page. If you are running a
shell build older than that fix, `setx NODE_EXTRA_CA_CERTS "%LOCALAPPDATA%\mkcert\rootCA.pem"`
is the workaround.

The certificate expires in about 27 months; the mkcert CA lasts ten years. When
the page stops loading on a date that means nothing to you, it is the leaf.

### What the token does and does not cover

| | Needs the token |
|---|---|
| `/api/*`, `/ws` | **Yes** — except `/api/auth`, which reports whether your token is any good |
| `/`, `/m`, `/assets/*`, the manifest and icons | No |
| Anything from `127.0.0.1` | No, by default |

**The bundle is open and the data is closed**, because the page is where the
token gets typed — gate it and the phone can never get past a blank screen.
Nothing in it is a secret and it shows no data until an authenticated request
answers.

**Loopback is exempt** because anything on this machine can already read LHM's
own server on 8087, which has no authentication at all. A token here would
guard a copy of data sitting open one port away, while making the desktop
dashboard, the Vite dev proxy and every `curl` above carry a secret.
`PCMON_AUTH_ALLOW_LOOPBACK=false` turns that off.

The WebSocket carries the token in the query string because browsers give
`WebSocket` no way to set a header. An unauthorised socket is **accepted and
then closed with 1008** rather than refused: a refused handshake reaches
JavaScript as an `error` with no detail, identical to a backend that is switched
off, and those two want opposite responses — keep reconnecting, or stop and ask
for a token.

Two consequences of that query string, both handled:

**The token was going into the access log.** Uvicorn logs the whole URL, so
lines like `"WebSocket /ws?token=step6-verify-token-abc123" [accepted]` were
going to the console in clear — the code comment justifying the query string
claimed the access log was off, and it was not. A logging filter now redacts
`token=` on the uvicorn and application loggers; the log keeps its access lines
and loses the secret. Verified in the running process: `"WebSocket
/ws?token=<redacted>" [accepted]`, and the real token appears **zero** times in
the whole log.

**A foreign page could open a socket to loopback.** Loopback is exempt from the
token, and `WebSocket` — unlike `fetch` — is not subject to the same-origin
policy, so any page the operator visited could have opened
`ws://127.0.0.1:8088/ws` and read this machine's telemetry. The usual argument
that anything local can read LHM anyway does not apply, because a web page
cannot reach LHM's JSON either. The socket now refuses an `Origin` that is not
this server, before the handshake and before the token. A **missing** `Origin`
is allowed — that is not a browser, so not this threat, and refusing it would
break `curl`, the ws probe and the Electron shell for nothing.

Demonstrated from a real browser rather than argued: a page on
`http://127.0.0.1:8088` opening `ws://<lan-ip>:8088/ws` — the same server
by another name, and no token needed on loopback — got no data, and the backend
logged `refused a cross-origin socket from 'http://127.0.0.1:8088' (host
'<lan-ip>:8088')`. The browser sees 1006 rather than 1008, because the
close happens before the handshake completes; a page that is not our client is
owed no diagnostics. The dashboard, `/m` and the Vite dev proxy on 5173 all
still connect normally.

### Proof, on this machine's real address

Everything below was run against `<lan-ip>`, not a mock, so none of it went
through the loopback exemption:

| Check | Result |
|---|---|
| `GET /api/health` from `127.0.0.1` | 200, no token sent |
| `GET /api/health` from `<lan-ip>`, no token | 401 with `WWW-Authenticate` |
| …with a wrong token | 401 |
| …with the right token | 200 |
| `GET /api/health` via `http://pcmonitor.local:8088` | 200 — **from this machine only, and therefore worthless as evidence.** Loopback is exempt from WFP filtering, so this answers whether or not anything on the network can resolve that name. It could not fail. The phone was the only witness that counted, and it said no — see [Getting a phone on it](#getting-a-phone-on-it) |
| `GET /m` from the LAN, no token | 200 — the page loads so the token can be typed |
| `ws://<lan-ip>:8088/ws`, no token or a wrong one | `{"error":"unauthorized"}` then close **1008** |
| …with the token in the query | snapshot of 261 sensors, then frames |
| narrowing to 3 sensors | 3 keys per frame, snapshot still full-width |
| a browser page opening a socket cross-origin | refused before the handshake, no data, logged with both headers |
| the token in a logged URL | `?token=<redacted>`; the real value appears **zero** times in the log |

### What this does not defend against

Stated because "very low risk" is easy to say and these are the two things that
keep it from being true across the board:

- **It is plain HTTP, so the token crosses the LAN in clear** — in a header on
  every request and in the URL on every socket. Anyone who can passively watch
  the network captures it once and has full access afterwards. On a WPA2/3 home
  network that means a compromised device or someone with the Wi-Fi password,
  not a stranger outside — but "it's only the LAN" is exactly the reasoning the
  brief rejects, and it applies to eavesdropping as much as to access. TLS here
  would need a certificate the phone trusts, which is the same obstacle that
  got Web Push rejected. Tailscale, if it ever arrives, solves this for free.
- **Any VPN adapter categorised Private is inside the firewall rule's scope**,
  and NordLynx on this machine is. Whether another client on that tunnel can
  actually route here is NordVPN's server configuration, not ours. See
  [Blocking a VPN subnet](#blocking-a-vpn-subnet) for the rule that subtracts
  it, which is a deliberate choice rather than a default.

Neither changes the picture for the internet, which remains: not
port-forwarded, Private profile only, and a backend that refuses to bind wide
without a token.

### Blocking a VPN subnet

Windows Firewall evaluates **block before allow**, so this subtracts the tunnel
from the allow rule without touching it, and without pinning anything that
would break Tailscale later. Elevated, once:

```bash
New-NetFirewallRule -DisplayName "PCMonitor block NordVPN" -Direction Inbound -Action Block -Protocol TCP -LocalPort 8088 -InterfaceAlias NordLynx -Profile Any -Enabled True
```

That form is scoped to the *interface*, so it survives NordVPN handing out a
different address. If you would rather pin the subnet — this machine currently
gets `<vpn-ip>/16` — use this instead, and remember it needs revisiting if that
range ever changes:

```bash
New-NetFirewallRule -DisplayName "PCMonitor block NordVPN" -Direction Inbound -Action Block -Protocol TCP -LocalPort 8088 -RemoteAddress 10.5.0.0/16 -Profile Any -Enabled True
```

To undo either:

```bash
Remove-NetFirewallRule -DisplayName "PCMonitor block NordVPN"
```

Two things about verifying this, both of which cost time to learn the hard way:

- **`Get-NetFirewallRule` shows none of what makes a rule narrow.** Ports,
  addresses, interfaces and programs live in separate filter objects. A rule
  that looks wide open often is not. Pipe it:

  ```bash
  Get-NetFirewallRule -DisplayName 'PCMonitor*' | ForEach-Object { $_ | Get-NetFirewallInterfaceFilter }
  ```

- **You cannot test the block from this machine.** Connecting to `<vpn-ip>`
  from here is a connection to one's own address, which Windows delivers via
  the loopback shortcut, and WFP exempts loopback from filtering entirely — so
  it answers 200 whether or not the rule works. The test cannot fail, which
  makes a pass meaningless. Proving it needs a second host inside the tunnel.
  What *is* verifiable from here is that the block has not disturbed anything
  else: `<lan-ip>`, `pcmonitor.local` and `127.0.0.1` all still answer 200
  with the block rule in place.

Note the block is program-scoped to `Any`, so it also covers any *other*
process listening on 8088 over that adapter — on this machine, Spotify has an
auto-generated inbound rule on the same port. Nothing depends on it, but it is
the one way this rule reaches beyond PCMonitor, and the name does not say so.

## The phone route

`/m`. A stacked list, one channel per row, the number at 34px and the threshold
colouring the whole row. **Nothing in `lib/grid.ts` or `components/Grid.tsx` is
reached for** — the brief rules out drag-and-resize on a 6" screen, and what
replaced it is two arrow buttons, because a drag gesture there competes with the
scroll it sits inside.

Its own persisted selection under the layout name `m`, which is why layouts were
keyed by view in step 5. Six channels on a first run, seeded from the live
catalog by the same heuristic the dashboard uses.

### Stored as a one-column grid

The layout document has `columns` and a rectangle per tile because the dashboard
needs them. Rather than add a field to the wire format for a view with no
geometry, the stack is encoded *as* a grid one column wide — `columns: 1`, every
tile at `x:0, w:1, h:1`, and `y` carrying position in the list.

That is not a trick; a single column is literally what the layout is. It means
the phone's document validates through exactly the same server-side rules as the
dashboard's, with no schema change and no second code path. The one care needed
is reading `y` back as *order* rather than as a coordinate, so `fromDoc` sorts
rather than trusting file order — the file is hand-editable and somebody
renumbering rows should get the order they wrote.

### What is shared, and the one thing that is not

Shared, deliberately, because two copies would drift and the drift would be
invisible:

- the **sensor picker**, which already searches 261 sensors by term; it gets
  44px rows and a 16px search field below 640px and nothing else. (16px exactly:
  below that, iOS Safari zooms the viewport on focus and does not zoom back.)
- the **starter channel set**, now in `lib/starter.ts`. Nobody compares their
  first run on a phone against their first run on a desktop, so a phone that
  quietly stopped showing GPU temperature would go unnoticed for months.
- the **layout load-and-save rules**, now in `state/useLayoutDoc.ts`. "A 404 is
  the only thing that grants permission to write" is subtle enough that three
  copies of it would mean one being wrong, silently, at the cost of a layout.

Not shared: **the subscription is never widened.** The dashboard streams every
sensor while its picker is open so each row ticks live. The phone asks for one
snapshot instead — which carries the full sensor set regardless of the subscribed
subset — and shows values current as of the moment the picker opened. Confirmed:
with five channels subscribed, opening the picker showed `GPU Memory Junction`
at 58.0 °C, a sensor not in the subscription at all.

The default rate is 5s rather than 1s, with 2/5/15 offered. Measured on screen:
at 15s the age counter climbs to 14–16s and resets, and the feed never reads
stale — the staleness threshold scales with the subscribed interval, which is
exactly why it does.

### Home-screen install: a manifest, not a service worker

`manifest.webmanifest`, a maskable icon and the Apple meta tags ship. There is
no service worker, and that is not a shortcut:

- Chrome's install prompt requires a **secure context**. This is plain HTTP on a
  LAN, so a service worker could not register even if one existed, and Android
  will not offer to install.
- **iOS Safari's Add to Home Screen needs no secure context** and honours the
  manifest, the icon, `display: standalone` and the dark status bar. That is the
  install that works today.
- A service worker in front of live telemetry would be a cache in front of the
  one property this dashboard exists to have.

Worth knowing before it surprises someone: iOS gives a home-screen web app its
own storage container, separate from Safari's, so the token is asked for once
more on first launch of the installed app. One extra paste, not a bug.

### Forced rather than assumed

Every mode below was reproduced on `/m` against the real backend, and the
assertions are computed styles and DOM state rather than a glance:

| Mode | How | What `/m` did |
|---|---|---|
| `live` | live LHM | six rows seeded from the catalog, real values, no banner, no horizontal scroll at 375×812 |
| threshold colour | hand-set limits in `layouts.json` | row wash and number at `#E8A33D` warm / `#D64545` critical, nominal rows untouched |
| `disconnected` | killed the backend | critical chip and banner, rows hatched, last value kept but dimmed — **and the warm row dropped to nominal** |
| `frozen` | `--source replay` over a capture truncated to one line, `PCMON_REPLAY_LOOP=true` | critical banner naming the source and its identical-poll count, every row hatched, **threshold colour suppressed on both limited rows** |
| `degraded` | `PCMON_LHM_URL` at a dead port with `--source lhm` | amber chip and banner naming the failed source; NVML rows stayed live *and stayed coloured*, LHM rows read `—` / not reporting |
| token required | first load over the LAN | gate, "token required", no rows |
| token rejected | restarted the backend with a different token | gate, **"token no longer accepted"** plus a forget-stored-token button — a different sentence, or the operator retypes the string that just failed |
| wrong token typed | at the gate | "That token was rejected", and **nothing written to `localStorage`** |
| layout unreadable | corrupted `layouts.json`, restarted | **warm** banner "layout not loaded", deck reads *channel list unavailable*, no starter set derived, and the file byte-identical afterwards (same SHA-256 before and after) |

The last one is the one that matters most, and it is the same rule the dashboard
has: **"there is no channel list" and "I could not find out whether there is
one" are different answers**, and only the first grants permission to write. The
wording differs from "no channels chosen" for exactly that reason.

The `degraded` row is worth reading twice. A broken *source* is not a stale
*feed*: the NVML rows kept their threshold colour because the frames were still
arriving and still current. Only `frozen` and `disconnected` suppress colour.

## The dashboard

Vite 7 + React 19 + TypeScript in `frontend/`, plain CSS with custom properties
rather than Tailwind — the palette is small and fixed, and holding it as design
tokens keeps "nominal gets no accent" enforceable in one place.

### Why dev and production share one origin

The backend serves `frontend/dist` from `/`, and the Vite dev server proxies
`/api` and `/ws` to 8088 rather than pointing the client at a second origin.
This is not tidiness. LHM sets no `Access-Control-Allow-Origin`, so a
cross-origin frontend cannot read the data at all and production *must* be
same-origin. Had development used an API base URL, it would have been
exercising a topology production never runs, and the first thing to break on
deploy would be the thing that was never tested. So there is no base URL, no
`VITE_API_URL`, and no CORS middleware: every request the client makes is
relative. The `/ws` proxy entry needs `ws: true`, or the upgrade is forwarded
as ordinary HTTP and the live feed silently never connects.

Unknown non-API paths fall back to `index.html` so `/mini` and `/m` survive a
hard refresh once they exist. An unknown `/api/*` path still returns a JSON
404 — an endpoint typo that answers 200 with a webpage is a bad afternoon.

### What is on screen

- **Sensor picker** over all 242 sensors, grouped by hardware and searched by
  term rather than substring, so `cpu temp` narrows to three sensors instead of
  matching nothing. Sensors classified static are hidden behind a toggle, and
  because that classification is provisional on the backend and reverts the
  moment a sensor moves, the hidden set legitimately changes at runtime.
- **Readout and sparkline tiles** on a fixed grid, each switchable. Sparklines
  are seeded from `/api/history` so a tile added now shows the last 15 minutes
  immediately rather than drawing itself one pixel at a time, then extended
  from the WebSocket.
- **Per-tile warm/critical limits**, defaulted only for `Temperature` and
  `Load`. Nothing defaults a limit for `Fan`: six sensors here read 0 RPM
  legitimately, and a default low-RPM band would light six tiles red on a
  healthy machine and teach the operator to ignore red.
- **Alert toasts.** Anything that fired stays until acknowledged; only
  `resolved` and `test` notices clear themselves. The backend goes to real
  trouble to keep alerts off the depth-1 frame queue, and a dismissal timer
  would have undone that.

### The subscription actually narrows

The dashboard subscribes to only the sensors it is showing, and widens to
everything while the picker is open so each row shows a live number. Measured
on the wire: **242 keys per frame by default, 2 after narrowing to two
sensors, 242 again after widening** — with the `snapshot` message carrying all
242 throughout, which is what lets a narrowed client keep a full picker
current. Step 6's phone route leans on this much harder.

## The strip chart

The brief calls this the signature element, in one sentence:

> a continuous strip-chart across the bottom edge, scrolling right to left, last
> 60 minutes of every tracked sensor as thin overlaid traces. Ambient rather
> than precise; it makes slow drift visible without anyone reading a number.

Three things in that had to be decided rather than implemented literally, and
because the finished chart carries no axis, no labels and no legend entries,
there is nothing on screen to correct a reader who assumes wrongly. So the
decisions are written down here and argued in full at the top of
`frontend/src/lib/strip.ts`.

### 1. Which sensors, given that "every" is 261 of them

**Every non-static Temperature and Fan** — 22 on this machine — and nothing
else.

Those two are what move when the *condition* of the machine changes. A pump
losing flow shows up as temperature climbing and fans ramping to chase it, which
is the failure this whole project was built after. Load, Clock, Voltage and
Power move with whatever the machine happens to be *doing*: there are 35
non-static Load sensors here, 18 of them per-core, and eighteen traces slamming
between 0 and 100% would fill the strip with workload noise and bury a
two-degree drift completely. Power is the same argument one step removed — it is
what drives the temperature, and the temperature is already on the chart.

`static` does real work in that filter rather than being tidiness. LHM reports
`Thermal Sensor Critical High Limit`, `Warning Temperature` and `Temperature
Sensor Resolution` as temperature sensors; they are datasheet constants, and
eleven flat lines out of the DIMM and SSD SPD blocks would be eleven traces that
can never carry information. One consequence is deliberate and worth stating: a
fan that has read a constant 0 RPM for the whole classification window is
dropped from the strip. That is **not** a hole in the fan alarm — the fan alarm
is a backend rule evaluated against the live frame, and this is an ambient trend
display with no alarm in it. A fan that *stops* while the strip is watching has
changed, is therefore not static, and draws the cliff.

The set is derived from the live catalog on every render and **persisted
nowhere**. The strip has no order (the traces are overlaid), no size and no span
(60 minutes is in the brief), so there is nothing to arrange and therefore no
fifth layout document. Deriving it live also self-corrects a real failure a
saved set would have had: static classification is provisional and reverts, and
seconds after a restart this machine reports 162 sensors static, settling to
about 100 once they have been seen to move.

### 2. What a height means, given that the palette has no colour to spare

`/history` sidesteps overlaid traces by giving each sensor its own lane. A strip
has no room for lanes and the brief asks for overlay, so the traces are not
distinguished at all: one weight, one colour, low opacity. What makes that
readable is that nothing is plotted as its *value* — a °C series and an RPM
series on one axis is a picture of the larger number — but as its **departure
from its own median over the window**:

```
y = centre − (value − median) / band
```

So a quiet machine is a tight band along the centre line and anything drifting
peels out of it. That is the one thing a reader is meant to be able to conclude
from it, it needs no y axis because a height is a difference rather than a
value, and it is why no trace needs a label.

The median rather than the mean or the first sample, deliberately. The first
sample is whatever the machine was doing 60 minutes ago and it changes every
bucket as the window scrolls, which would make every trace twitch vertically
once a bucket for no reason at all. The mean is dragged by exactly the load
spikes the chart is trying to see past.

**The scale is fixed by unit and never derived from the data.** ±10 °C and
±400 RPM, and both came from measurement rather than taste — over a real in-use
hour and a real idle hour on this machine, the 95th percentile of
|value − hour median| was 0.5 to 11 °C across the sixteen temperatures (most
under 4) and 42 to 77 RPM on the two populated fan headers. A chart that
rescales itself to whatever it currently holds draws a 0.2 °C wobble and a 20 °C
climb identically, which is the exact opposite of the requirement.

Past the band the scale **compresses** rather than clipping or clamping. Both
alternatives were considered and both are worse in ways that matter: clipping
removes the one sensor that has gone badly wrong from the chart, and clamping
pins it flat against the edge where it is indistinguishable from a calm sensor
that happens to sit high — two opposite states drawn as one shape. The mapping
`2 - 1/u` is continuous in value *and* slope at the band edge and approaches two
bands without reaching them, so an excursion of any size stays on the chart and
keeps moving. The dashed hairlines at ±1 band are where the measurement ends and
the compression begins.

Colour appears in exactly one case and it is the same claim the tiles make, from
the same table: a temperature past its default warm or critical limit takes that
colour at full opacity. Fan has no default limit here and never takes any.

### 3. What it costs, given that it is on screen all day

One point per sensor per 10 seconds, in a ring, so the whole chart is about 360
points a trace no matter how long the window has been open. Measured on this
machine, building paths through the real `segments()`:

| shape | per redraw | cadence | sustained |
|---|---|---|---|
| 22 traces × 360 bucketed points | 2.5 ms, 285 KB of path | every 2 s | **0.12% of a core** |
| the same sensors at the 1 Hz the socket delivers | 24 ms, 2.8 MB | every 1 s | 2.4% of a core |
| the 48-channel cap, bucketed | 4.2 ms, 622 KB | every 2 s | 0.21% |

Twenty times the cost, for detail no screen can draw. At a 60-minute window
across a wide display one second of time is under half a pixel, so there is
nothing an animation could interpolate — the scroll *is* the redraw, and
`prefers-reduced-motion` needs no special case because there is no motion to
reduce. Nothing here uses `requestAnimationFrame`, which is as well: it never
fires in a browser pane that is not on screen.

The bucketing is not only an optimisation, though. `/api/history` answers an
hour-long request from the 10-second tier, so a buffer seeded from it and then
extended at 1 Hz has a 10 s step in its old half and a 1 s step in its new one.
The median step — which is what decides what counts as a hole in time — flips
from 10 to 1 as the live half grows, and at that moment every seeded step
becomes "a hole" and the entire recorded past shatters into 360 fragments.
Bucketing the seed through the same grid as the live tail removes the seam
rather than tuning around it.

### Forced rather than assumed

Verified against live LHM through a second backend on 8089 reading a `VACUUM
INTO` snapshot of the real database, so the recording process was never
disturbed.

| Case | How | What it does |
|---|---|---|
| normal | live LHM | 22 traces, one unbroken path each, right edge at now |
| **backend killed under it** | `Stop-Process` on the backend | traces stay, dimmed to `--dimmer` and hatched; the axis keeps scrolling, so the outage draws itself as a **widening blank at the right edge** — measured at 44 s and growing |
| **backend restarted** | started again | reseeds on the new socket, and the roughly 65 s it was down stays as a real break in every trace, which is the truth |
| a real recording gap | the backend had not been running before the session | nothing drawn to the left of the moment recording started, rather than a line across it |
| short window | viewport under 560px tall | the strip hides and the grid takes the space |
| no thermal sensors | unit test | the strip says so rather than drawing an empty box |

Two defects came out of that and neither was visible in review. A **trace count**
found both, which is the cheapest probe there is and the same one step 8 used:

- **0 paths.** The key set was round-tripped through a `join`/`split` on what
  looked like a space. It was a literal NUL byte copied out of `useSeries`, and
  sensor keys are full of real spaces — so the chart asked the backend for a
  sensor called `AMD`. All three hooks that use it now write the separator as an escape.
- **44 paths for 22 sensors** — every trace broken exactly once, at the seam
  between the seeded past and the live tail. **A downsampled tier lags real time
  by its maintenance interval**: measured, the newest row in the 10s tier is
  40–66 s old, sawtoothing as the 60 s maintenance pass flushes it, while the 1s
  tier is 1 s behind. The chart was drawing "the machine was not recorded" over
  an interval that had been recorded perfectly, one tier down. `useStrip` now
  makes a second, tiny request for exactly that interval.

A third fell out of putting anything on the bottom edge at all: `.app` declared
four grid rows against three children whenever no banner was showing, because
`StatusBanner` renders *nothing* when there is nothing to report. Every child
sat one row early and the row meant to flex was left empty at the bottom. Latent
since step 4, invisible while the slack was ground-coloured, and obvious the
moment something was supposed to be flush with the bottom of the window. It is a
flex column now, so the child count cannot matter.

### Connection state, and three ways to be wrong

`live` is monochrome. The dev page had a green "live" dot; that spends the
palette's one signal on the state that needs no signal, and it is gone.

All three failure modes were reproduced rather than assumed:

| State | How it was reproduced | What the UI does |
|---|---|---|
| `disconnected` | killed the backend | critical banner, tiles hatched and dimmed |
| `frozen` | `--source replay` over a capture truncated to **one line** with `PCMON_REPLAY_LOOP=true` — the same payload every poll is precisely what the watchdog is for | critical banner naming the source and its identical-poll count, tiles hatched |
| `degraded` | `PCMON_LHM_URL` pointed at a dead port with `--source lhm`, so NVML stayed up | amber banner naming the failed source; GPU tiles stay live, LHM tiles read `—` |

The rule that matters across all three: **a stale reading never keeps its
threshold colour.** A frozen source serving 100.1 °C from four minutes ago
renders dimmed and nominal, not as a live emergency. The number stays visible
because the last known state is worth keeping; it just stops claiming to be
current.

### Absent is not zero, on screen too

The distinction the backend protects is preserved all the way to the pixels.
Running the `runaway` scenario with a live-LHM tile still selected put both
cases side by side: `ITE IT8696E|Fan|Fan #1`, which that source does not report at
all, rendered `—` on a hatched tile flagged *not reporting*; `ITE IT8689E|Fan|
CPU Fan`, genuinely stopped, rendered `0`. In a sparkline a `null` breaks the
trace rather than joining across it — a straight line drawn through time a
sensor was not reporting looks exactly like a real one.

### Proof on the runaway scenario

Run against `--source synthetic --scenario runaway` with the compressed
windows from [Proof it works](#proof-it-works), and with `PCMON_HISTORY_PATH`
and `PCMON_ALERTS_PATH` pointed somewhere disposable — **never at the real
`history.db`**, whose 30-day median is what the drift rules compare against.

The CPU tile tracked the climb through nominal, crossed its 70 °C default into
amber at 82.5, crossed 85 into red, and at 93.5 °C the backend's own verdict
arrived as a critical toast with a matching bar on the tile. Both drift rules
followed as warnings — *"idle median over the last 45s is 99.7, 28.5 above its
4min median of 71.2"* — and all four stacked without any of them superseding
the others. A `POST /api/alerts/{id}/test` toast fired alongside them and
cleared itself 12 seconds later while every fired alert stayed put.

Note the two colour systems are deliberately different and both were visible:
the tile's amber/red is client-side arithmetic against a limit the operator
set, while the bar on the tile edge and the toast are the backend's verdict.

## The grid

Twelve columns, a 40px row unit, and tiles that carry `x, y, w, h` in cells.
Drag a tile to move it, drag its corner to resize, and both are available only
while **arrange** is on in the top bar.

That toggle is not caution for its own sake. This dashboard is meant to live
fullscreen on a second monitor, where a stray pointer should not be able to
rearrange it — and a grab cursor and a corner grip on a dashboard nobody is
rearranging are precisely the decoration-that-isn't-data the brief rules out.
With arrange off, nothing about the grid looks any different.

### The placement rule

One function decides where every tile ends up, so a drag, a resize, an add and
a remove cannot reach arrangements each other could not. It applies **upward
gravity**: tiles fall to the top and nothing floats.

- **Removing a tile closes its hole.** That is the whole reason for gravity.
- **Gravity is vertical only.** A tile never drifts into a different column
  because a neighbour was removed. The cost is that a *new* tile cannot simply
  be dropped at x=0 for gravity to tuck away — it would start a new row and
  leave the last one half empty — so placement scans top-left first for the
  first gap that fits.
- **The tile under the pointer wins ties.** Without that, dropping onto an
  occupied row resolves in favour of whatever was already there and the drag
  appears to do nothing.
- **It is idempotent.** Settling a saved layout returns exactly what was saved,
  so a reload never nudges the dashboard. There is a test for precisely this.
- **Escape abandons a gesture** and the arrangement snaps back untouched.

During a drag the tiles beneath reflow in whole cells while the tile in hand is
offset by the sub-cell remainder, so it tracks the pointer exactly rather than
jumping from cell to cell. The only thing a drag adds visually is a hairline in
the text colour on the tile being held — in a palette where colour means a
fault, that says "this is what you have hold of" without claiming anything is
wrong.

Arrows nudge a focused tile and shift+arrows resize it, which makes the grid
usable without a pointer.

### Narrow windows give up the geometry rather than squeezing it

Below the width where a column would be under 90px, `x` and `y` are abandoned
and the tiles flow in reading order at a clamped width, with arrange disabled
and the chip saying why. A saved arrangement is authored against a wide grid;
pretending a 4-column viewport can honour a tile at x=8 produces neither the
saved layout nor a usable one. Confirmed on the wire: 12 columns with explicit
placement at 1600px, 7 columns and spans-only at 638px.

### No drag-and-drop dependency

The frontend still has no runtime dependency beyond React. `react-grid-layout`
would have brought its own CSS, transform-based positioning and a resize
package, and **nothing else in this project will use it** — step 6's phone
route is explicitly not a shrunk grid and step 7's `/mini` is a dense list. What
was actually needed is one placement rule and two pointer gestures. The
placement rule is the part with judgement in it, and it is 120 lines with its
own test file:

```bash
cd frontend && node tests/test_grid.ts
```

No framework — Node 25 strips the types itself. 14 tests, all of them about the
one failure mode that matters here: a packing bug does not throw, it quietly
rearranges someone's dashboard, and the report comes back as "the tiles moved
on their own".

### Layouts are stored like alert rules, for the same reason

`backend/data/layouts.json`, atomic temp-file replace under a lock. Every
SQLite write in this project goes through one writer thread so an fsync can
never stall sampling, and that thread is asynchronous — it cannot answer a PUT
with the document it just stored.

The one argument that could have gone the other way is write frequency. Rules
change a handful of times a year; a layout changes on every drag. That is
handled at both ends: the client commits once per gesture and debounces, and
the store compares before writing, so a drag that ends where it started costs
no I/O at all. SQLite would not have improved on that and would still have cost
the synchronous answer.

**One document per view, addressed by name** — `dashboard` now, `m` and `mini`
when steps 6 and 7 arrive. The brief gives each of those its own persisted
selection, which one shared document cannot express. `columns` and `row_height`
are stored alongside the tiles because they are the denominators of every
rectangle; left implicit, changing the column count in a later release would
silently rescale every saved layout into nonsense.

**Nothing is seeded, and the 404 is load-bearing.** `alerts.json` ships
defaults because a machine with no alerts is unprotected. A machine with no
layout is merely blank — and the starter dashboard is derived from the live
sensor catalog, by hardware and sensor type, so it survives a CPU swap. A
server-side default would have to name sensors, which is the hard-coding that
was avoided. So a first GET returns 404, and that is the signal the client acts
on.

Which makes one distinction critical: **"there is no layout" and "I could not
find out whether there is a layout" are different answers.** Only the first
grants permission to write. A backend that is briefly down at page load must
not read as an empty dashboard, or it gets handed a starter set on top of a
perfectly good saved one. So the client has a dedicated error type for a 404,
an unreadable layout file 503s on the server rather than falling through to a
404, and anything that is not a clean 404 leaves the app in a state that shows
a banner and writes nothing at all.

Saves are last-write-wins. Two tabs on one view will overwrite each other;
guarding that would mean an `If-Match` and a 409 path that would almost never
execute and therefore almost never be right, for a single-operator dashboard
whose worst case is rearranging some tiles again.

### Migrating the step-4 dashboard

Step 4 kept tile selection in `localStorage` under `pcmonitor.dashboard.v1`.
On the first load that gets a 404, that document is read, converted and pushed
to the backend: tile *order* becomes reading order, a sparkline stays the wider
tile, and the window and stream interval come across as view-scoped settings.

Two details that make it safe to run exactly once. The legacy key is **never
deleted** — until the first PUT succeeds it is the only copy of a dashboard
someone arranged by hand. And the migrated marker is written only *after* the
save lands, so a failure leaves the migration still pending rather than
recorded as done.

Verified end to end against a realistic step-4 document: five tiles came across
in order, sparklines six columns wide, `windowSeconds: 3600` and `interval: 2`
restored as the active chips, and all three threshold states preserved
distinctly — a set limit, an inherited default (`null`), and a deliberately
un-coloured tile (`{warm: null, critical: null}`). Collapsing those last two
would hand a default back to someone who had just refused it.

### What was forced rather than assumed

| Case | How | Result |
|---|---|---|
| `disconnected` | killed the backend, then dragged a tile | critical *disconnected* banner **and** a warm *layout not saved* banner naming the error; tiles hatched |
| load with backend down | reloaded while it was dead | warm *layout not loaded*, deck reads `layout unavailable`, **no starter set derived and nothing written** — the file on disk was byte-identical afterwards |
| recovery | restarted the backend, no reload | the socket reopening retried the load; banners cleared and the five-tile layout came back on its own |
| `frozen` | `--source replay` over a capture truncated to one line, `PCMON_REPLAY_LOOP=true` | critical *source frozen* after 30 identical polls, every tile stale — and the layout still saved |
| `degraded` | `PCMON_LHM_URL` at a dead port with `--source lhm` | amber *degraded*, LHM tiles `—` / not reporting, NVML GPU tile live at 42.0 °C — and the layout still saved |

The last two are the point of the table: **a broken source is not a broken
backend.** `frozen` and `degraded` say nothing about whether a layout can be
written, and both produced one banner rather than two.

The empty-deck wording is part of this. When the layout cannot be read the deck
says `layout unavailable`, not `no channels selected` — the second is a claim
about the saved layout, and not being able to read it is the reason we are
there. An empty grid and an unreadable one look identical on screen, and only
one of them is something the operator chose.

## The desktop shell

`electron/`, and it is a **thin client**: it opens windows onto
`http://127.0.0.1:8088/` and `/mini`, the same routes served by the same
backend running the same bundle a browser gets. There is no sensor code in it,
no parsing and no alert evaluation. What it adds is the four things a browser
tab cannot do — a frameless window that stays where you put it, one that floats
above everything else, a native notification, and being there when you log in.

The preload bridge is what makes that structural rather than a promise: it
carries window behaviour, one notification call and one health probe, and
**nothing that reads a sensor or writes a layout**. The selftest asserts the
absence, so a data call cannot be added quietly.

Closing the shell never silences an alert. The backend evaluates rules whether
or not anything is connected, writes the event row and pushes to ntfy, so a
toast here is a convenience on a delivery path that already worked. The one
place that stops being true is a backend that is not running at all, which is
exactly what the launcher screen says out loud.

### Running and installing it

From the checkout, against a backend already running on 8088:

```bash
cd electron && npm start
```

To build the installer:

```bash
cd electron && npm run dist
```

That writes `electron/dist/PCMonitor-Setup-0.7.0.exe`. The first build pulls
about 100 MB of Electron and NSIS resources; later ones are quick. Use
`npm run pack` for an unpacked `dist/win-unpacked/` without an installer.

**Running the installer.** Double-click it. There is no UAC prompt, no
directory chooser and no options page — it installs to
`%LOCALAPPDATA%\Programs\PCMonitor`, writes nothing outside your profile, and
finishes on its own. That is the `perMachine: false` plus `asInvoker`
combination described above, and the absence of a prompt is the point rather
than a convenience.

It creates a Start-menu shortcut and a desktop shortcut, both named PCMonitor.
The Start-menu one is load-bearing: it carries the AppUserModelID
`com.pcmonitor.shell`, and Windows matches a toast against that before it will
show it. Delete the shortcut and native notifications stop appearing, with no
error anywhere.

**After installing:**

- **Launch at login is off by default.** Turn it on from the tray menu →
  *Launch at login*. Running unpackaged from the checkout, that item is greyed
  out on purpose — the login item would point at `electron.exe` with this
  project's path as an argument, which would start something odd at every logon
  and keep doing it after the checkout moved.
- **The tray icon is the app.** Closing a window hides it rather than quitting;
  the tray menu has *Dashboard*, *Compact readout* and *Quit (alerting
  continues)*. `Ctrl+Alt+M` summons or dismisses the compact window, and if
  something else on the machine already owns that combination the shell says so
  and carries on — the tray and the titlebar button both still work.
- **The start button on the launcher will not be offered.** An installed shell
  looks for the backend at `<app>/../backend`, which under `%LOCALAPPDATA%` is
  nothing, so the launcher prints the command to run by hand instead of showing
  a button that would fail. Point `PCMON_SHELL_BACKEND_DIR` at the checkout's
  `backend/` directory if you want the button. `PCMON_SHELL_URL` moves the
  whole shell to another address — `http://pcmonitor.local:8088`, say, or
  `https://127.0.0.1:8088` if the backend is serving TLS, which it must be told
  about explicitly because it reads `process.env` and nothing else. See
  [Installing it as an app](#installing-it-as-an-app).
- **Window positions live in `%APPDATA%\PCMonitor\windows.json`** and are
  deliberately *not* removed by the uninstaller. Channel selections are on the
  backend, as layouts, and are not the installer's business either way.

**Updating it.** Do not uninstall first. A one-click NSIS installer upgrades in
place: it runs the previous version's uninstaller silently, then installs the
new build. There is no update feed and no auto-update — `publish: null` is
deliberate for a single-machine tool — so every update is running the new
installer by hand.

Two things to actually do:

1. **Bump `version` in `electron/package.json`.** The titlebar shows
   `app.getVersion()`, so the version number is the only evidence that an
   upgrade landed. Leave it alone and the new build is indistinguishable from
   the old one, with a colliding artifact filename to match.
2. **Quit from the tray before installing**, so the installer is not fighting a
   running process.

What survives an upgrade: `%APPDATA%\PCMonitor\windows.json`, so window
positions carry over; the login item, because the installed path does not
change between versions; and the layouts, which were never local to begin
with — they live on the backend.

Uninstall from Settings → Apps like anything else. One thing worth checking the
first time you do: whether the `Run` registry entry created by *Launch at
login* is removed with it. Windows ignores a `Run` entry pointing at a missing
executable, so the worst case is harmless cruft rather than a broken logon —
but it is unverified, and it is the kind of thing that is easier to notice now
than to explain later.

### Always on top is not one setting

It is two, and they behave differently — which cost a session to discover and
is the most useful thing this step produced.

A window created with `alwaysOnTop: true` gets the style at creation. A window
asked afterwards, via `setAlwaysOnTop(true)`, is making a *runtime request* —
and Windows refuses that request while another application holds the foreground
as a fullscreen window. Worse, the refused call clears the flag on the way, so
a floating window that is asked to float **stops floating**.

Measured, with a second witness rather than Electron's own opinion:
`GetWindowLong(GWL_EXSTYLE)` read from outside the process, against the
`WS_EX_TOPMOST` bit.

| | fullscreen game running | game closed |
|---|---|---|
| `created(true)` then `set(true)` | **false** — the call cleared it | true |
| `created(false)` then `set(true)` | **false** — never came on | true |
| `created(true)`, left alone | true, and holds | true |

The OS and Electron's getter agreed in every one of those samples. The getter
had not been lying, and an earlier comment blaming it for "lagging half a
second" was the refusal being misread.

Two calls do get through even under a game: `focus()` first, or the
`screen-saver` z-order level. `main.js` escalates to the second, and only after
the polite level has been turned down — the choice at that point is not "polite
or insistent", it is "insistent or not floating at all". The compact window is
still *created* at `floating`.

And because the request can fail, the control reports the **window** rather than
the stored preference. The preference is still what governs the next launch,
since the constructor path is granted where the setter is refused. A toggle that
paints itself on while the window sits behind everything else is worse than one
that does nothing.

#### The half of it that was still missing

Everything above is about a request being **refused**, which framed the whole
problem as something that happens when the operator presses a button. It is not
the only way the compact window stops floating. A fullscreen application also
**takes the bit away** from a window that was quietly floating and had asked for
nothing — and reporting the window honestly, which is what the section above
achieved, is not the same as keeping it right. The preference reached the window
through the constructor and nowhere else, so a demotion mid-session lasted until
the app was restarted.

Three things had to line up for that to read as a bug rather than a mild z-order
annoyance:

1. the game strips `WS_EX_TOPMOST`;
2. nothing re-asserts it, so the demotion is permanent;
3. `skipTaskbar: true` means there is no taskbar entry to find the window with.

The third is why the symptom was reported as *"the compact readout closes
itself"*. The `skipTaskbar` argument — the tray icon and the global hotkey are
already two ways to summon it — is sound, but it assumed the window was still
floating. Once it is not, those two stop being two routes among several and
become the only two, and neither occurs to somebody who thinks the window is
gone.

The fix is a 5-second tick that re-applies the preference **only** when the live
window disagrees with it, and **only at `floating`**. That restriction is the
design rather than caution: `screen-saver` stays reserved for an explicit press
of the pin button, because a timer that escalated would put a readout over
somebody's fullscreen game every few seconds, which is exactly the insistence
this app has argued a readout has not earned. At `floating` the behaviour needs
no knowledge of what caused the demotion — under a fullscreen application the
polite request is refused and costs nothing, and the first tick after it exits is
granted, so the window comes back on its own.

It was verified without a game, which is the part worth reusing.
`SetWindowPos(hwnd, HWND_NOTOPMOST, …)` **from another process** is the same
event a game produces, and `GetWindowLong(GWL_EXSTYLE)` is the witness:

| | at 0 ms | recovery |
|---|---|---|
| compact window, stripped externally | topmost gone | back at 3.2–4.3 s, four trials |
| dashboard window, made topmost and stripped the same way | topmost gone | **still gone at 17 s** |

The second row is the control, and it is the row that matters — it is what rules
out "Windows would have put it back anyway". None of this would be possible if
`isAlwaysOnTop()` returned a flag Electron had cached; on Windows it reads the
live style bit, which is why a strip the app did not perform is visible to it at
all.

One methodological note, because it nearly derailed the whole investigation.
Reading the topmost *style bit* is not the same as showing the window stays in
front, and the obvious objection is that a newly created window is in front
anyway. Answering it needs an ordering test with a control: create the floating
window **first**, then create an ordinary window after it and focus it.
`EnumWindows` walks front to back, and the floating window sat at rank 1 with
the newer focused window at 12 — while the identical run with `alwaysOnTop:
false` put them at 12 and 11 the other way round. Without that control, "it is
in front" cannot be told apart from "this test cannot tell".

### Where "never runs elevated" is actually enforced

In the manifest and the install location, not in a runtime check — a process
cannot drop its own elevation, so `elevation.js` can only ever audit a decision
made earlier. `electron-builder.yml` sets `requestedExecutionLevel: asInvoker`
and `perMachine: false`, which installs to `%LOCALAPPDATA%\Programs\PCMonitor`
and writes nothing outside the user's profile, so **no UAC prompt exists to
click**. Verified by reading the embedded manifests back out of both the built
app and the installer rather than trusting the config.

The one-click installer is deliberate too: an assisted install that let someone
choose `C:\Program Files\` would need elevation to honour the choice, putting
back exactly the prompt `perMachine: false` removes.

`files` is an allowlist rather than `**/*` minus exclusions. There is no runtime
dependency in the app, so the shipping surface is small enough to name — and
naming it is what keeps a stray capture or scratch script out of the package.
`build/icon.png` has to be listed explicitly, because `buildResources` is not
packed by default and the tray reads that path at runtime; confirmed present in
`app.asar` afterwards, since the failure would have been a silently missing tray
icon.

### Forced rather than assumed

Three failure modes, each produced for real:

- **Nothing on the port.** The shell lands on its local launcher — a static file
  with its palette written out longhand, because a page served from
  `127.0.0.1:8088` cannot report that nothing is listening on `127.0.0.1:8088`.
  It names the address, says **alerting is off**, and offers a start button only
  when it has already checked that starting would work. 12/12, on a path that
  had been written and never run.
- **The backend killed under open windows.** The page notices the socket drop
  itself and shows its own critical banner — *"the live feed is down and
  reconnecting. Every value below is the last one that arrived, not the current
  one."* The shell does not intervene, and that is the decision: the loaded page
  can tell disconnected from frozen from degraded, and a launcher cannot.
- **A wedged source.** `--source replay` looping a one-line capture serves
  byte-identical data forever, which is what the staleness watchdog exists to
  catch. The window reaches `frozen` and says the readings are not current and
  the hardware behind them is unobserved.

The probe that drives the launcher decision has **four verdicts, not two** —
`up`, `unauthorized`, `error`, `down` — and only `down` offers a start button.
A 401 means the backend is running perfectly and the *page* is what fixes it;
`error` means something already holds the port, so starting a second backend
would only fail on it.

## Development without hardware

```bash
cd backend && .venv/Scripts/python.exe -m pcmonitor --source synthetic --scenario runaway
```

The `runaway` scenario drops a fan to 0 RPM at t=30s and walks the CPU up ~1 °C
every 4 s — the slow-drift shape a fixed threshold catches too late. It exists
so the alert engine can be tested against the failure mode that motivated this
project.

To capture real data and replay it later:

```bash
cd backend && .venv/Scripts/python.exe -m pcmonitor --record
```

```bash
cd backend && .venv/Scripts/python.exe -m pcmonitor --source replay
```

Captures store **raw** source payloads, so replay runs the real parsers and
stays valid after parsing changes.

## API

Everything under `/api` and `/ws` needs the bearer token when one is configured,
except `/api/auth`. Requests from `127.0.0.1` are exempt by default. See
[Getting a phone on it](#getting-a-phone-on-it).

| Endpoint | Purpose |
|---|---|
| `GET /` | The built React app; falls back to the step-1 page if `frontend/dist` is absent |
| `GET /m` | The phone route. Same bundle, served open so the token can be entered |
| `GET /api/auth` | Whether a token is required, and whether the one presented is good. Never gated by itself |
| `GET /dev` | The step-1 harness, kept for comparing against something with no state of its own |
| `GET /api/health` | Source state, poll count, elevation diagnostics, history counters |
| `GET /api/sensors` | Current frame with full metadata; `?include_static=false` hides constants |
| `GET /api/sensors/{key}` | One sensor |
| `GET /api/history` | `?sensors=a,b&from=&to=&tier=` — packed history |
| `GET /api/events` | Gaps and alerts on one timeline; `?kind=alert&severity=critical` |
| `GET /api/history/stats` | Row counts per tier, file size, measured growth |
| `GET /api/history/sensors` | Everything history has seen, with static flags |
| `GET /api/export` | `?sensors=a,b&from=&to=&tier=` — the same window as CSV. Streams; see [CSV export](#csv-export) |
| `GET /api/export/events` | The markers as CSV, oldest first, `detail` kept verbatim |
| `GET /history` | The post-mortem view. Same bundle, same SPA fallback |
| `GET /api/alerts` | Rules, each with live state and any warnings |
| `POST /api/alerts` | Create a rule |
| `GET /api/alerts/{id}` | One rule |
| `PUT /api/alerts/{id}` | Replace a rule, keeping its id |
| `DELETE /api/alerts/{id}` | Remove a rule |
| `POST /api/alerts/{id}/test` | Fire the whole delivery path once, state untouched |
| `GET /api/alerts/status` | Engine counters, resolved idle sensor, ntfy state |
| `GET /api/layout` | Every saved layout |
| `GET /api/layout/{name}` | One view's layout. **404 means "never saved"**, which is what tells the client to migrate or derive one |
| `PUT /api/layout/{name}` | Replace a whole layout. 422 on a rectangle off the grid or two tiles on one sensor |
| `DELETE /api/layout/{name}` | Remove a layout |
| `WS /ws` | Live feed, plus alert messages |

Rule responses carry `warnings` rather than the API refusing to save. A sensor
can be legitimately absent right now — LHM drops one for a poll or two — and
static classification is provisional and reverts the moment a sensor moves.
Refusing on either basis would be refusing on evidence that may not survive the
next minute.

Send `{"sensors": [...], "interval": 2.0}` over the WebSocket to narrow the
stream — the phone should not be pulling 150 sensors every second.

### History queries

`from` and `to` are POSIX timestamps and default to the last hour. `tier` is
`auto`, `1s`, `10s` or `1m`; `auto` picks the finest tier that both covers the
requested range and fits inside the point budget, so a 30-day query returns 1m
data rather than nothing. Results are columnar — one shared `ts` array and one
array per sensor, aligned by index:

```jsonc
{
  "tier": "10s", "bucket_seconds": 10.0, "count": 360, "stride": 1,
  "ts": [1786220000.0, 1786220010.0, ...],
  "sensors": [{"key": "...", "unit": "°C", "static": false, ...}],
  "series": {"AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)": [48.2, 47.9, ...]}
}
```

`null` in a series means the sensor was **absent** from that frame, which is
not the same as zero. A sensor classified static is returned as its constant
rather than as a hole, since its value is known precisely for that period.

Over-long ranges are **strided, not truncated** — a query returns the whole
window at reduced density rather than the first N points and a silent cliff.
`stride > 1` and `truncated: true` say so.

### CSV export

```bash
curl -G "http://127.0.0.1:8088/api/export" --data-urlencode "sensors=AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)" --data-urlencode "from=$(python -c 'import time;print(time.time()-3600)')" -OJ
```

`from`/`to`/`tier` mean exactly what they mean on `/api/history`, resolved by
the same code so a CSV can never cover a different window than the chart it was
taken from. What is different is the budget: 200,000 rows rather than 5,000,
because a chart is bounded by its pixels and a file is not.

```
time,epoch,AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie) [°C],ITE IT8696E|Fan|Fan #1 [RPM]
2026-08-12T19:27:40.852-04:00,1786577260.852,53.6,1121.0
2026-08-12T19:27:41.865-04:00,1786577261.865,58.3,
```

Five things worth knowing before reading one:

- **An empty field is an absent reading.** Not zero. `Fan #1` above did not
  report on the second row; it did not read 0 RPM, which would be an alarm.
- **A gap is a jump in the `epoch` column**, not a run of empty rows — nothing
  is written for time the backend was not recording. So the two shapes mean
  different things, and `GET /api/export/events` is what says whether a
  particular hole was a clean reboot or a crash.
- **`time` is local with its UTC offset**, formatted per row so a range
  spanning a DST change stays correct. `epoch` is what the database stores and
  is the column to trust.
- **The filename carries the range, the tier and any stride** —
  `pcmonitor-20260808-202823-to-20260812-202824-1m-strided5.csv`. The response
  also sets `x-pcmonitor-tier`, `x-pcmonitor-stride` and `x-pcmonitor-rows`.
- **There is a UTF-8 BOM**, so Excel on Windows renders `°C` rather than `Â°C`.
  In pandas, pass `encoding="utf-8-sig"`.

### The post-mortem view

`/history` is the route job 3 of the brief exists for. Its own persisted
channel list (layout document `history`), a shared time axis with one lane per
channel, and every recorded event drawn across all of them.

- **Range**: presets from 15m to 30d, pan and zoom buttons, and **drag across
  the chart** to zoom to a window. The tier and point count are on screen
  because the point budget, not the range, decides the resolution.
- **Markers**: alert spans and all five gap classes. Each has its own colour
  *and* its own hatch, since three tones cannot separate six things — a dirty
  shutdown and a clean reboot are unmistakable side by side. The legend lists
  only the classes present in the range.
- **Events**: clicking a timestamp moves the range to it. Expanding one shows
  the **process snapshot** taken when the rule fired — the answer to "what was
  running", which the alert engine has been recording since step 3 and nothing
  could read until now.
- **Absence**: a trace breaks on a `null` *and* on a hole in time. A range with
  nothing in it says so, and says when history starts.

### Connection states

`live`, `degraded` (a source is down), `frozen` (a source has returned
identical data for 10 polls — LHM wedges this way and keeps returning HTTP 200),
`down`, `disconnected`. Frozen is tracked separately on purpose: a stale
dashboard that looks live is worse than one that admits it is broken.

## Tests

```bash
cd backend && .venv/Scripts/python.exe tests/test_parsing.py
```

```bash
cd backend && .venv/Scripts/python.exe tests/test_storage.py
```

```bash
cd backend && .venv/Scripts/python.exe tests/test_alerts.py
```

```bash
cd backend && .venv/Scripts/python.exe tests/test_layout.py
```

```bash
cd backend && .venv/Scripts/python.exe tests/test_auth.py
```

```bash
cd backend && .venv/Scripts/python.exe tests/test_export.py
```

```bash
cd backend && .venv/Scripts/python.exe tests/test_sources.py
```

```bash
cd frontend && npm test
```

`test_parsing` (6) covers LHM's display-formatted values: locale decimal
separators, non-breaking spaces before the degree sign, thousands grouping, and
the distinction between a missing reading and a genuine zero (a fan at 0 RPM is
the alert, not a gap).

`test_storage` (26) covers the things that are cheap to get subtly wrong and
expensive to discover a year later from a history you can no longer trust:

- a NaN reading round-tripping as `null`, never as `0`
- blob positions holding still when a sensor is pruned from the layout
- the layout *not* churning when LHM drops a sensor for a poll
- downsampled means skipping absent samples rather than averaging them as zero
- a bucket that straddles a layout change remapping by sensor key
- a static sensor reverting the instant it moves, with the proving sample kept
- Kernel-Power 41 being matched to the boot rather than to the gap
- an unreadable event log reporting `unknown`, never `clean`
- `journal_mode=WAL` and `synchronous=FULL` actually being in force

`test_alerts` (37) is mostly about *not* firing, because an alert system that
cries wolf gets muted and a muted alert system is worse than none:

- a sensor oscillating across its threshold firing exactly once, not sixteen times
- a re-arm delay suppressing 30 consecutive breaches, then firing again after it expires
- `None` never reading as 0 for a `below` rule, and absence never resolving an active alert
- a zero-RPM GPU fan staying silent at idle and firing once the GPU is hot
- the shipped defaults producing **no** alerts across ten minutes of this
  machine's real idle frame, six 0 RPM fans included — and firing on a stopped
  CPU-side fan with the CPU hot
- a gaming session being excluded from the baseline, with the same data firing
  when the idle gate is removed
- the baseline window excluding the recent one, so drift cannot hide inside its
  own baseline
- absent samples skipped rather than averaged as zero (as zero, that fixture's
  baseline reads 21.5 °C instead of 43 °C, and the rule screams)
- a static sensor blocking a drift rule while a threshold rule on the same
  sensor still fires
- an alert surviving 50 subsequent frames on the WebSocket instead of being
  evicted by them
- a dead ntfy endpoint costing the notification and not the event row
- one unparseable rule in the file not taking the others down, and a deleted
  default rule staying deleted

`test_layout` (19) is about a dashboard quietly becoming a different dashboard:

- a corrupt layout file reporting itself as *unreadable* rather than as empty —
  empty is the state the client treats as permission to start fresh
- the three-valued per-tile limit surviving both the file and the API model, so
  a deliberately un-coloured tile does not come back with the type default
- an identical save not rewriting the file, proven by planting a marker in it
  that a rewrite would destroy
- a hand-edited rectangle being clamped tile by tile, while the same rectangle
  over HTTP is rejected outright
- overlap being accepted on purpose, because resolving it is the client's
  packing algorithm and a second implementation would only disagree
- `created_ts` surviving a rearrangement, and a layout name that looks like a
  path being skipped

`test_auth` (33) is about the two silent failures a LAN bind can have — the
network being able to read this machine's telemetry, and the phone never
getting in:

- the API closed and the bundle open, stated as one assertion each way, because
  getting either backwards is invisible until someone finds out the hard way
- a near-miss token — one character short, one long, wrong case, no scheme,
  `Basic` instead of `Bearer` — being no better than no token
- `PCMON_AUTH_TOKEN=` in a `.env` reading as *no token* rather than as a token
  the empty string satisfies
- a wide bind with no token falling back to loopback, for `0.0.0.0` and for a
  specific address, and being left alone once a token exists
- `/api/auth` answering honestly both with and without a good token, while never
  saying what the token is
- an unauthorised socket closing with **1008** and a good one not closing at all
- the mDNS advertiser failing without raising, because a failure there costs a
  hostname and must never cost the telemetry

`test_sources` (16) covers the two consequences of `auto` resolving **once**:

- the probe retrying rather than answering on a single attempt, asserted on the
  *attempt count* and not on elapsed time — `127.0.0.1:1` black-holes on this
  machine instead of refusing, so the first version of that test was measuring
  `lhm_timeout` and would have passed with the retry removed
- `0` falling back on the first failure, so a machine with no LHM does not pay
  the startup wait to discover it
- an explicit `--source lhm` not probing at all, because it is an instruction
  and not a preference
- synthetic and replay never reaching the recorder, including in the shape the
  real fallback produces — `[SyntheticSource, NVMLSource]`, two long with the
  fake one first, which is what defeats a check on the list length or the last
  element
- the `history_allow_fake` override being opt-in, and being restored afterwards

`test_grid` (14) covers placement — see [The grid](#the-grid) for why it is a
plain Node script. `test_phone` (10) covers the one-column encoding `/m` stores
its channel list as: `y` carrying order and being read back by sorting rather
than by file order, the three-valued per-row limit surviving a round trip, every
generated document satisfying the server's own geometry rules, and reordering
being a no-op at the ends rather than a wrap.
