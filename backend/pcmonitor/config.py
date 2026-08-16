"""Runtime configuration.

Every value can be overridden by an environment variable prefixed ``PCMON_``
(e.g. ``PCMON_PORT=9000``) or by a ``.env`` file sitting next to the backend
package. Ports deliberately avoid 8085: something else on this network already
answers there.
"""

from __future__ import annotations

from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = BACKEND_DIR.parent
DATA_DIR = BACKEND_DIR / "data"

SourceMode = Literal["auto", "lhm", "replay", "synthetic"]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="PCMON_",
        env_file=BACKEND_DIR / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # --- server -----------------------------------------------------------
    # Binds every interface, because the phone route is the point of step 6.
    # This is only safe because of the rule enforced in __main__: a non-loopback
    # bind with no token configured falls back to loopback and says so loudly.
    # The dashboard is still reached at 127.0.0.1:8088 exactly as before.
    host: str = "0.0.0.0"
    port: int = 8088

    # How long an idle connection is held open before the server retires it.
    #
    # **Raised from uvicorn's default of 5 because that default was below the
    # page's polling interval, and the gap was expensive.** Every view polls
    # `/api/health` every 10 seconds; at a 5-second keep-alive the server
    # retired each of those connections before the next poll could reuse it, so
    # the dashboard rebuilt a connection — TLS handshake and all — six times a
    # minute, and each retirement raced the client discarding the same socket.
    # Measured against a real Chromium client: 12 racing teardowns in 120
    # seconds at 5s, and 1 at 30s. Each of those was a `WinError 10054`
    # traceback on the console — see `proactor.py`, which handles the ones that
    # remain, because the race is narrowed here rather than closed.
    #
    # The number that matters is the *relationship*: this must stay comfortably
    # above the frontend's poll interval or the churn comes straight back. It
    # costs a handful of idle sockets held for 30 seconds instead of 5, which
    # on a single-user LAN backend is nothing.
    keepalive_timeout: int = 30

    # --- authentication ---------------------------------------------------
    # One shared bearer token, entered once on the phone. No token means no LAN
    # bind (see above), so the default of None is not an unprotected default —
    # it is a loopback-only one.
    #
    # Nothing is generated automatically. A token this process invented would
    # live only in its log, so a restart would silently invalidate every phone
    # that had it, and the operator would have no copy anywhere.
    auth_token: str | None = None

    # Requests from 127.0.0.1 skip the token. They can already read LHM's own
    # unauthenticated server on 8087, so requiring one here would protect a copy
    # of data sitting open one port away — while making the desktop dashboard,
    # the Vite dev proxy and every curl in the README carry a token. Set false
    # to require it everywhere anyway.
    auth_allow_loopback: bool = True

    # --- TLS --------------------------------------------------------------
    # Unset means plain HTTP, which is what this served for its whole life and
    # what it falls back to if either half of the pair is wrong. Both must be
    # set together — see `guard_tls` in __main__ for why that is checked rather
    # than trusted.
    #
    # HTTPS is here for exactly one reason, and it is not secrecy: the token
    # already closes the data, and this never leaves the LAN. A browser only
    # offers to *install* a page as an app from a secure context, and Chrome on
    # Android will not do it over plain HTTP — so the phone gets a bookmark in a
    # browser tab instead of the standalone dashboard. mkcert issues a cert
    # carrying this machine's LAN address in its SANs, signed by a CA already
    # installed on the phone, which makes a private address a secure context
    # with no public DNS and no real certificate authority involved.
    #
    # Consequence worth stating plainly: setting these makes the port
    # HTTPS-*only*. Every `http://` URL to it stops answering at the same
    # moment, including the shell's and any existing phone bookmark.
    ssl_certfile: Path | None = None
    ssl_keyfile: Path | None = None

    # --- mDNS -------------------------------------------------------------
    # Publishes `pcmonitor.local` plus an _http._tcp service, so a phone
    # bookmark survives a DHCP lease change. Never fatal: a failure here costs
    # a hostname, and the IP address keeps working.
    mdns: bool = True
    mdns_hostname: str = "pcmonitor"
    mdns_service_name: str = "PCMonitor"
    # Pins the advertised address on a machine with several plausible ones —
    # this one has nine interfaces including Tailscale. Unset picks the address
    # the routing table would use to reach the network.
    mdns_address: str | None = None

    # Built React bundle. Serving it from this origin is not a convenience:
    # LHM sets no CORS headers, so a frontend on a second origin cannot reach
    # the data at all. The Vite dev server proxies /api and /ws here for the
    # same reason — development runs the identical topology rather than a
    # cross-origin one that production never uses.
    frontend_dist: Path = PROJECT_DIR / "frontend" / "dist"

    # --- sensor sources ---------------------------------------------------
    # "auto" prefers LHM, falls back to synthetic if it cannot be reached, so
    # the frontend can always be developed against something.
    source: SourceMode = "auto"

    lhm_url: str = "http://127.0.0.1:8087/data.json"
    lhm_timeout: float = 2.0

    # How long "auto" keeps probing LHM before giving up and falling back.
    # `auto` resolves once for the life of the process, so a probe that lands
    # in the seconds before LHM's web server is listening costs the whole
    # session — and LHM starts from a logon-triggered scheduled task, racing a
    # backend that only has to bind a port. Set to 0 to fall back immediately,
    # which is what a dev machine with no LHM installed wants.
    lhm_startup_wait: float = 30.0

    enable_nvml: bool = True

    poll_interval: float = 1.0

    # Consecutive byte-identical polls before the source is declared frozen.
    stale_polls: int = 10

    # --- recording / replay ----------------------------------------------
    record: bool = False
    record_path: Path = DATA_DIR / "capture.jsonl"

    replay_path: Path = DATA_DIR / "capture.jsonl"
    replay_speed: float = 1.0
    replay_loop: bool = True

    # --- derived sensors --------------------------------------------------
    # Exact sensor key to treat as case-inlet air, e.g.
    # "ITE IT8696E|Temperature|Temperature #1". Boards rarely label these, so
    # until the right one is identified the coolest board sensor is used.
    ambient_sensor_key: str | None = None

    # --- history ----------------------------------------------------------
    history: bool = True
    history_path: Path = DATA_DIR / "history.db"

    # Synthetic and replay frames are not recorded, whatever `history` says.
    # Their sensor *keys* deliberately match this machine's real ones, so they
    # do not land beside the real record, they land in it — and the baseline
    # drift rules take a 30-day median of that table. Set this true only to
    # populate a scratch database on purpose, with `history_path` redirected.
    history_allow_fake: bool = False

    # One commit per second. With synchronous=FULL this is a real fsync, so the
    # most a hard power loss can cost is the last second of frames.
    history_commit_interval: float = 1.0

    # Tier retention. Full resolution is deliberately short: it exists for
    # post-mortem detail around an event, not for long-term trend.
    history_retain_full_hours: float = 24
    history_retain_10s_days: float = 7
    history_retain_1m_days: float = 400

    # Frames buffered before the writer starts dropping. Only reachable if the
    # disk stalls for the whole span; drops are counted, never silent.
    history_queue_max: int = 3600

    # A hole larger than this between consecutive frames is recorded as a gap
    # event. Above the poll interval by enough that a slow poll is not an event.
    history_gap_threshold: float = 15.0

    # A sensor absent this long is dropped from the packed layout. Its old
    # frames stay readable; they reference the layout they were written under.
    history_prune_absent_hours: float = 6.0

    # Downsampling and retention pass interval.
    history_maintenance_interval: float = 60.0

    # Cap on points returned by /api/history before it strides the result.
    history_max_points: int = 5000

    # Cap on rows written by /api/export before it strides. Two orders of
    # magnitude above the chart's budget on purpose: a chart is bounded by the
    # pixels it has, a CSV is not, and 200k rows covers the full-resolution
    # tier's entire 24h retention for any sensor set.
    export_max_rows: int = 200_000

    # --- static sensor detection -----------------------------------------
    # Samples a sensor must survive unchanged before it is called a config
    # constant. 1800 = 30 minutes at the default 1 Hz. Generous on purpose:
    # the GPU idles fan-stopped, so "constant so far" is a weak signal early.
    static_detection: bool = True
    static_min_samples: int = 1800

    # --- crash detection --------------------------------------------------
    # Compares last frame against boot time and the Windows event log at
    # startup. Reads System log + WMI; needs no elevation.
    crash_detection: bool = True

    # --- alerting ---------------------------------------------------------
    alerts: bool = True

    # Rules live in their own JSON file rather than in history.db. They are
    # human-authored configuration, not telemetry, and every SQLite write in
    # this project goes through the single history writer thread — which cannot
    # answer a CRUD request synchronously. A small file with an atomic replace
    # keeps that invariant intact.
    alerts_path: Path = DATA_DIR / "alerts.json"

    # Write the starter rule set the first time the file is absent. Never
    # overwrites an existing file, so deleting a seeded rule makes it stay gone.
    alerts_seed_defaults: bool = True

    # --- dashboard layouts ------------------------------------------------
    # One document per view, for the same reason alerts live in a file: CRUD
    # needs a synchronous answer, and the single SQLite writer thread cannot
    # give one. Nothing is seeded here — an absent layout is what tells the
    # frontend to derive a starter set from the sensors this machine actually
    # reports, rather than from a hard-coded list of sensor names.
    layout_path: Path = DATA_DIR / "layouts.json"

    # --- baseline drift ---------------------------------------------------
    # Windows and the idle qualifier are deliberately global config rather than
    # per-rule fields: they describe this machine's habits, not one sensor's.
    #
    # The idle gate is what stops a gaming session poisoning the baseline. Left
    # unset, the CPU total-load sensor is discovered from the frame, so this
    # does not have to be hard-coded to one CPU's naming.
    alert_idle_sensor_key: str | None = None
    # 20%, not the 15% this started at. Measured over 308 live samples: this
    # machine's CPU total load never drops below ~7% and has a median of 14.7%,
    # so a 15% gate sits exactly on the median and throws away half the
    # baseline. 20% keeps 92.5% of samples and moves the qualifying median
    # temperature by 0.1 °C. See the README for the full distribution.
    alert_idle_max_load: float = 20.0
    # How long the load has to have *stayed* under that limit before a sample
    # counts as idle. Load drops between one poll and the next; the die takes
    # tens of seconds to follow, so an instantaneous gate collects cooling-curve
    # temperatures and calls them rest. Every false drift alert this machine has
    # raised came through that hole — see the module docstring in
    # alerts/baseline.py for the measurements. 120s is comfortably past the
    # observed settling time and still leaves ordinary idle stretches qualifying.
    alert_idle_dwell: float = 120.0
    # The recent window must reach back at least this far before it is a window
    # at all. The sample count alone is met within a minute of a cold boot, when
    # the board is still six degrees under its steady state and every derived
    # over-ambient reading is inflated by the difference.
    alert_min_recent_span: float = 1800.0

    # "Median over the last hour against the 30-day median." The baseline
    # window ends where the recent window begins, so current drift is never
    # folded into the baseline it is being compared against.
    alert_recent_window: float = 3600.0
    alert_baseline_window: float = 30 * 86400.0

    # Drift is evaluated on a timer, not per poll: recomputing a 30-day median
    # every second would be absurd, and drift that matters takes hours.
    alert_baseline_interval: float = 300.0

    # Qualifying samples each window needs before a verdict is possible. Below
    # this the rule reports "insufficient history" and does not fire — an
    # unproven baseline is not evidence of health.
    alert_baseline_min_samples: int = 30
    alert_baseline_max_points: int = 5000

    # --- process snapshot -------------------------------------------------
    alert_process_snapshot: bool = True
    alert_process_top: int = 5
    # psutil reports CPU share across an interval; the first read of a process
    # is always 0.0. This is how long the snapshot samples for.
    alert_process_cpu_interval: float = 0.5

    # --- ntfy push --------------------------------------------------------
    # No topic means no push. A default topic is not invented: on the public
    # server a guessable topic is readable by anyone who guesses it.
    alert_ntfy_url: str = "https://ntfy.sh"
    alert_ntfy_topic: str | None = None
    alert_ntfy_token: str | None = None
    alert_ntfy_timeout: float = 10.0
    alert_ntfy_retries: int = 3
    # Recovery notices go out at minimum priority so they never buzz a phone.
    alert_notify_resolve: bool = True

    # --- synthetic source -------------------------------------------------
    # Scenario the synthetic source plays out. "runaway" reproduces a slow
    # thermal climb with a fan dropping to 0 RPM, which is the failure this
    # whole project exists to catch.
    synthetic_scenario: Literal["idle", "load", "runaway"] = "load"

    @property
    def data_dir(self) -> Path:
        return DATA_DIR

    @property
    def tls(self) -> bool:
        """Whether this process is serving TLS.

        Read *after* `guard_tls` has run, which clears both fields back to None
        if the pair is unusable. Anything asking this question — the startup
        banner, the printed phone URL, the advertised mDNS service type — is
        asking what the browser will actually see, not what was configured.
        """
        return self.ssl_certfile is not None and self.ssl_keyfile is not None

    @property
    def scheme(self) -> str:
        return "https" if self.tls else "http"


settings = Settings()
