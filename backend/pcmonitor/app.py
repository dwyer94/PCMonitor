"""FastAPI application.

Serves the API, the WebSocket and (later) the built React app from a single
origin. That last part is not a convenience: LHM sets no CORS headers, so a
browser app on a different origin cannot read `/data.json` at all. Everything
goes through here.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, model_validator

from .alerts import (
    AlertEngine,
    Comparison,
    Condition,
    NtfyNotifier,
    Rule,
    RuleKind,
    RuleStore,
    Severity,
    new_rule_id,
)
from .auth import WS_UNAUTHORIZED, TokenAuth, same_origin
from .config import settings
from .export import events_filename, filename_for, iter_csv, iter_events_csv
from .mdns import MDNSAdvertiser
from .hub import Hub, Subscriber, snapshot_message
from .layout import (
    DEFAULT_COLUMNS,
    DEFAULT_ROW_HEIGHT,
    MAX_COLUMNS,
    MAX_ROWS,
    MAX_TILES,
    Layout,
    LayoutStore,
    Thresholds,
    Tile,
    valid_name,
)
from .models import Frame
from .poller import Poller
from .proactor import install as install_teardown_filter
from .recorder import Recorder
from .sources.base import Source
from .sources.lhm import LHMSource
from .sources.nvml import NVMLSource
from .sources.replay import ReplaySource
from .sources.synthetic import SyntheticSource
from .statics import StaticRegistry
from .storage import HistoryStore, build_tiers

log = logging.getLogger("pcmonitor.app")

STATIC_DIR = Path(__file__).resolve().parent / "static"
FRONTEND_DIR = settings.frontend_dist

#: Built files that have to be served from the site root rather than from
#: /assets, because something other than our own markup asks for them there:
#: the manifest is referenced by path, and Safari fetches `apple-touch-icon.png`
#: from the root on its own. Kept as an exact-match tuple so the SPA fallback
#: can serve them without ever joining an arbitrary path onto a directory.
ROOT_ASSETS = (
    "manifest.webmanifest",
    "icon.svg",
    "icon-192.png",
    "icon-512.png",
    "apple-touch-icon.png",
)


async def _lhm_reachable(wait: float = 0.0, retry_interval: float = 1.0) -> bool:
    """Probe LHM, retrying for up to `wait` seconds before answering False.

    The retry is not politeness about a slow service. `auto` resolves **once**,
    at startup, for the life of the process — so a single probe that lands in
    the seconds before LHM's web server is listening does not cost one poll, it
    costs the whole session, and the fallback then records synthetic frames
    under this machine's real sensor keys. LHM is launched by a logon-triggered
    scheduled task and has to build its whole hardware tree before it listens;
    the backend only has to bind a port. Without this the backend usually wins.
    """
    probe = LHMSource(settings.lhm_url, timeout=settings.lhm_timeout)
    await probe.open()
    deadline = time.monotonic() + max(wait, 0.0)
    attempt = 0
    try:
        while True:
            attempt += 1
            try:
                await probe.fetch()
            except Exception:  # noqa: BLE001
                if time.monotonic() >= deadline:
                    return False
                if attempt == 1:
                    log.info(
                        "Libre Hardware Monitor is not listening at %s yet - "
                        "retrying for up to %.0fs before falling back",
                        settings.lhm_url,
                        wait,
                    )
                await asyncio.sleep(retry_interval)
            else:
                if attempt > 1:
                    log.info(
                        "Libre Hardware Monitor answered after %.1fs",
                        wait - max(deadline - time.monotonic(), 0.0),
                    )
                return True
    finally:
        await probe.close()


async def build_sources() -> tuple[list[Source], str]:
    """Choose the source set, honouring PCMON_SOURCE.

    "auto" prefers the real thing and falls back to synthetic, so the stack
    always starts even before Libre Hardware Monitor is installed.
    """
    mode = settings.source

    if mode == "replay":
        return [ReplaySource(settings.replay_path, settings.replay_speed, settings.replay_loop)], "replay"

    if mode == "synthetic":
        return [SyntheticSource(settings.synthetic_scenario)], "synthetic"

    sources: list[Source] = []
    resolved = mode

    if mode == "lhm":
        sources.append(LHMSource(settings.lhm_url, settings.lhm_timeout))
    else:  # auto
        if await _lhm_reachable(settings.lhm_startup_wait):
            sources.append(LHMSource(settings.lhm_url, settings.lhm_timeout))
            resolved = "lhm"
        else:
            log.warning(
                "Libre Hardware Monitor not reachable at %s - falling back to the "
                "synthetic source. Install LHM, enable Options > Remote Web Server, "
                "set the port to %s, and run it as Administrator.",
                settings.lhm_url,
                settings.lhm_url.rsplit(":", 1)[-1].split("/")[0],
            )
            sources.append(SyntheticSource(settings.synthetic_scenario))
            resolved = "synthetic (LHM unreachable)"

    # NVML is appended last on purpose. Readings are merged by sensor key and
    # the last writer wins, so where LHM and NVML both report a GPU sensor
    # (core temperature, clocks, package power) NVML's value is the one kept.
    # That is the intended precedence: LHM's Blackwell coverage lags, and NVML
    # is the same source nvidia-smi reads.
    if settings.enable_nvml:
        sources.append(NVMLSource())

    return sources, resolved


def records_history(sources: list[Source]) -> bool:
    """Whether this source set is allowed to write to the history database.

    Synthetic and replay frames carry *this machine's real sensor keys* — the
    synthetic source says so in its own docstring, because switching to the
    real source was not meant to be a rename exercise. The consequence is that
    recording them does not add a distinguishable run alongside the record, it
    edits the record, and the baseline drift rules take a 30-day median of that
    same table. A convincing forgery of a healthy machine is the one thing this
    project must never write down.

    The *sources* are asked rather than the resolved label, so a new fallback
    path cannot get itself recorded by being spelled differently.
    """
    if any(isinstance(s, (SyntheticSource, ReplaySource)) for s in sources):
        return settings.history_allow_fake
    return True


# ---------------------------------------------------------------------------
# alert rule API models
#
# Pydantic lives here and only here, at the boundary. The engine evaluates
# slotted dataclasses on the hot path; this validates what a human typed.
# ---------------------------------------------------------------------------

class ConditionModel(BaseModel):
    sensor_key: str = Field(min_length=1)
    comparison: Comparison = Comparison.ABOVE
    value: float = 0.0
    tolerance: float = Field(default=0.0, ge=0.0)

    def to_condition(self) -> Condition:
        return Condition(
            sensor_key=self.sensor_key,
            comparison=self.comparison,
            value=self.value,
            tolerance=self.tolerance,
        )


class RuleModel(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    sensor_key: str = Field(min_length=1)
    kind: RuleKind = RuleKind.THRESHOLD
    comparison: Comparison = Comparison.ABOVE
    enabled: bool = True
    severity: Severity = Severity.WARNING

    threshold: float = 0.0
    tolerance: float = Field(default=0.0, ge=0.0)
    for_seconds: float = Field(default=10.0, ge=0.0, le=86400.0)

    delta: float = Field(default=8.0)
    statistic: Literal["median", "mean"] = "median"
    require_idle: bool = True

    hysteresis: float = Field(default=1.0, ge=0.0)
    rearm_seconds: float = Field(default=300.0, ge=0.0, le=30 * 86400.0)
    when: list[ConditionModel] = Field(default_factory=list)
    notify: bool = True

    @model_validator(mode="after")
    def _check_kind(self) -> "RuleModel":
        if self.kind is RuleKind.BASELINE:
            if self.comparison is Comparison.EQUALS:
                raise ValueError("a baseline rule drifts above or below; 'equals' is meaningless")
            if self.delta <= 0:
                raise ValueError("a baseline rule needs a positive delta")
            if self.hysteresis >= self.delta:
                raise ValueError("hysteresis must be smaller than delta, or the rule can never clear")
        return self

    def to_rule(self, rule_id: str, created_ts: float | None = None) -> Rule:
        rule = Rule(
            id=rule_id,
            name=self.name,
            kind=self.kind,
            sensor_key=self.sensor_key,
            comparison=self.comparison,
            enabled=self.enabled,
            severity=self.severity,
            threshold=self.threshold,
            tolerance=self.tolerance,
            for_seconds=self.for_seconds,
            delta=self.delta,
            statistic=self.statistic,
            require_idle=self.require_idle,
            hysteresis=self.hysteresis,
            rearm_seconds=self.rearm_seconds,
            when=[c.to_condition() for c in self.when],
            notify=self.notify,
        )
        if created_ts is not None:
            rule.created_ts = created_ts
        return rule


# ---------------------------------------------------------------------------
# layout API models
#
# The layout name comes from the path and never from the body, so there is no
# question of which one wins when they disagree.
#
# Validation here is strict where `Layout.from_dict` clamps, and the asymmetry
# is deliberate: the file is documented as hand-editable and one silly width
# there should cost that tile its width rather than the whole dashboard, but a
# rectangle arriving over HTTP was generated by the grid code and an
# out-of-bounds one is a bug worth hearing about rather than quietly rounding
# off.
# ---------------------------------------------------------------------------

class ThresholdsModel(BaseModel):
    warm: float | None = None
    critical: float | None = None


class TileModel(BaseModel):
    key: str = Field(min_length=1, max_length=400)
    mode: Literal["readout", "sparkline"] = "readout"
    x: int = Field(default=0, ge=0, lt=MAX_COLUMNS)
    y: int = Field(default=0, ge=0, lt=MAX_ROWS)
    w: int = Field(default=3, ge=1, le=MAX_COLUMNS)
    h: int = Field(default=4, ge=1, le=MAX_ROWS)
    #: null means "use this sensor type's default limits"; an object with both
    #: fields null means the operator turned colour off on this tile. The two
    #: are not the same and are not collapsed anywhere.
    thresholds: ThresholdsModel | None = None

    def to_tile(self) -> Tile:
        return Tile(
            key=self.key,
            mode=self.mode,
            x=self.x,
            y=self.y,
            w=self.w,
            h=self.h,
            thresholds=(
                None
                if self.thresholds is None
                else Thresholds(warm=self.thresholds.warm, critical=self.thresholds.critical)
            ),
        )


class LayoutModel(BaseModel):
    columns: int = Field(default=DEFAULT_COLUMNS, ge=1, le=MAX_COLUMNS)
    row_height: int = Field(default=DEFAULT_ROW_HEIGHT, ge=8, le=400)
    window_seconds: float = Field(default=900.0, gt=0.0, le=30 * 86400.0)
    interval: float = Field(default=1.0, ge=0.1, le=60.0)
    tiles: list[TileModel] = Field(default_factory=list, max_length=MAX_TILES)

    @model_validator(mode="after")
    def _check_geometry(self) -> "LayoutModel":
        seen: set[str] = set()
        for tile in self.tiles:
            if tile.key in seen:
                raise ValueError(f"two tiles share the sensor key {tile.key!r}")
            seen.add(tile.key)
            if tile.x + tile.w > self.columns:
                raise ValueError(
                    f"tile {tile.key!r} runs from column {tile.x} for {tile.w}, "
                    f"past the {self.columns}-column grid"
                )
        # Overlap is deliberately *not* checked. Resolving it is the client's
        # packing algorithm, and duplicating that here would mean two
        # implementations of the same rules disagreeing at the worst moment.
        # An overlap is a rendering artefact, not a corrupt document.
        return self

    def to_layout(self, name: str) -> Layout:
        return Layout(
            name=name,
            tiles=[t.to_tile() for t in self.tiles],
            columns=self.columns,
            row_height=self.row_height,
            window_seconds=self.window_seconds,
            interval=self.interval,
        )


def create_app() -> FastAPI:
    app = FastAPI(title="PCMonitor", version="0.4.0")
    hub = Hub()
    auth = TokenAuth(settings.auth_token, allow_loopback=settings.auth_allow_loopback)
    # Not advertised when this process is bound to loopback, even with
    # PCMON_MDNS on. The record maps `pcmonitor.local` to this machine's LAN
    # address, and publishing that while nothing listens there is a name that
    # resolves and then hangs — the network-level version of a dashboard that
    # looks live and is not. A backend that fell back to loopback for want of a
    # token would otherwise announce itself as reachable.
    on_lan = settings.host not in ("127.0.0.1", "localhost", "::1")
    mdns = MDNSAdvertiser(
        settings.mdns_hostname,
        settings.port,
        enabled=settings.mdns and on_lan,
        address=settings.mdns_address,
        service_name=settings.mdns_service_name,
        tls=settings.tls,
    )
    state: dict[str, Any] = {
        "poller": None,
        "resolved_source": None,
        "store": None,
        "engine": None,
        "rules": None,
        "layouts": None,
        "teardown_noise": None,
    }

    @contextlib.asynccontextmanager
    async def lifespan(_: FastAPI):
        # First, before anything opens a socket. Narrows asyncio's exception
        # handler to hide one specific Windows teardown traceback that means
        # nothing and drowns out the ones that do — see proactor.py, which
        # carries the measurement and the argument.
        noise, restore_handler = install_teardown_filter(asyncio.get_running_loop())
        state["teardown_noise"] = noise

        sources, resolved = await build_sources()
        recorder = Recorder(settings.record_path, settings.record)
        store = HistoryStore(
            settings.history_path,
            enabled=settings.history,
            commit_interval=settings.history_commit_interval,
            tiers=build_tiers(
                settings.history_retain_full_hours,
                settings.history_retain_10s_days,
                settings.history_retain_1m_days,
            ),
            statics=StaticRegistry(
                min_samples=settings.static_min_samples,
                enabled=settings.static_detection,
            ),
            queue_max=settings.history_queue_max,
            gap_threshold=settings.history_gap_threshold,
            prune_absent_hours=settings.history_prune_absent_hours,
            maintenance_interval=settings.history_maintenance_interval,
            crash_detection=settings.crash_detection,
        )
        store.open()
        hub.static_keys = lambda: store.statics.static_keys

        rules = RuleStore(settings.alerts_path, seed_defaults=settings.alerts_seed_defaults)
        rules.load()

        # Nothing seeded, on purpose: an absent layout is the signal the client
        # needs to derive a starter dashboard from this machine's real sensors.
        layouts = LayoutStore(settings.layout_path)
        layouts.load()
        state["layouts"] = layouts

        nvml_source = next((s for s in sources if isinstance(s, NVMLSource)), None)
        engine = AlertEngine(
            rules,
            store=store,
            hub=hub,
            notifier=NtfyNotifier(
                url=settings.alert_ntfy_url,
                topic=settings.alert_ntfy_topic,
                token=settings.alert_ntfy_token,
                timeout=settings.alert_ntfy_timeout,
                retries=settings.alert_ntfy_retries,
            ),
            enabled=settings.alerts,
            idle_sensor_key=settings.alert_idle_sensor_key,
            idle_max_load=settings.alert_idle_max_load,
            idle_dwell=settings.alert_idle_dwell,
            min_recent_span=settings.alert_min_recent_span,
            recent_window=settings.alert_recent_window,
            baseline_window=settings.alert_baseline_window,
            baseline_interval=settings.alert_baseline_interval,
            baseline_min_samples=settings.alert_baseline_min_samples,
            baseline_max_points=settings.alert_baseline_max_points,
            process_snapshot=settings.alert_process_snapshot,
            process_top=settings.alert_process_top,
            process_cpu_interval=settings.alert_process_cpu_interval,
            notify_resolve=settings.alert_notify_resolve,
            # Per-process GPU usage needs a device handle, which no Reading can
            # carry, so the snapshot borrows NVML's.
            nvml_handles=(lambda: nvml_source.handles if nvml_source else []),
        )

        poller = Poller(
            sources,
            interval=settings.poll_interval,
            stale_polls=settings.stale_polls,
            recorder=recorder,
        )
        poller.add_listener(hub.publish)
        # Appended after the hub so a slow disk can never delay the live
        # stream. `record` only enqueues; the writer thread does the work.
        #
        # Not appended at all for a fabricated source — see records_history.
        recording = records_history(sources)
        if recording:
            poller.add_listener(store.record)
        else:
            log.warning(
                "%s source: history recording is OFF. Set PCMON_HISTORY_ALLOW_FAKE=true "
                "with PCMON_HISTORY_PATH pointed somewhere disposable to override.",
                resolved,
            )
        # Last: rule evaluation is cheap, but the live stream and the history
        # record both matter more than an alert being a frame late.
        poller.add_listener(engine.on_frame)
        await engine.start()
        await poller.start()
        state["poller"] = poller
        state["resolved_source"] = resolved
        state["store"] = store
        state["engine"] = engine
        state["rules"] = rules
        log.info("polling %s every %.2fs", resolved, settings.poll_interval)
        if settings.history and recording:
            log.info("history -> %s", settings.history_path)

        # Off the event loop: zeroconf opens sockets and waits on the network,
        # and a slow responder must not delay the first poll. Failures are
        # logged inside and never raised — see mdns.py.
        await asyncio.to_thread(mdns.start)
        if auth.required:
            log.info(
                "token auth is on (loopback %s)",
                "exempt" if auth.allow_loopback else "included",
            )
        else:
            log.info("token auth is off - no PCMON_AUTH_TOKEN set")

        try:
            yield
        finally:
            await asyncio.to_thread(mdns.stop)
            await poller.stop()
            # Engine after the poller, so a rule that fires on the last frame
            # still gets its event queued before the writer is told to stop.
            await engine.stop()
            await asyncio.to_thread(store.close)
            # Last, so anything that goes wrong in the shutdown above is still
            # reported through the narrowed handler rather than the raw one.
            if noise.count:
                log.info(
                    "swallowed %d Windows socket-teardown error(s) this run (%s)",
                    noise.count,
                    noise.first,
                )
            restore_handler()

    app.router.lifespan_context = lifespan

    # --- authentication ---------------------------------------------------
    #
    # A middleware rather than a dependency on each route, because the failure
    # mode of the dependency version is an endpoint added later that forgets
    # it — and an unprotected endpoint is not something anyone notices, unlike
    # a protected one that should not be. Everything under /api is closed
    # except /api/auth; the built bundle is open, because it is the page on
    # which the token gets typed. See auth.py for the whole argument.
    @app.middleware("http")
    async def require_token(request: Request, call_next):  # type: ignore[no-untyped-def]
        if not auth.allows(request.scope):
            return JSONResponse(
                status_code=401,
                content={
                    "detail": (
                        "this backend requires a token: send Authorization: Bearer <token>, "
                        "or open /m and enter it once"
                    )
                },
                headers={"WWW-Authenticate": 'Bearer realm="pcmonitor"'},
            )
        return await call_next(request)

    @app.get("/api/auth")
    async def auth_status(request: Request) -> dict[str, Any]:
        """Whether a token is needed, and whether this request has a good one.

        Exempt from the check it reports on, which is the only way it can be
        useful: a client with a wrong token needs to be told that in those
        words rather than by a 401 it cannot distinguish from every other 401.
        The answer carries no secret — it says a token is required, never what
        it is — and a wrong token gets `authenticated: false` and nothing else.
        """
        return auth.status(request.scope)

    def require_store() -> HistoryStore:
        store: HistoryStore | None = state.get("store")
        if store is None or not store.enabled:
            raise HTTPException(status_code=503, detail="history storage is disabled")
        return store

    def require_frame() -> tuple[Poller, Frame]:
        poller: Poller | None = state.get("poller")
        if poller is None or poller.latest is None:
            raise HTTPException(status_code=503, detail="no sample collected yet")
        return poller, poller.latest

    def require_rules() -> RuleStore:
        rules: RuleStore | None = state.get("rules")
        if rules is None:
            raise HTTPException(status_code=503, detail="alerting is not running")
        return rules

    def rule_response(rule: Rule) -> dict[str, Any]:
        """A rule, its live state, and anything questionable about it.

        The checks are warnings rather than rejections on purpose. A sensor can
        be legitimately absent right now — LHM drops one for a poll or two — and
        static classification is provisional and reverts the moment a sensor
        moves. Refusing to save a rule on either basis would be refusing on
        evidence that may not survive the next minute.
        """
        engine: AlertEngine | None = state.get("engine")
        store: HistoryStore | None = state.get("store")
        poller: Poller | None = state.get("poller")
        frame = poller.latest if poller else None
        static_keys = store.statics.static_keys if store else frozenset()

        data = rule.to_dict()
        data["state"] = engine.state_for(rule.id) if engine else None
        data["sensor_reporting"] = bool(frame and rule.sensor_key in frame.readings)
        data["sensor_static"] = rule.sensor_key in static_keys

        warnings: list[str] = []
        if frame is not None and not data["sensor_reporting"]:
            warnings.append(f"no sensor is currently reporting under {rule.sensor_key!r}")
        if data["sensor_static"]:
            if rule.kind is RuleKind.BASELINE:
                warnings.append(
                    "sensor is classified static, so it is excluded from history and "
                    "drift cannot be measured until it moves again"
                )
            else:
                warnings.append(
                    "sensor is classified static; the rule still evaluates against the "
                    "live frame, which is what a genuinely seized fan needs"
                )
        for condition in rule.when:
            if frame is not None and condition.sensor_key not in frame.readings:
                warnings.append(
                    f"condition sensor is not reporting: {condition.sensor_key!r} — "
                    "the rule stays disarmed while that is true"
                )
        data["warnings"] = warnings
        return data

    # --- REST -------------------------------------------------------------

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        poller: Poller | None = state.get("poller")
        store: HistoryStore | None = state.get("store")
        engine: AlertEngine | None = state.get("engine")
        return {
            "alerts": engine.status() if engine else None,
            "status": "ok",
            "source": state.get("resolved_source"),
            "poll_interval": settings.poll_interval,
            "clients": hub.count,
            # What this process is reachable as, and whether that reach is
            # guarded. Reported because the alternative is inferring it from a
            # log line at startup: "am I on the LAN, and is the token on?" is
            # exactly the question a phone route makes worth answering.
            "network": {
                "host": settings.host,
                "port": settings.port,
                "lan": settings.host not in ("127.0.0.1", "localhost", "::1"),
                "auth": auth.status(),
                "mdns": mdns.to_dict(),
            },
            "health": poller.health.to_dict() if poller else None,
            # Counted rather than logged, so "is that still happening" has an
            # answer that does not depend on the console. See proactor.py.
            "socket_teardown": (
                state["teardown_noise"].to_dict() if state.get("teardown_noise") else None
            ),
            "history": (
                {
                    "enabled": store.enabled,
                    "frames_written": store.frames_written,
                    "frames_dropped": store.frames_dropped,
                    "static_sensors": len(store.statics.static_keys),
                    "startup_gap": store.startup_gap,
                    "last_error": store.last_error,
                }
                if store
                else None
            ),
        }

    @app.get("/api/sensors")
    async def sensors(include_static: bool = True) -> dict[str, Any]:
        poller, frame = require_frame()
        store: HistoryStore | None = state.get("store")
        static_keys = store.statics.static_keys if store else frozenset()
        message = snapshot_message(frame, poller.health, static_keys)
        if not include_static:
            # The picker hides configuration constants by default; this is the
            # switch that lets it ask for the short list directly.
            message["sensors"] = [s for s in message["sensors"] if not s["static"]]
        return message

    @app.get("/api/sensors/{key:path}")
    async def sensor(key: str) -> dict[str, Any]:
        _, frame = require_frame()
        reading = frame.readings.get(key)
        if reading is None:
            raise HTTPException(status_code=404, detail=f"no sensor named {key!r}")
        return {
            "key": key,
            "hardware": reading.hardware,
            "sensor": reading.sensor,
            "sensor_type": reading.sensor_type.value,
            "unit": reading.unit.value,
            "value": reading.value,
            "ts": frame.ts,
        }

    # --- history ----------------------------------------------------------

    def resolve_range(from_ts: float | None, to_ts: float | None) -> tuple[float, float]:
        """Fill in an open-ended range, the same way for every endpoint.

        Shared by the history query and both exports so that a CSV cannot cover
        a different span than the chart it was taken from — which is the one
        thing an export must never do quietly.
        """
        now = time.time()
        to_value = to_ts if to_ts is not None else now
        from_value = from_ts if from_ts is not None else to_value - 3600
        if from_value >= to_value:
            raise HTTPException(status_code=400, detail="'from' must be before 'to'")
        return from_value, to_value

    @app.get("/api/history")
    async def history(
        sensors: str = Query(..., description="comma-separated sensor keys"),
        from_ts: float | None = Query(None, alias="from"),
        to_ts: float | None = Query(None, alias="to"),
        tier: str = Query("auto", pattern="^(auto|1s|10s|1m)$"),
        max_points: int = Query(None, ge=10, le=100_000),
    ) -> dict[str, Any]:
        store = require_store()
        keys = [k for k in (s.strip() for s in sensors.split(",")) if k]
        if not keys:
            raise HTTPException(status_code=400, detail="no sensor keys given")

        from_value, to_value = resolve_range(from_ts, to_ts)

        # Queries touch the disk, so they run off the event loop. WAL means
        # they never block the writer or each other.
        return await asyncio.to_thread(
            store.query_history,
            keys,
            from_value,
            to_value,
            tier,
            max_points or settings.history_max_points,
        )

    @app.get("/api/events")
    async def events(
        from_ts: float | None = Query(None, alias="from"),
        to_ts: float | None = Query(None, alias="to"),
        kind: str | None = None,
        severity: str | None = None,
        limit: int = Query(200, ge=1, le=5000),
    ) -> dict[str, Any]:
        store = require_store()
        rows = await asyncio.to_thread(
            store.query_events, from_ts, to_ts, kind, severity, limit
        )
        return {"count": len(rows), "events": rows}

    # --- export -----------------------------------------------------------

    @app.get("/api/export")
    async def export_history(
        sensors: str = Query(..., description="comma-separated sensor keys"),
        from_ts: float | None = Query(None, alias="from"),
        to_ts: float | None = Query(None, alias="to"),
        tier: str = Query("auto", pattern="^(auto|1s|10s|1m)$"),
        max_rows: int | None = Query(None, ge=10, le=2_000_000),
    ) -> StreamingResponse:
        """The same range and sensors the history view is showing, as CSV.

        The response streams: the finest tier holds a row a second, so a day of
        eight sensors is 86,400 rows and a month off the 1m tier is 43,200.
        Building that in memory to hand it to a browser would work and would be
        the wrong shape the first time somebody exports a fortnight.

        What a value means is decided in `storage.export_series` and how it is
        written in `export.py`; the only decision here is that a range with no
        sensors is a 400 rather than an empty file with a header, because a file
        that looks like an export and contains nothing is worse than an error.
        """
        store = require_store()
        keys = [k for k in (s.strip() for s in sensors.split(",")) if k]
        if not keys:
            raise HTTPException(status_code=400, detail="no sensor keys given")

        from_value, to_value = resolve_range(from_ts, to_ts)
        plan = await asyncio.to_thread(
            store.export_series,
            keys,
            from_value,
            to_value,
            tier,
            max_rows or settings.export_max_rows,
        )
        return StreamingResponse(
            iter_csv(plan),
            media_type="text/csv; charset=utf-8",
            headers={
                "content-disposition": f'attachment; filename="{filename_for(plan)}"',
                # Same facts as the filename, in a form the page can read back
                # and put on screen before the operator opens the file. Legal to
                # read here because this is same-origin; nothing about the
                # export works cross-origin and nothing is meant to.
                "x-pcmonitor-tier": plan.tier,
                "x-pcmonitor-stride": str(plan.stride),
                "x-pcmonitor-rows": str(plan.rows),
            },
        )

    @app.get("/api/export/events")
    async def export_events(
        from_ts: float | None = Query(None, alias="from"),
        to_ts: float | None = Query(None, alias="to"),
        limit: int = Query(5000, ge=1, le=20_000),
    ) -> StreamingResponse:
        """The markers, as CSV.

        Its own endpoint rather than extra rows on the readings export: the two
        have different columns and different row counts, and merging them would
        produce a file that is neither a time series nor a log. A readings
        export shows a hole in its timestamps; this is what says whether that
        hole was a clean reboot or a crash.
        """
        store = require_store()
        from_value, to_value = resolve_range(from_ts, to_ts)
        rows = await asyncio.to_thread(
            store.query_events, from_value, to_value, None, None, limit
        )
        rows.reverse()  # oldest first: a log reads forwards, a list reads back
        return StreamingResponse(
            iter_events_csv(rows),
            media_type="text/csv; charset=utf-8",
            headers={
                "content-disposition": (
                    f'attachment; filename="{events_filename(from_value, to_value)}"'
                ),
                "x-pcmonitor-rows": str(len(rows)),
            },
        )

    # --- alert rules ------------------------------------------------------
    # `/api/alerts/status` is declared before `/api/alerts/{rule_id}` or the
    # path parameter would swallow it.

    @app.get("/api/alerts/status")
    async def alerts_status() -> dict[str, Any]:
        engine: AlertEngine | None = state.get("engine")
        if engine is None:
            raise HTTPException(status_code=503, detail="alerting is not running")
        return engine.status()

    @app.get("/api/alerts")
    async def list_alerts() -> dict[str, Any]:
        rules = require_rules()
        items = [rule_response(r) for r in rules.all()]
        items.sort(key=lambda r: (r["kind"], r["name"]))
        return {"count": len(items), "rules": items}

    @app.post("/api/alerts", status_code=201)
    async def create_alert(payload: RuleModel) -> dict[str, Any]:
        rules = require_rules()
        rule = rules.add(payload.to_rule(new_rule_id()))
        log.info("alert rule created: %s (%s)", rule.name, rule.describe())
        return rule_response(rule)

    @app.get("/api/alerts/{rule_id}")
    async def get_alert(rule_id: str) -> dict[str, Any]:
        rules = require_rules()
        rule = rules.get(rule_id)
        if rule is None:
            raise HTTPException(status_code=404, detail=f"no alert rule {rule_id!r}")
        return rule_response(rule)

    @app.put("/api/alerts/{rule_id}")
    async def update_alert(rule_id: str, payload: RuleModel) -> dict[str, Any]:
        rules = require_rules()
        existing = rules.get(rule_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"no alert rule {rule_id!r}")
        updated = rules.replace(payload.to_rule(rule_id, created_ts=existing.created_ts))
        return rule_response(updated)

    @app.delete("/api/alerts/{rule_id}")
    async def delete_alert(rule_id: str) -> dict[str, Any]:
        rules = require_rules()
        if not rules.delete(rule_id):
            raise HTTPException(status_code=404, detail=f"no alert rule {rule_id!r}")
        return {"deleted": rule_id}

    @app.post("/api/alerts/{rule_id}/test")
    async def test_alert(rule_id: str) -> dict[str, Any]:
        """Drive the whole delivery path once, without touching rule state.

        A push pipeline nobody has exercised is a push pipeline that does not
        work, and the moment to find that out is not during a thermal runaway.
        """
        rules = require_rules()
        engine: AlertEngine | None = state.get("engine")
        rule = rules.get(rule_id)
        if rule is None:
            raise HTTPException(status_code=404, detail=f"no alert rule {rule_id!r}")
        if engine is None:
            raise HTTPException(status_code=503, detail="alerting is not running")
        return await engine.test_fire(rule)

    # --- layouts ----------------------------------------------------------

    def require_layouts() -> LayoutStore:
        layouts: LayoutStore | None = state.get("layouts")
        if layouts is None:
            raise HTTPException(status_code=503, detail="layout storage is not running")
        if layouts.load_error is not None:
            # A layout file that could not be parsed must not answer "no
            # layout". That answer is what tells a client to start fresh, and
            # starting fresh over an unreadable-but-present file would turn a
            # transient read failure into a lost dashboard.
            raise HTTPException(
                status_code=503,
                detail=f"layout file could not be read: {layouts.load_error}",
            )
        return layouts

    def require_layout_name(name: str) -> str:
        if not valid_name(name):
            raise HTTPException(
                status_code=422,
                detail=(
                    f"{name!r} is not a usable layout name: lowercase letters, "
                    "digits, '-' and '_', up to 32 characters"
                ),
            )
        return name

    @app.get("/api/layout")
    async def list_layouts() -> dict[str, Any]:
        layouts = require_layouts()
        items = [layout.to_dict() for layout in layouts.all()]
        items.sort(key=lambda l: l["name"])
        return {"count": len(items), "layouts": items}

    @app.get("/api/layout/{name}")
    async def get_layout(name: str) -> dict[str, Any]:
        """One view's layout, or a 404 that means something specific.

        404 here is not an error condition — it is the documented first-run
        state, and the client acts on it by migrating a browser-local layout or
        deriving a starter set from the live sensor catalog. Which is exactly
        why an unreadable file 503s above rather than falling through to here.
        """
        layouts = require_layouts()
        layout = layouts.get(require_layout_name(name))
        if layout is None:
            raise HTTPException(status_code=404, detail=f"no layout named {name!r}")
        return layout.to_dict()

    @app.put("/api/layout/{name}")
    async def put_layout(name: str, payload: LayoutModel) -> dict[str, Any]:
        """Replace a whole layout.

        Whole-document rather than per-tile PATCH because a layout *is* one
        document: a single drag moves one tile and displaces others, so the
        interesting unit of change is always the whole arrangement. Partial
        updates would need merge rules for a client that already computes the
        finished layout before it asks.
        """
        layouts = require_layouts()
        stored = layouts.put(payload.to_layout(require_layout_name(name)))
        return stored.to_dict()

    @app.delete("/api/layout/{name}")
    async def delete_layout(name: str) -> dict[str, Any]:
        layouts = require_layouts()
        if not layouts.delete(require_layout_name(name)):
            raise HTTPException(status_code=404, detail=f"no layout named {name!r}")
        return {"deleted": name}

    @app.get("/api/history/stats")
    async def history_stats() -> dict[str, Any]:
        store = require_store()
        return await asyncio.to_thread(store.stats)

    @app.get("/api/history/sensors")
    async def history_sensors(static: bool | None = None) -> dict[str, Any]:
        """Every sensor history has ever seen, with its static classification."""
        store = require_store()
        rows = await asyncio.to_thread(store.sensor_catalog)
        if static is not None:
            rows = [r for r in rows if r["static"] is static]
        return {"count": len(rows), "sensors": rows}

    # --- WebSocket --------------------------------------------------------

    @app.websocket("/ws")
    async def ws(
        websocket: WebSocket,
        interval: float = Query(default=None, ge=0.1, le=60.0),
    ) -> None:
        # Checked before the handshake, and before the token, because this is
        # not a client to be helped with a message — it is a web page opening a
        # socket to somebody else's machine.
        #
        # `fetch` from a foreign page is stopped by the same-origin policy and
        # the absence of CORS headers. `WebSocket` is not: any page the
        # operator visits can open ws://127.0.0.1:8088/ws, and loopback is
        # exempt from the token. The usual defence — that anything local could
        # read LHM on 8087 anyway — does not apply here, because a web page
        # cannot reach LHM's JSON either. No `Origin` at all is allowed: that is
        # not a browser, so not this threat.
        if not same_origin(websocket.headers.get("origin"), websocket.headers.get("host")):
            log.warning(
                "refused a cross-origin socket from %r (host %r)",
                websocket.headers.get("origin"),
                websocket.headers.get("host"),
            )
            # Closed without accepting, so Starlette answers the upgrade with a
            # plain 403 and the peer never sees this code — a browser reports
            # 1006. That is the right way round: the token path completes the
            # handshake precisely so *our* client can be told why, and a page
            # that is not our client is owed no diagnostics. The code and reason
            # are for symmetry and for the log line above.
            await websocket.close(code=WS_UNAUTHORIZED, reason="cross-origin")
            return

        await websocket.accept()

        # Accepted first, then closed, and the order is the point. Refusing the
        # handshake hands browser JavaScript an `error` event with no detail,
        # which is byte-for-byte what a backend that is switched off looks like
        # — and those two want opposite behaviour from the client: keep
        # reconnecting, or stop and ask for a token. Completing the handshake
        # makes the close code readable, so the phone can say which it is.
        if not auth.authenticated(websocket.scope):
            await websocket.send_json(
                {"type": "error", "error": "unauthorized", "detail": "token missing or wrong"}
            )
            await websocket.close(code=WS_UNAUTHORIZED, reason="unauthorized")
            return

        subscriber = Subscriber(interval=interval or settings.poll_interval)
        hub.subscribe(subscriber)

        poller: Poller | None = state.get("poller")
        if poller is not None and poller.latest is not None:
            await websocket.send_json(snapshot_message(poller.latest, poller.health, hub.static_keys()))

        async def pump() -> None:
            """Drain both queues, alerts first.

            Two queues rather than one because they have opposite drop
            policies: a late frame should be thrown away in favour of the
            current reading, and an alert should never be thrown away at all.
            """
            frame_get: asyncio.Task[dict[str, Any]] | None = None
            alert_get: asyncio.Task[dict[str, Any]] | None = None
            try:
                while True:
                    if frame_get is None:
                        frame_get = asyncio.create_task(subscriber.queue.get())
                    if alert_get is None:
                        alert_get = asyncio.create_task(subscriber.priority.get())
                    done, _ = await asyncio.wait(
                        {frame_get, alert_get}, return_when=asyncio.FIRST_COMPLETED
                    )
                    if alert_get in done:
                        await websocket.send_json(alert_get.result())
                        alert_get = None
                    if frame_get in done:
                        await websocket.send_json(frame_get.result())
                        frame_get = None
            finally:
                for task in (frame_get, alert_get):
                    if task is not None:
                        task.cancel()

        async def receive() -> None:
            """Handle subscription changes: {"sensors": [...], "interval": 2.0}."""
            while True:
                message = await websocket.receive_json()
                if not isinstance(message, dict):
                    continue
                if "sensors" in message:
                    keys = message["sensors"]
                    subscriber.sensors = set(keys) if keys else None
                if "interval" in message:
                    try:
                        subscriber.interval = max(0.1, min(60.0, float(message["interval"])))
                    except (TypeError, ValueError):
                        pass
                if message.get("resend") and poller is not None and poller.latest is not None:
                    subscriber.offer(snapshot_message(poller.latest, poller.health, hub.static_keys()))

        pump_task = asyncio.create_task(pump())
        receive_task = asyncio.create_task(receive())
        try:
            done, pending = await asyncio.wait(
                {pump_task, receive_task}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in pending:
                task.cancel()
            for task in done:
                exc = task.exception()
                if exc and not isinstance(exc, WebSocketDisconnect):
                    raise exc
        except WebSocketDisconnect:
            pass
        finally:
            pump_task.cancel()
            receive_task.cancel()
            hub.unsubscribe(subscriber)

    # --- static -----------------------------------------------------------
    #
    # The built React bundle is served from this origin, which is the only
    # arrangement that can work: LHM sets no CORS headers, so a frontend on a
    # second origin cannot reach the data. `frontend/dist` is a build artifact
    # and may simply not exist — on a fresh clone, or before `npm run build` —
    # so every route below degrades to the throwaway dev page rather than
    # failing at import time.

    @app.get("/dev")
    async def dev_page() -> FileResponse:
        """The step-1 harness. Kept only because it is occasionally useful to
        compare the real UI against something with no state of its own."""
        return FileResponse(STATIC_DIR / "dev.html")

    def spa_index() -> FileResponse:
        index_file = FRONTEND_DIR / "index.html"
        if index_file.is_file():
            return FileResponse(index_file)
        return FileResponse(STATIC_DIR / "dev.html")

    @app.get("/")
    async def index() -> FileResponse:
        return spa_index()

    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    assets_dir = FRONTEND_DIR / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

    # Client-side routes (`/mini`, `/m`, and whatever step 6 and 7 add) have no
    # server-side handler, so a hard refresh on one has to resolve to the same
    # document. Declared last so every real route above wins, and guarded so an
    # unknown /api path still 404s as JSON instead of quietly returning HTML —
    # a mistyped endpoint that answers 200 with a webpage is a bad afternoon.
    @app.get("/{path:path}", include_in_schema=False)
    async def spa_fallback(path: str) -> FileResponse:
        if path.startswith(("api/", "ws", "static/", "assets/")):
            raise HTTPException(status_code=404, detail=f"no route for /{path}")
        # A handful of files have to live at the root rather than under
        # /assets: a web app manifest is fetched from wherever the <link> says,
        # but `apple-touch-icon.png` is looked for at the root by Safari with
        # no markup involved at all. Membership of this tuple is what makes the
        # path safe — it is compared whole, never joined and hoped about.
        if path in ROOT_ASSETS:
            candidate = FRONTEND_DIR / path
            if candidate.is_file():
                return FileResponse(candidate)
        return spa_index()

    return app


app = create_app()
