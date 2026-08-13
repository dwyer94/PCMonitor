# After step 9

All nine steps in the brief's build order are done. This file replaces the
per-step handoffs: there is no step 10, and what is left is not code.

---

## What is left, and who it belongs to

Everything below is in [TODO.txt](TODO.txt) as one line each. This is the
detail behind those lines.

### 1. The operator's backend is not running (check this first)

At the time step 9 finished, `backend/data/history.db` had not been written to
since **2026-08-12 22:11**, and nothing was listening on 8088. LHM was up on
8087. A day of history is simply missing, and a project whose third job is "an
unexplained shutdown leaves evidence" is not doing that job while it is off.

Start it:

```bash
cd backend && .venv/Scripts/python.exe -m pcmonitor
```

That is also the first two TODO lines: **LHM should start with Windows**, and
**the backend should start with Windows**. Neither should run elevated except
LHM, which must (see [docs/traps.md](docs/traps.md) — without elevation it silently
omits CPU temperatures and fan tachometers, which is most of what the strip
chart and half the alert rules are built on). The intended shape is a scheduled
task per service rather than a Startup-folder shortcut, because the LHM one has
to carry "run with highest privileges" and the backend one must not.

### 2. Run the installer once, and check the login item

`electron/dist/PCMonitor-Setup-0.7.0.exe` is built and its `asInvoker` manifest
is verified, but nobody has run it. The **login item is the one part of the
shell never exercised**, because it is deliberately refused while unpackaged.

After installing, the check is: tray menu → *Launch at login* is no longer
greyed out, and toggling it creates a login entry pointing at the installed exe
rather than at `electron.exe`.

**If anything under `electron/` changes, bump `version` in
`electron/package.json`.** The titlebar's `app.getVersion()` is the only signal
that a rebuild reached the installed copy.

### 3. Git, and the secret that must not go into it

Not a repository yet. `.gitignore` was checked in step 9 and already covers the
things that matter:

- **`backend/.env` holds `PCMON_AUTH_TOKEN`** and is ignored by the `.env` line,
  which matches at any depth. `backend/data/` is ignored too — `history.db` is
  ~10 MB and grows ~95 MB/day, and `alerts.json` and `layouts.json` are machine
  state rather than source.
- `--new-token` deliberately prints a token rather than storing one, so there is
  no second copy to leak. Keep it that way.

One line **was** wrong and is now fixed, because it would have failed silently:
`build/` excluded `electron/build/icon.png`, which is *source* — electron-builder
mints the `.ico` from it and `buildResources` is not packed, which is exactly why
it is named in the `files` allowlist. A fresh clone would have built a shell with
no tray icon, and no negation could have rescued it, because git cannot
re-include a file whose parent directory is excluded. Build output is `dist/`,
which is covered separately. Run `git status` after `git init` and read the
untracked list once before the first `git add`.

That check has since been made and acted on. `scripts/firewall.ps1` names no
addresses; `README.md` quoted this machine's LAN address and its NordLynx
address in the step-6 proof and firewall sections, and both now read `<lan-ip>`
and `<vpn-ip>`. Neither was a secret on a home LAN — 192.168.1.x is the most
common consumer default there is — so this was decided on the grounds that the
octets were never what those passages were about: every one of them makes the
point "from the LAN address, i.e. *not* through the loopback exemption", which
the placeholder states outright and a dotted quad only implies.

Two deliberate exceptions. `backend/tests/test_auth.py` keeps literal
addresses, because `is_loopback` and `same_origin` parse them and a placeholder
is not an IP — they were changed to that file's existing generic fixture
(`192.168.1.50`) instead, so nothing there is this machine. And the firewall
section keeps `10.5.0.0/16` inside the `New-NetFirewallRule` commands: that is
NordLynx's standard range rather than anything about this host, and it is a
command meant to be pasted, which a placeholder would break.

---

## Open questions the brief left, still open

These are in the brief under *Open decisions* and none of them blocks anything:

- **Which of `Temperature #1`–`#5` is inlet air**, VRM and chipset. They are
  unlabeled by the board. Resolve empirically under sustained load, then set
  `PCMON_AMBIENT_SENSOR_KEY`. All five are on the strip chart now, which is
  actually a reasonable way to tell them apart: put the machine under load and
  watch which trace moves first and which barely moves.
- **Whether a future AIO's pump RPM and coolant temp get a dedicated panel.**
  Still leaning no — ride the generic derived-sensor mechanism. Note that pump
  RPM would land on the strip chart automatically, since it is a Fan.
- **Whether GPU die hotspot appears in a later driver or LHM release.** The RTX
  5080 has none on 596.49. Do not substitute memory junction; it is a different
  sensor with a wider healthy range and substituting it silently invalidates the
  >20 °C pad-degradation rule.

---

## If you are picking this up cold

Read [CLAUDE.md](CLAUDE.md), then [hw-dashboard-brief.md](hw-dashboard-brief.md).
The two things that will save the most time:

- **[docs/traps.md](docs/traps.md) is not boilerplate.** Every entry cost a
  session or most of one. The elevation check that passed whatever was true, the
  always-on-top refusal that only happens under a fullscreen game, and the
  separator that rendered as a space are the three that were hardest to see.
- **Verify against real hardware, on a copy.** `VACUUM INTO` a snapshot of
  `data/history.db` into a scratch directory, then run a second backend on 8089
  with `PCMON_HISTORY_PATH`, `PCMON_ALERTS_PATH` and `PCMON_LAYOUT_PATH` pointed
  at it. `npm run build` and that instance serves the real bundle against real
  history with the recording process untouched. Never point a synthetic or
  replay run at the real database — the `runaway` scenario writes 97 °C samples
  and the drift rules compare against a 30-day median of that same table.

Tests, all of which run without a framework:

```bash
cd frontend && npm test
```

```bash
cd backend && .venv/Scripts/python.exe tests/test_storage.py
```

82/82 frontend and 138/138 backend as of the end of step 9.
