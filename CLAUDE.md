# PCMonitor — orientation for Claude

Self-hosted hardware telemetry for a single Windows 11 desktop: live dashboard,
phone access over the LAN, persisted history so an unexplained shutdown leaves
evidence. Built because an AIO pump died slowly and was caught only by chance.

## Where to read what

This file is the orientation and nothing more. The detail lives next to it:

| Document | What it is |
| --- | --- |
| [hw-dashboard-brief.md](hw-dashboard-brief.md) | **Read first.** The design spec, and the authority on what to build |
| [README.md](README.md) | Running it, the sensor inventory, the API, the measurements |
| [docs/code-map.md](docs/code-map.md) | Every file and what it is for |
| [docs/decisions.md](docs/decisions.md) | Why it is built this way — backend, frontend, shell |
| [docs/traps.md](docs/traps.md) | Everything that has already gone wrong here |
| [HANDOFF-final.md](HANDOFF-final.md), [TODO.txt](TODO.txt) | What is left, none of it code |

**Before changing anything, read the matching section of `docs/decisions.md`.**
Most of what looks like an oversight in this codebase is a decision with an
argument behind it, and the argument is written down.

## Where things stand

**All nine steps are complete.** The backend polls real hardware, parses it,
computes derived sensors, records and replays captures, streams over a
WebSocket, persists packed history frames to SQLite with downsampling,
static-sensor filtering and crash detection, evaluates threshold and
baseline-drift alert rules with process snapshots, ntfy push and CRUD on
`/api/alerts`, stores per-view layouts on `/api/layout`, and listens on the LAN
behind a shared token with an mDNS name. The React shell renders it across four
routes — the dashboard, `/m`, `/mini` and `/history` — and an Electron shell
wraps two of them as a thin client. `/history` is the post-mortem view: alert
spans, five gap classes, drag-to-zoom, an event list with process snapshots, and
CSV export. `/` carries the strip chart along its bottom edge — 22 non-static
Temperature and Fan channels overlaid as departures from their own hourly
median.

**82/82 frontend tests, 190/190 backend**, plus 44 pure and 18 in-process
Electron tests. Verified against this machine's own recorded past rather than
fixtures: real `process` gaps, a real clean restart, real threshold and baseline
alerts, a forced backend kill and restart, and every layout case measured in the
DOM. The three gap classes this machine has never recorded were injected into a
*disposable copy* of the database to draw them.

**One thing is still unverified: the shell's login item**, deliberately refused
while unpackaged, so it needs the installer actually run. That is the operator's
to do and the README documents it. What else remains is not code — see
[HANDOFF-final.md](HANDOFF-final.md).

The two standing guarantees: the shell must **never run elevated**, and closing
it must **never silence an alert** — the backend owns evaluation and ntfy fires
regardless.

## Layout

Top-level shape only; [docs/code-map.md](docs/code-map.md) annotates every file.

```
backend/pcmonitor/   FastAPI app, poll loop, WebSocket hub, SQLite storage
  sources/           base, lhm, nvml, synthetic, replay
  alerts/            rules, engine, baseline drift, process snapshot, ntfy
backend/tests/       run directly with python, no pytest
scripts/firewall.ps1 the one inbound rule. Written to be run by a human,
                     elevated. Never run it for them
frontend/            Vite 7 + React 19 + TypeScript, no runtime dependency
                     beyond React. Built to frontend/dist, which FastAPI
                     serves from / same-origin
  src/               App.tsx (/), Phone.tsx (/m), Mini.tsx (/mini),
                     History.tsx (/history), plus api/ lib/ state/
                     components/ styles/
frontend/tests/      `npm test`, no framework; Node strips the types itself
electron/            the thin-client shell. Zero runtime dependencies
  tests/             `npm test`; selftest.js runs *inside* Electron
```

Several files carry their argument in a header comment rather than in the docs —
`lib/strip.ts`, `electron/geometry.js`, `electron/pin.js` and `export.py`. Read
those headers before editing them.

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

**Never point a synthetic or replay run at the real `history.db`.** Set
`PCMON_HISTORY_PATH`, `PCMON_ALERTS_PATH` and `PCMON_LAYOUT_PATH` somewhere
disposable first; to verify against real data, `VACUUM INTO` a copy and serve it
from a second backend on 8089. Restarting the operator's backend costs a real
gap in the record.

## The rules least safe to break

The full arguments are in [docs/decisions.md](docs/decisions.md). These are the
ones a change is most likely to walk into:

- **Sensor keys are `hardware | sensor_type | sensor`.** A CPU exposes both a
  temperature and a clock called "Core #1", and LHM's numeric ids are not stable
  across restarts. The whole scheme rests on `hardware` naming a *device*, so
  **a category node must never be picked as the hardware** — `Fans` carries a
  hardware icon and collapsed both SuperIO chips' fans into one namespace,
  which masked two spinning fans behind two empty headers. `flatten()` excludes
  the sensor's immediate parent for this reason. A key collision now shows up
  in `health.collisions` instead of losing a reading in silence.
- **A repeated name among siblings gets an ordinal; a repeated name across
  parents stays a collision.** Opposite meanings: siblings are N real instances
  of one thing (the GPU's six `D3D Copy` engines), while a name crossing parents
  means the hardware was resolved wrongly — the fan bug — and numbering that
  would hide the best symptom of it. The ordinal counts tree position, never the
  `SensorId`, which is neither stable nor even unique here.
- **A missing reading is not zero**, anywhere: not in `parse_value`, not in a
  derived sensor, not as a point on a chart, not as a value in a CSV. A fan at
  0 RPM is the alert; absence is `None`, `NaN` in a blob, an empty CSV field,
  and `—` on screen. Nothing is ever fabricated or interpolated across.
- **`frozen` is a distinct state from `disconnected`.** LHM wedges and keeps
  serving stale values with HTTP 200. A stale dashboard must never look live,
  and stale suppresses threshold colour.
- **History is one row per frame, never one per reading**, and a blob position
  never moves — a changed sensor set writes a new layout row.
- **All SQLite access is on one writer thread**; an fsync must never stall
  sampling. Alert rules and layouts are JSON files, not SQLite, because CRUD
  needs a synchronous answer.
- **The engine's `on_frame` is synchronous and does no I/O.** Comparisons only;
  everything else goes to a worker task.
- **Absence never fires and never resolves**, but a *gate* that cannot be read
  does disarm.
- **The drift rules' idle gate is a trailing mean over a dwell, never a
  per-sample test.** Load falls to idle in one poll; the die takes tens of
  seconds. A per-sample gate selects idle *instants* and feeds the median a
  population of cooling curves — the cause of every false drift alert this
  machine has raised. It must be the *mean* over the window and not every
  sample: the all-samples form mutes the rule outright here, where load crosses
  the 20% gate on noise every few seconds. And a sample count is not a window,
  so the recent window must span `alert_min_recent_span` before it can answer —
  a cold board reads several degrees low while the die does not.
- **Static classification blocks baseline rules and must NOT block threshold
  rules.** A seized fan and a fan-stopped GPU read the same constant 0 RPM.
- **A synthetic or replay source never reaches the recorder.** Its sensor keys
  match this machine's real ones by design, so recording it edits the history
  rather than adding to it. `records_history` asks the sources, not the label.
  And `auto` resolves *once*, so its probe retries before falling back.
- **The bundle is open; the data is closed.** Everything under `/api` and `/ws`
  needs the token except `/api/auth`; the page itself does not, because the page
  is where the token gets typed. Loopback is exempt; a foreign `Origin` is
  refused before the token is even considered; the token must never reach a log.
- **No API base URL, anywhere.** Every request is a relative same-origin path.
- **Decimal places come from the unit, never from the magnitude.** Nominal gets
  no accent — there is no success colour and no green, and only failures are
  said out loud.
- **A 404 on `GET /api/layout/<view>` is the *only* thing that grants permission
  to write a layout that was not read from the server.** "No layout" and "could
  not read the layout" are different answers, and confusing them destroys a
  dashboard. One implementation, in `state/useLayoutDoc.ts`.
- **One placement rule, in `settle()`** — idempotent, upward gravity, vertical
  only. Drag, resize, add and remove all end by calling it.
- **Two things break a trace: a `null`, and a hole in time.** A gap has no rows
  at all, so a null check alone draws a clean line across the outage the same
  view is hatching as a shutdown.
- **`useSeries`, `useHistory` and `useStrip` are deliberately three hooks**, not
  one behind flags: a live ring buffer, one immutable answer, and a decimated
  ring. The reasons are load-bearing and written down.
- **Window geometry belongs to the shell; the channel list belongs to the
  server.** A rectangle is only meaningful against a set of displays, which the
  backend structurally cannot see.
- **Prevention of elevation is in the manifest; the runtime check only audits
  it.** A process cannot drop its own elevation.

## Traps worth knowing before you start

All of them, with the measurements, are in [docs/traps.md](docs/traps.md). The
five that were hardest to see:

- **`execFile("whoami", …)` resolves through `PATH`**, and Git for Windows ships
  a POSIX `whoami`, so the elevation check returned "not elevated" on a
  genuinely elevated process. Every step of the reasoning was individually
  correct. Use the absolute `%SystemRoot%\System32\whoami.exe`.
- **A fullscreen application does not only refuse always-on-top, it takes it
  away**, and for a while nothing put it back. `isAlwaysOnTop()` reads the live
  style bit on Windows, which is what makes the repair possible.
- **A key-set separator that was a literal NUL byte read as a space** in every
  tool that displayed it, so copying it into a second hook split on a real
  space and asked the backend for a sensor called `AMD`. When code that reads
  identically behaves differently, dump the bytes.
- **Two SuperIO chips both own a node called `Fans`**, and that node's icon
  made it look like hardware, so `Fan #1` from one chip silently overwrote
  `Fan #1` from the other. The fan-stopped alarms spent weeks watching two
  unpopulated headers while the fans they were named for turned at 1100 RPM.
  Count what goes in against what comes out; a dict assignment loses quietly.
- **`health.sources` only ever arrives on a snapshot**, and the hub sends a
  snapshot on a *layout* change, not a state change — so a banner keyed on it
  never fires. This silenced the loudest warning in the app.
- **Uvicorn's access log is on by default and logs the whole URL**, so the token
  in the query string went to the console in clear for the whole of step 6. A
  security argument resting on another component's default is worth verifying
  against that component, once, by reading its output.

Two habits the traps keep teaching: **get a second witness from outside the
process** before theorising about why a check disagrees with expectation, and
**count the elements** — a trace count found two separate chart bugs that
review did not.
