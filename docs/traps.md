# Traps already hit

Every entry cost a session or most of one. Split out of
[CLAUDE.md](../CLAUDE.md). Ordered roughly as they were met — backend and
storage first, then alerting, then the frontend, then networking and the
Electron shell.

- `@dataclass` generates `__eq__`, which sets `__hash__ = None`. `Subscriber`
  needs `eq=False` to live in a set.
- The RTX 5080 has **no die hotspot sensor** in either LHM or NVML on driver
  596.49. Don't substitute memory junction — different sensor, wider healthy
  range, and it silently invalidates the >20 °C pad-degradation rule.
- This board's SuperIO temps are unlabeled (`Temperature #1`–`#5`) **because
  LHM has no entry for a Gigabyte X870E AERO X3D WOOD**, not because the names
  are unknowable. The generic branch is a bare loop, so `Temperature #N` is
  register index N−1 — and every Gigabyte AM5 board with an IT8696E that LHM
  *does* map (X870E AORUS PRO, X870 AORUS ELITE WIFI7, X670E AORUS XTREME)
  assigns 0–4 as System #1 / PCH / CPU / PCIe x16 / VRM MOS. Confirmed against
  this machine's history: `#3` tracks CPU Tctl at r=+0.98 with zero lag; `#1` is
  the coolest and most stable. `PCMON_AMBIENT_SENSOR_KEY` is now `#1`. An LHM
  upgrade that adds this board would rename all five and break the pin.
- **A `#` in a `.env` value opens a comment.** `PCMON_AMBIENT_SENSOR_KEY=ITE
  IT8696E|Temperature|Temperature #1` silently loads as `...|Temperature`,
  matches no sensor, and `cpu_ambient_delta` then correctly emits nothing — so
  the derived sensor just disappears and the rule reading it goes blind. Quote
  any value containing `#`. Sensor keys are the values most likely to need it.
- **Eight** fans legitimately read 0 RPM at idle, not the five or six recorded
  earlier: five empty headers across the two SuperIO chips (`IT8696E` `#3`–`#5`,
  `IT87952E` `#1`–`#2`) and `GPU Fan 1`–`3` in zero-fan mode. Naive `fan == 0`
  alerts spam. Shipped rules name only populated headers and gate every
  zero-RPM rule on temperature. The count kept rising because the fan keys were
  colliding — see the `Fans` category entry below.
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
- **A per-sample idle gate does not measure idle.** Load drops to idle between
  one poll and the next; the die takes tens of seconds to follow. So every
  momentary dip during a busy hour contributes a cooling-curve temperature to
  the population that is supposed to describe rest, and the bias only runs one
  way — the 30-day baseline reads the 1m tier, where a burst lifts the whole
  minute's mean and excludes it *together with its heat*, while the 1s recent
  window keeps the tail and throws away only the burst itself. Every false drift
  alert this machine has raised came from that. The tell in the stored event is
  a tiny `recent_samples` against a large `recent_total`: 45 of 3582, all of
  them within a minute of >20% load.
- **The fix for that gate has a mute button in it, and the obvious form of the
  fix presses it.** Requiring every sample in the dwell to be under the limit
  reads as the strict, safe choice; against the real history it returned a
  verdict at 2 of 23 points instead of 14, because this machine's load median is
  14.7% and it crosses a 20% gate on background noise every few seconds — there
  is no 120-second stretch in a day of genuine idle where *every* sample is
  under. A trailing mean is both the physically right quantity (the sensor
  integrates average power) and the one that leaves the alarm able to speak.
  Caught only by replaying the recorded past; every fixture written for the fix
  used a flat idle load and passed under both rules.
- **Two of the false drift alerts were the board warming up, not the gate.**
  Both fired 5.5 minutes after a restart, on ~330 samples — `min_samples` is met
  long before steady state, and on a cold boot all seven board sensors sit ~6 °C
  under their normal values while the die is at temperature in seconds, so every
  derived over-ambient reading is inflated by the difference. A sample count is
  not a window; check the span too.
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
  `value > 0` rather than trusting a name.
  *This was the collision below, seen and explained away.* `Fan #3` did not
  change; which chip owned that key did. The rationalisation was reasonable and
  wrong, and it cost the next two sessions. **A sensor that "sometimes" reads
  differently is a key problem until proven otherwise** — the hardware rarely
  changes its mind between restarts.
- **`Fans` is a category node that LHM draws with a hardware icon**, and that
  one detail silently destroyed fan monitoring for weeks. `_ICON_TYPES` maps
  `fan` → `COOLER`, so `_is_hardware()` said yes to `images_icon/fan.png` —
  which `Fans` carries, while every other category (`Temperatures`, `Controls`,
  `Clocks`) carries `transparent.png`. Every fan on the machine therefore
  attributed to a hardware called `Fans`, and this board has **two** SuperIO
  chips that each own a `Fans` child and each number their headers from `#1`.
  Result: `ITE IT87952E`'s two unpopulated headers, a constant 0 RPM, overwrote
  `ITE IT8696E`'s two chassis fans turning at 1100–1300 RPM, because `Frame.add`
  is a dict assignment and IT87952E is walked second.

  The visible symptom was a pair of critical "fan stopped while hot" pushes
  every five minutes, each resolving seconds later — and the fans were fine the
  whole time. The invisible symptom is the one that mattered: **the two rules
  named for the chassis fans were watching two headers with nothing plugged
  into them.** The alarm this project exists to raise could not have fired.

  Three lessons, in order of how much they would have saved:
  - **A hardware node's identity is its position in the tree, not its icon.**
    The node directly above a sensor is its category, always. `flatten()` now
    excludes `ancestors[-1]` from hardware candidacy.
  - **Count the elements.** 266 readings went in and 256 keys came out. Nothing
    reported the ten that vanished. `Frame.add` now records every displaced key
    and `health.collisions` reports it — which immediately surfaced a second,
    unrelated loss: the RTX 5080 exposes six sensors all named `D3D Copy`, and
    five of them have never been visible. See the entry below.
  - **Get a second witness from outside the process.** The dashboard, the API
    and the alert engine all agreed the fan read 0 RPM, because all three read
    the same already-collapsed dict. `curl`-ing `/data.json` and looking at the
    raw tree settled it in one command.

  Confirmed against this machine's own history: sessions where LHM enumerated
  only IT8696E recorded `Fan #1`/`#2` at ~1100/1250 RPM, and sessions where both
  chips appeared recorded them at 0 — the same fans, flipping with which chip
  won the key.
- **The GPU repeats a sensor name six times legitimately, and the survivor was
  the dead one.** The collision counter's first catch after the fan fix was
  seven readings per frame lost on the RTX 5080: six sensors named `D3D Copy`,
  two `D3D Video Decode`, two `D3D Video Encode`. The reflex is to call these
  redundant — they read 0.0 % at idle and nothing alerts on them — and the
  reflex is wrong twice over. Sampled once a second for 30 s: `/load/9` held a
  steady 0.1 %, `/load/10` spiked to **5.9 %**, and the four others sat at zero.
  `Frame.add` is a dict assignment, so the winner is whichever is walked last —
  `/load/13`, flat 0.0 for all 30 samples. **The same shape as the fan bug: a
  constant zero masking the instance that moves.** Two sensors is enough to make
  "they all read zero anyway" an untested assumption; the thing to do is sample
  them, not reason about them.

  The fix is an ordinal per sibling group, and the interesting part is what it
  deliberately does *not* cover — a repeated name across two parents still
  collides, because that is the fan bug and numbering it would hide it. Full
  argument in [decisions.md](decisions.md). Two smaller things fell out of the
  same dump, both harmless and both worth knowing before they mislead someone:
  **`SensorId` is not unique** — `GPU Memory` and `GPU Bus` both claim
  `/gpu-nvidia/0/load/3`, so it could not have been the discriminator even if
  it were stable — and **LHM already numbers some engines itself**
  (`D3D JPEG Decode 1`, `D3D Optical Flow Accelerator 0`), inconsistently, which
  is why the ordinal has to be derived rather than parsed out of the name.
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
  WFP exempts loopback from filtering — so `curl http://<vpn-ip>:8088` answers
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
- **`127.0.0.1:1` does not refuse on this machine, it black-holes**, so a test
  that used it as "a port nothing is listening on" spent the full `lhm_timeout`
  on every attempt. The assertion — that a zero-second wait does not retry — was
  written against elapsed time and therefore measured the timeout instead of the
  retry logic; it failed at 2.34s for the right reason and would have *passed*
  with the retry removed. Bind an ephemeral port and release it to get one that
  genuinely refuses, and assert on the attempt count, which is the thing the
  code actually decides. Timing assertions test the network stack.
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
- **`electron-builder`'s `files` is an allowlist, so a new module is absent from
  the package and nothing says so.** `pin.js` was written, unit-tested and
  required at the top of `main.js` without ever being listed. The build
  succeeded, `npm test` passed 44/44 — the tests run from the checkout, where
  the file is simply there — and only the installed app was missing it, where a
  top-level `require` throws before the first window: no window, no tray icon,
  no log an operator would find. Shipped that way in 0.7.0. Verify by listing
  the built asar or diffing an extracted copy against `electron/`; a successful
  build proves nothing, because it succeeds either way.
- **`pythonw.exe` exits 1 with no stdout, which makes it the wrong way to run a
  console-less scheduled task.** The logging handlers write to stdout during
  startup and `pythonw` has none. Measured both ways: the identical invocation
  succeeds with stdout and stderr redirected to files and fails without. Nothing
  reaches Event Viewer past the exit code, so the task reads as having run fine
  while the machine records nothing — and `python.exe` is no answer either,
  because Task Scheduler gives an interactive console app a console window that
  no setting hides and that closing kills the backend. Hence the hidden
  `cmd`-with-redirection shim in `scripts/start-backend.vbs`.
- **`powershell.exe` 5.1 reads a BOM-less UTF-8 `.ps1` as ANSI**, so the
  em-dashes in a commented script become mojibake and break the parse — with an
  error naming a line some distance from the real one, which sends you looking
  for a quoting bug that is not there. `pwsh` 7 assumes UTF-8 and parses the
  same file fine, which is what makes it confusing. Save with a BOM, or keep the
  script ASCII as `firewall.ps1` happens to be.
- **A Windows Firewall Block rule beats an Allow rule no matter how either is
  scoped**, and dismissing the "Windows Security Alert" popup writes one. There
  is no "more specific rule wins": scoping decides whether a rule *matches* a
  packet, and among matching rules the action decides, with Block winning. So
  the correct, port-scoped `PCMonitor` rule from `firewall.ps1` was silently
  useless for three days behind two rules named `python.exe` — inbound Block,
  Private, **all ports**, TCP and UDP — created by `svchost.exe` at 17:40 on
  08-11 when a popup naming a bare interpreter was cancelled. Their rule `Name`
  is the giveaway: `TCP Query User{GUID}<path>`, a shape `New-NetFirewallRule`
  never produces. `-Action Allow` cannot argue with them; they must be removed
  or disabled. Find them with
  `Get-NetFirewallRule -Direction Inbound -Action Block | Where-Object { ($_ | Get-NetFirewallApplicationFilter).Program -eq '<path>' }`.
- **Loopback is exempt from WFP filtering, so no test run from this machine can
  prove anything about the network.** This is the same "the test cannot fail"
  problem already noted for the firewall block rule, and it went on to invalidate
  a different claim: `pcmonitor.local` was recorded as "confirmed working"
  because it resolved *here*. It had never once resolved from the phone. Two
  causes, neither visible locally — inbound UDP 5353 was blocked for
  `python.exe` (the built-in `mDNS (UDP-In)` rules are scoped to `svchost.exe`
  and do not cover a Python responder), and **Chrome on Android does not resolve
  `.local` at all**. The witness for anything on the LAN path is the LAN device.
- **`Test-Path` returns true for a file, so it cannot tell you a directory
  exists.** Use `-PathType Container` or `[System.IO.Directory]::Exists()`.
  Worth pairing with the reverse habit: when a shell and an operator disagree
  about whether a path exists, suspect the tooling's view before either party's
  memory.
- **`globalThis.fetch` in the Electron main process is Node's, and Node does not
  read the Windows certificate store.** Chromium does. So the moment the backend
  moved to a mkcert certificate, `health.probe` failed with
  `UNABLE_TO_VERIFY_LEAF_SIGNATURE` while every browser window — and the phone —
  loaded the identical URL without complaint. The shell sat showing "the backend
  is not answering. Nothing is being recorded" in front of a backend that was
  recording fine. Fixed by passing `net.fetch` into `probe`, so one trust store
  answers both "can we reach it" and "load it". `NODE_EXTRA_CA_CERTS` pointed at
  `mkcert -CAROOT`'s `rootCA.pem` also works and is the right emergency patch,
  but it is per-machine configuration for what is a code-level mistake.
- **`describeError` names four error codes and falls back to `error.message`,
  which for undici is the useless string `fetch failed`.** A rejected
  certificate and plain-HTTP-to-a-TLS-port both surface as those two words, and
  telling them apart took most of an evening; the actual cause was one
  `error.cause.code` away the whole time. When a diagnostic string is the only
  thing an operator gets, do not throw away the field that distinguishes the
  cases.
- **`asar extract-file` writes into the current directory**, so verifying a
  build from inside `electron/` overwrites the source file you are checking
  against. `npx asar extract-file app.asar package.json` run there replaced the
  real manifest with the packaged one — which electron-builder strips of
  `scripts` and `devDependencies`, so `npm test`, `npm run dist` and the Electron
  version pin all vanish at once, and `git diff` is the only thing that shows it.
  Extract the whole archive to a scratch directory with `npx asar extract
  <asar> <dir>` and read it there. Note this sits directly on top of the advice
  two entries up to verify builds by extracting the asar: the practice is right,
  the obvious way of doing it is destructive.
- **Grepping an `.asar` directly gives false negatives.** `Select-String` over
  the binary reported `probeFetch` present and `net.fetch` absent from the same
  file, six lines apart. It is a JSON header followed by concatenated file
  bodies with no line structure worth the name. Extract, then search the files.
- **Do not trust an agent's shell as a witness for the operator's session.**
  Every measurement run through Claude Code's tools said Node validated the
  mkcert certificate and returned 200; the identical script run by the operator
  in their own terminal returned `UNABLE_TO_VERIFY_LEAF_SIGNATURE`. The same
  session had already shown the two disagreeing about whether a directory
  existed. Where a conclusion depends on process environment or the filesystem,
  the operator's own terminal is the only witness that counts.
- **The two log lines above an error are not evidence, they are the backdrop.**
  `ConnectionResetError: [WinError 10054]` out of `_call_connection_lost` was
  read as the LHM connection dying, because the lines immediately above it are
  always `GET http://127.0.0.1:8087/data.json "200 OK"`. They are above
  *everything*: the poll logs at INFO once a second, so it is the most recent
  line before any event that happens at all. Measured instead — 89 consecutive
  polls of LHM on a bare Proactor loop with no uvicorn in the process — one
  keep-alive connection, one local port, zero resets. A client aborting a
  request against our own server does not produce it either; that surfaces as
  `WinError 64` on the read and is handled cleanly. The traceback comes from
  CPython's unguarded `self._sock.shutdown(SHUT_RDWR)`, and is now filtered
  and counted by `proactor.py`. Silence the log line at 1 Hz before reasoning
  about what correlates with it, or turn the suspect off and watch.
- **`console.warn` in a packaged Electron app goes nowhere.** The shell had
  eight of them — the elevation warning, the taken hotkey, a refused
  navigation, a refused `start-backend`, a failed load — and every one of them
  is invisible in the only build anybody runs, because a GUI-subsystem binary
  has no console attached and Electron does not create one. They are perfectly
  visible under `npm start`, which is exactly what makes it easy to believe the
  logging works. Anything that must survive the session goes through `log.js`.
- **The compact window's caption is `PCMonitor`, not the `PCMonitor mini` that
  `windows.js` constructs it with** — the page's `document.title` overrides the
  `BrowserWindow` title as soon as it loads. So does the dashboard's. Any
  external tool that finds the window by title finds the wrong one or none;
  identify it by size (the mini is capped well under the dashboard's 1280
  default) or by HWND. A window enumerator written against the constructed title
  silently reported "no compact window" while one was on screen.
- **A minimized window reports 160x28 at -32000,-32000**, not its real size and
  not zero. A z-order enumerator that filters on zero area keeps every minimized
  window in the list and reports them as sitting in front of things. Filter on
  `IsIconic` and on the coordinate, not on the area alone.
- **A synthetic client proving "this does not happen" proves nothing about a
  browser.** Five hand-rolled reproductions of the `WinError 10054` teardown —
  clean close, TLS `close_notify` omitted, RST mid-response, RST mid-WebSocket,
  and a close timed onto uvicorn's keep-alive boundary — all came back zero.
  Pointing a real Chromium at the same backend reproduced it on the first try,
  six times a minute, because the behaviour that matters is the *pool's*: the
  browser retires idle sockets on its own schedule, which is the half a scripted
  client does not have. When a synthetic repro comes back clean, that is a fact
  about the script.
- **Chromium pools connections per origin, not per tab**, so the teardown rate
  did not halve when one of two views was closed — it stayed at exactly 6/min.
  Two windows on one backend churn one pool. Counting tabs to attribute a rate
  is a dead end; the honest isolation is to detach *every* client and confirm
  the rate goes to zero, which is what finally pinned it.
- **`clients` in `/api/health` counts WebSocket subscribers, not connections.**
  It went 2 → 1 while the connection churn stayed flat, which reads as "the
  fault is unrelated to clients" and is wrong. The WebSockets are the *stable*
  connections here — measured at minutes of life — and the churn is entirely in
  the ordinary HTTP polling beside them.
- **The constructor is not exempt from the always-on-top refusal, whatever
  `windows.js` used to say.** The comment there claimed `alwaysOnTop: true` in
  the `BrowserWindow` options is granted even under a fullscreen game, because
  the style is applied at creation rather than requested afterwards. A second
  game falsified it: the shell logged the compact window as already demoted
  within one second of launch, straight out of that constructor. The original
  measurement was probably right about the game it was taken against, which is
  the trap — "measured" is not "measured against every case", and a claim about
  what Windows will refuse is exactly the kind that varies by what is in front.
- **`setAlwaysOnTop(true, "screen-saver")` is refused to a process that does not
  hold the foreground**, so escalation is not simply "the stronger request that
  works". Measured twice in one minute against the same fullscreen Unreal title:
  granted immediately when it came from a window the operator had just clicked
  in, refused at *both* levels on the launch-time restore that shows the window
  without focusing it. Any always-on-top measurement that does not say whether
  the asking process had the foreground has not recorded the variable that
  decides it.
- **`BrowserWindow.show()` emits `show` synchronously, before the `focus()` on
  the line after it.** A handler on that event therefore runs while the process
  is still in the background — which is exactly when the escalation above is
  refused. An assert that must happen "when the window is summoned" belongs in
  the summon path after the focus call, not on the event that looks like it
  means the same thing.
