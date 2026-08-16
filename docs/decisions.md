# Decisions that matter

Why this project is built the way it is. Each entry is a decision that was made
once, for a reason, and that a plausible-looking change would quietly undo.
Split out of [CLAUDE.md](../CLAUDE.md); the files themselves are listed in
[code-map.md](code-map.md), and what has already gone wrong is in
[traps.md](traps.md).

## Backend

- **Sensor keys are `hardware | sensor_type | sensor`.** The type must be in the
  key — a CPU exposes both a temperature and a clock called "Core #1". LHM's
  numeric ids are not stable across restarts, so never key on those.
- **`hardware` must name a device, so a category node can never be it.** The
  key scheme has exactly one assumption: that `hardware` identifies the thing
  the sensor is attached to. LHM's tree puts a category between the device and
  the sensor (`… / ITE IT8696E / Fans / Fan #1`), and categories are supposed to
  be told apart from devices by their icon — but `Fans` is drawn with
  `fan.png`, the icon a real cooler gets. Classified as hardware, it made every
  fan on the machine live in one `Fans|…` namespace, and this board has two
  SuperIO chips that each own a `Fans` and each number from `#1`. Two spinning
  chassis fans were overwritten by two empty headers. `flatten()` now excludes
  the sensor's immediate parent from hardware candidacy, which is right by
  structure rather than by icon: the node above a sensor is always its category.
  Fan keys are consequently chip-qualified — `ITE IT8696E|Fan|Fan #1`.
- **A name repeated among siblings is numbered; a name repeated across parents
  is left to collide.** These look like one problem and are opposites. Two
  `Fan #1`s under two chips mean the *hardware was resolved wrongly*: the entry
  above is the fix, and numbering them would have converted the loudest
  available symptom of that bug into two tidy keys nobody would ever have
  questioned. Six sensors named `D3D Copy` under one `Load` category mean the
  RTX 5080 has six copy engines; LHM names them identically because the instance
  survives only in the `SensorId`. So `_sibling_labels()` numbers duplicates
  **only among children of the same parent node** — same device, same category,
  therefore genuinely N instances of one thing — and everything else stays a
  collision that `health.collisions` counts. This is what keeps the counter a
  bug detector instead of a formality.

  The ordinal is **position among peers, not the trailing number in the
  `SensorId`**. On this machine they agree (`D3D Copy` runs `/load/8`–`/load/13`)
  but position degrades better: the raw index counts every sensor LHM built for
  that hardware, so one added load sensor ahead of the group renumbers all six,
  whereas the ordinal moves only if the engine count moves — a property of the
  card. Keying on the id itself was never available; that is what the first
  entry in this section rules out. Verified stable across 20 consecutive polls,
  binding each ordinal to a fixed `SensorId`. **Not** verified across an LHM
  restart, which is the one way it could still bite — though if LHM's own
  enumeration order changed there, no positional scheme and no id would survive
  it either, and the six engines would be indistinguishable by anything the
  JSON offers.

  Keys are `NVIDIA GeForce RTX 5080|Load|D3D Copy #1`–`#6`, plus `#1`/`#2` for
  `D3D Video Decode` and `D3D Video Encode`. Ten new keys retire three old ones,
  so the next frame writes a **new history layout row** — by design, and old
  frames keep referencing the old one. Nothing alerted on these and nothing in
  the frontend named them, so the change costs no rule and no layout.
- **Sources split `fetch()` (raw) from `parse(raw)`.** The recorder stores raw
  payloads so replay re-runs real parsing rather than a shadow implementation.
  Keep `parse` pure.
- **NVML sources are appended last** — readings merge by key, last writer wins,
  so NVML beats LHM on GPU sensors. Intentional; LHM's Blackwell coverage lags.
- **A merge that loses a reading is counted, but only within one source.**
  `Frame.add` records any key a source overwrites for itself and the poller
  reports it as `health.collisions`; the whole fan disaster above was invisible
  because 266 readings became 256 keys and nothing said so. Cross-source
  overwrites are *not* counted — that is the NVML mechanism directly above, and
  flagging it would mean ten expected warnings a second drowning the one that
  matters. The overwrite itself is still allowed: one of the two has to win, and
  dropping the frame over it would be worse than a wrong fan reading.
- **`auto` resolves once, so the probe retries and the fallback is not
  recorded.** Resolving once is the right design — a source set that changed
  under the poller would change the sensor set mid-run — but it makes a single
  failed probe permanent for the session. LHM starts from a logon-triggered
  scheduled task and builds its whole hardware tree before it listens; the
  backend only has to bind a port. So the probe retries for
  `PCMON_LHM_STARTUP_WAIT` (30s) before falling back, and `0` is the setting for
  a machine with no LHM installed. The second half matters more: a synthetic or
  replay source is never wired to `store.record`. Their sensor keys deliberately
  *match this machine's real ones*, so recording them does not add a
  distinguishable run alongside the history, it edits the history — under the
  same keys the baseline rules take a 30-day median of. `records_history` asks
  the **sources**, never the resolved label, so a new fallback path cannot get
  itself recorded by being spelled differently. `PCMON_HISTORY_ALLOW_FAKE`
  exists for deliberately populating a scratch database and defaults to false.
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
- **The idle gate is a trailing mean over a dwell, not a per-sample test.** A
  drift rule compares rest against rest, so its filter has to select idle
  *states*. Load falls to idle between one poll and the next while the die needs
  tens of seconds to follow, so a per-sample test selects idle *instants* and
  hands the median a population of cooling-curve temperatures. That is not a
  theoretical objection: every false drift alert this machine raised came
  through it, and in the hour behind the worst of them 45 of 3582 samples passed
  the gate while the longest genuinely quiet stretch was five seconds. A sample
  now qualifies only when the mean load over the preceding `alert_idle_dwell`
  seconds is under the limit.
- **The mean, and emphatically not every sample in the window.** Requiring each
  sample to be under the limit is the stricter-sounding rule and it silently
  disables the alarm: this machine's load median is 14.7% against a 20% gate, so
  it crosses the limit on background noise every few seconds and the real
  history holds no qualifying 120-second stretch in a whole day of idle.
  Measured on the recorded past — the all-samples rule returned a verdict at 2
  of 23 points where a full window existed, against 14 for the mean. Average
  load is also the physically honest qualifier, because what the target sensor
  integrates is average power; a one-second blip to 60% deposits no heat worth
  measuring.
- **A count of samples is not a window; the recent window must also span.**
  `alert_baseline_min_samples` is reached within a minute of a cold boot, when
  the board — the reference every derived over-ambient sensor subtracts — is
  still six degrees under its steady state while the die is at temperature in
  seconds. Two false alerts fired five and a half minutes after a restart on
  exactly that. `alert_min_recent_span` refuses to answer until the recorded
  history reaches back far enough, which is a refusal and not a verdict.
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
- **A gate threshold must sit clear of where its sensor idles.** Gates carry no
  hysteresis and no dwell — deliberately, because they answer a question about
  the present, not a sustained one — so a gate inside the idle band opens and
  shuts every few seconds. Each opening resolves whatever the rule has active,
  and each resolve is a push. The shipped fan rules gate on the CPU above
  **70 °C**, not 60: this CPU idles at 59–61, and at 60 the pair of fan rules
  produced a critical alert and a resolution every re-arm period, forever. The
  hysteresis on the *rule* cannot help, because the gate is evaluated before the
  target is even read.
- **TLS is opt-in, and it is not here for secrecy.** The token closed the data
  long before a certificate was an option, and nothing here leaves the LAN. The
  one thing HTTPS buys is a **secure context**, which is what a browser requires
  before it will offer to *install* a page as a standalone app — Chrome on
  Android refuses over plain HTTP, leaving a home-screen shortcut that opens in
  a browser tab. `PCMON_SSL_CERTFILE` and `PCMON_SSL_KEYFILE` are unset by
  default because that is what a fresh clone should serve, and because setting
  them makes the port HTTPS-*only*: it is a cutover, and every `http://` URL to
  it — the shell's, the phone's bookmark — stops answering at the same instant.
  Serving both would need a reverse proxy in front of one backend, never a
  second instance, which would put two recorders on one `history.db`.
- **`guard_tls` falls back to plain HTTP rather than refusing to start**, for
  the same reason `guard_bind` falls back to loopback: this process exists to be
  running and recording when something goes wrong, so a wrong path in a `.env`
  file must not be what stops it. It is loud about it and names which half it
  could not use. The failure it exists to prevent is the quiet one — a process
  that starts HTTP while the operator believes it is HTTPS leaves every bookmark
  timing out, which from a phone is indistinguishable from a dead backend and
  sends you to inspect the machine rather than the two paths that are wrong. The
  same reasoning puts the check *before* `--new-token` prints a URL, and makes
  `settings.scheme` the single source for every printed URL and for the mDNS
  service type: a record advertising `_http._tcp` for a TLS-only port is a
  routing instruction that is wrong, and it outlives the mistake by its TTL.
- **The server's keep-alive timeout must stay above the frontend's poll
  interval.** Uvicorn defaults `timeout_keep_alive` to 5 seconds; every view
  polls `/api/health` every 10. The server therefore retired each of those
  connections before the next poll could reuse it, so the dashboard rebuilt a
  connection — full TLS handshake included — six times a minute, and each
  retirement raced the browser discarding the same socket from its own pool.
  That race is where the `WinError 10054` console noise came from. Measured
  against a real Chromium client on a disposable backend: **12 racing teardowns
  in 120 seconds at 5s, 1 at 30s, and 0 with no page attached**.
  `PCMON_KEEPALIVE_TIMEOUT` is 30. The number is not the point — the
  *relationship* is, and a future poll interval that creeps past it brings the
  churn straight back, which is what the assertion in `test_proactor.py` is for.
- **One asyncio traceback is swallowed on purpose, counted, and reported once.**
  CPython's Proactor transport calls `self._sock.shutdown(SHUT_RDWR)` unguarded
  in the `finally` of `_call_connection_lost`; when the peer has already reset
  the socket, that raises `WinError 10054` out of the callback and asyncio
  prints the whole traceback at ERROR. It arrives after `connection_lost` has
  been delivered, so nothing is lost to it — the cost is a socket closed at
  garbage-collection time instead of immediately, because the raise skips the
  `close()` under it and `Server._clients` is a `WeakSet`. Left alone it prints
  every few seconds, and a console that cries wolf on a schedule is worse than a
  quiet one: it teaches the eye to skip the exact place a real fault appears.
  Raising the `asyncio` logger's level would take the real failures with it, so
  the filter is narrow instead — that callback, an `OSError`, nothing else, with
  every unrecognised context passed to the handler that was already installed.
  The first occurrence is logged with the transport and peer, because *which*
  socket does this is a fact nothing else in the process can answer, and the
  running total is on `/api/health` so "is it still happening" stays askable.
  See `proactor.py`, which carries the measurements that rule out LHM.

## Frontend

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

## Shell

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
- **The shell keeps a log file, because a packaged Electron app has no console.**
  Every warning this process could produce went to `console.warn`, which in the
  GUI-subsystem binary that is the only build anybody runs has no reader at all.
  That was survivable while the warnings were about startup — a taken hotkey and
  an elevated process are both visible in the app anyway — and stopped being
  survivable when the compact window began losing always-on-top intermittently,
  because the loudest symptom of that fault was being written to nothing.
  Catching it then depended on an operator having a PowerShell script running at
  the right minute, which is not a diagnostic, it is a coin flip. `log.js`
  appends to `userData/shell.log`, rolls once past 512 KB, and cannot throw —
  the rule that closing this app must never silence an alert applies to its
  logger first.
- **`track()` is separate from `settle()` in the pin keeper, and the split is
  the same kind as `plan`/`settle`.** `settle` answers "have the windows and the
  tray been told the truth", which changes when the compact window merely opens
  or closes. `track` answers "did the thing nothing else can see just happen",
  which is only ever a demotion and its outcome. One flag serving both would
  have one of them answering the other's question.
- **An incident is two lines, not one every five seconds.** A two-minute
  demotion is 24 ticks; 24 lines saying the window is still not floating would
  bury the two facts that matter in a transcript of the polling. So: the loss is
  stated once, the refusals are counted in silence, and the recovery reports how
  long it took and how many re-asserts were turned down — which is what turns
  "it comes back after a minute or two" into a number. A loss with no recovery
  line after it is a window that never came back, and reads as one.
- **What the log cannot see is itself evidence.** Nothing in this process can
  read the z-order, so a compact window that keeps `WS_EX_TOPMOST` and is merely
  *below* another topmost window — a Discord overlay, a game's — produces no
  line at all. That is not a gap: an occurrence with a `LOST` line and an
  occurrence with an empty log are the two competing explanations, and they want
  different fixes (`applyAlwaysOnTop`'s escalation for the first, `moveTop()`
  for the second). The absence discriminates.
- **What decides an always-on-top request under a fullscreen game is the
  foreground, not the level.** This was measured twice in one minute against the
  same Unreal title, and the two results are what the design now rests on:

  - An **explicit pin press**, arriving by IPC from a window the operator had
    just clicked in: `floating` refused, `screen-saver` **granted immediately**.
    The window had by then been demoted for 245 seconds across **51 consecutive
    refused polite re-asserts**, because a tick may only ever ask at `floating`.
  - A **launch-time restore**, which shows the window without focusing it:
    refused at **both** levels. A process that does not hold the foreground is
    turned down at `screen-saver` too.

  So escalation is not a stronger request that wins, it is a request that only
  lands from the foreground. `main.js`'s `summonMini` therefore runs *after*
  `focus()` and only from paths that focus — and never from the `show` event,
  which fires inside `show()` and so asks from the background. That ordering is
  the whole mechanism and is trivially easy to undo by moving one line.
- **A tick may never escalate, and a restore may not either.** The reservation
  in `pin.js` is against a *timer* asking for `screen-saver` — a readout putting
  itself over somebody's fullscreen game every five seconds forever — and it
  stands. The restore is excluded for a different and harder reason: the only
  way to win it would be to take the foreground from a fullscreen game at logon
  to put a readout in front of it, which can minimise the game and is worse than
  the problem being solved. So a restore stays polite and comes back when the
  game lets go. What changed is that it is no longer *silent*: the `LOST` line
  and its eventual `REGAINED` say how long it took and how many asks were
  refused. The decision lives in `pin.planOnShow` rather than in `main.js` so a
  plain Node test can hold both halves — that a summon escalates, and that a
  tick still cannot.
- **Escalation only ever runs from a demoted state**, in `planOnShow` for the
  same reason `plan()` refuses it: an explicit pin press can have left the
  window at `screen-saver`, that reads as floating, and asking again at
  `floating` would demote it — and because *that* request is granted,
  `isAlwaysOnTop()` stays true and nothing anywhere would report the loss.
