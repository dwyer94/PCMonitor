"""The alert engine.

Threshold rules are evaluated on every frame, synchronously, inside the poll
loop's listener chain. That is only acceptable because the work is a dictionary
lookup and a comparison per rule; everything with latency in it — the process
snapshot, the SQLite write, the ntfy push, the 30-day median — is handed to a
worker task and never touches the poll loop.

Four decisions here are worth stating outright, because each one is the
difference between an alert system and a nuisance:

**Absence is not a breach.** A missing reading is ``None``, never 0. A fan at
0 RPM is the alert this project exists to raise; a fan that stopped being
*reported* is a different fact. So an absent sensor resets a pending timer and
never starts one — and, symmetrically, it never *clears* an active alert
either. LHM drops a sensor for a poll or two routinely; if absence cleared
alerts, every flap would resolve and re-fire the thing it just resolved.

**A gate that cannot be read is a gate that is shut.** Conditions answer "does
this rule apply right now". An unreadable condition has not shown that it does,
so the rule disarms — and an active alert resolves, because a rule that no
longer applies has no business still firing. That asymmetry with the target
sensor is deliberate: the gate defines applicability, the target defines hazard.

**Static classification blocks baseline rules only.** Static sensors are
dropped from the packed history, so a drift rule against one is comparing a
constant to itself — meaningless, and blocked. Threshold rules are evaluated
against the live frame, which still carries every sensor, so they are *not*
blocked. That matters more than it looks: the GPU idles fan-stopped, so
``GPU Fan 1`` reads a constant 0 RPM and gets classified static — and a fan
that has genuinely seized reads a constant 0 RPM too. Blocking threshold rules
on static sensors would disable the fan alarm at precisely the moment the fan
is broken.

**Hysteresis and re-arm are different tools.** Hysteresis is a band around the
threshold that a value must leave before the alert is over; it kills the flap
of a sensor resting on the boundary. The re-arm delay is a quiet period after
that, and it kills a genuine excursion that keeps recurring every few seconds.
A rule needs both.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Callable

from ..models import Frame
from .baseline import DriftResult, evaluate_drift, resolve_idle_key
from .notify import NtfyNotifier
from .processes import snapshot as process_snapshot
from .processes import summarise as summarise_processes
from .rules import Comparison, Rule, RuleKind, RuleStore

if TYPE_CHECKING:  # pragma: no cover
    from ..hub import Hub
    from ..storage import HistoryStore

log = logging.getLogger("pcmonitor.alerts")

EVENT_KIND = "alert"


@dataclass(slots=True)
class RuleState:
    """Live state for one rule.

    ``idle`` nothing wrong · ``pending`` breaching but not yet for long enough ·
    ``active`` fired · ``cooldown`` cleared, inside the re-arm delay ·
    ``blocked`` cannot be evaluated at all.
    """

    rule_id: str
    status: str = "idle"
    reason: str | None = None
    breach_since: float | None = None
    fired_ts: float | None = None
    resolved_ts: float | None = None
    last_value: float | None = None
    last_eval_ts: float | None = None
    fires: int = 0
    suppressed: int = 0
    last_message: str | None = None
    drift: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "rule_id": self.rule_id,
            "status": self.status,
            "reason": self.reason,
            "breach_since": self.breach_since,
            "fired_ts": self.fired_ts,
            "resolved_ts": self.resolved_ts,
            "last_value": self.last_value,
            "last_eval_ts": self.last_eval_ts,
            "fires": self.fires,
            "suppressed": self.suppressed,
            "last_message": self.last_message,
            "drift": self.drift,
        }


@dataclass(slots=True)
class AlertJob:
    """Work deferred off the poll loop: snapshot, persist, push."""

    event: str  # "fired" | "resolved"
    rule: Rule
    ts: float
    severity: str
    message: str
    value: float | None = None
    unit: str = ""
    detail: dict[str, Any] = field(default_factory=dict)


class AlertEngine:
    def __init__(
        self,
        rules: RuleStore,
        *,
        store: "HistoryStore | None" = None,
        hub: "Hub | None" = None,
        notifier: NtfyNotifier | None = None,
        enabled: bool = True,
        idle_sensor_key: str | None = None,
        idle_max_load: float = 15.0,
        recent_window: float = 3600.0,
        baseline_window: float = 30 * 86400.0,
        baseline_interval: float = 300.0,
        baseline_min_samples: int = 30,
        baseline_max_points: int = 5000,
        process_snapshot: bool = True,
        process_top: int = 5,
        process_cpu_interval: float = 0.5,
        notify_resolve: bool = True,
        nvml_handles: Callable[[], list[tuple[str, Any]]] | None = None,
    ) -> None:
        self.rules = rules
        self.store = store
        self.hub = hub
        self.notifier = notifier or NtfyNotifier()
        self.enabled = enabled

        self.idle_sensor_key = idle_sensor_key
        self.idle_max_load = idle_max_load
        self.recent_window = recent_window
        self.baseline_window = baseline_window
        self.baseline_interval = baseline_interval
        self.baseline_min_samples = baseline_min_samples
        self.baseline_max_points = baseline_max_points

        self.process_snapshot = process_snapshot
        self.process_top = process_top
        self.process_cpu_interval = process_cpu_interval
        self.notify_resolve = notify_resolve
        self.nvml_handles = nvml_handles or (lambda: [])

        self._states: dict[str, RuleState] = {}
        self._jobs: asyncio.Queue[AlertJob] = asyncio.Queue(maxsize=256)
        self._tasks: list[asyncio.Task[None]] = []
        #: Resolved once from a real frame, so the qualifier is not hard-coded.
        self._resolved_idle_key: str | None = None
        self.frames_seen = 0
        self.last_baseline_pass: float | None = None
        self.jobs_dropped = 0

    # ------------------------------------------------------------------ #
    # lifecycle
    # ------------------------------------------------------------------ #

    async def start(self) -> None:
        if not self.enabled:
            log.info("alerting disabled")
            return
        await self.notifier.open()
        self._tasks = [
            asyncio.create_task(self._job_loop(), name="pcmonitor-alert-jobs"),
            asyncio.create_task(self._baseline_loop(), name="pcmonitor-alert-baseline"),
        ]
        log.info(
            "alerting on: %d rules (%d threshold, %d baseline), ntfy %s",
            len(self.rules.all()),
            len(self.rules.enabled(RuleKind.THRESHOLD)),
            len(self.rules.enabled(RuleKind.BASELINE)),
            "configured" if self.notifier.enabled else "not configured",
        )

    async def stop(self, drain_timeout: float = 5.0) -> None:
        # An alert that fired on the very last frame before shutdown is the one
        # most worth keeping, so the queue gets a bounded chance to land before
        # the worker is cancelled out from under it.
        if self._jobs.qsize():
            try:
                await asyncio.wait_for(self._jobs.join(), timeout=drain_timeout)
            except (asyncio.TimeoutError, TimeoutError):
                log.warning("%d alert jobs undelivered at shutdown", self._jobs.qsize())
        for task in self._tasks:
            task.cancel()
        for task in self._tasks:
            try:
                await task
            except asyncio.CancelledError:
                pass
        self._tasks = []
        await self.notifier.close()

    # ------------------------------------------------------------------ #
    # per-frame evaluation
    # ------------------------------------------------------------------ #

    def on_frame(self, frame: Frame, health: Any = None) -> None:
        """Poller listener. Synchronous and must stay cheap — no I/O here."""
        if not self.enabled:
            return
        self.frames_seen += 1

        if self._resolved_idle_key is None:
            self._resolved_idle_key = resolve_idle_key(frame.readings, self.idle_sensor_key)

        for rule in self.rules.enabled(RuleKind.THRESHOLD):
            try:
                self._evaluate_threshold(rule, frame)
            except Exception:  # noqa: BLE001 - one bad rule must not stop the rest
                log.exception("rule %s (%s) failed to evaluate", rule.id, rule.name)

    def _state(self, rule_id: str) -> RuleState:
        state = self._states.get(rule_id)
        if state is None:
            state = RuleState(rule_id=rule_id)
            self._states[rule_id] = state
        return state

    def _evaluate_threshold(self, rule: Rule, frame: Frame) -> None:
        now = frame.ts
        state = self._state(rule.id)
        state.last_eval_ts = now

        # --- gates --------------------------------------------------------
        for condition in rule.when:
            if not condition.satisfied(frame.value(condition.sensor_key)):
                state.breach_since = None
                state.reason = f"condition not met: {condition.describe()}"
                if state.status == "active":
                    self._resolve(rule, state, now, "the condition that armed this rule no longer holds")
                elif state.status == "pending":
                    state.status = "idle"
                return

        # --- target -------------------------------------------------------
        reading = frame.readings.get(rule.sensor_key)
        value = reading.value if reading is not None else None
        if value is None:
            # Not a breach, and not a recovery either. See the module docstring.
            state.reason = (
                "sensor not reporting" if reading is None else "sensor reported no value"
            )
            state.breach_since = None
            if state.status == "pending":
                state.status = "idle"
            return

        state.reason = None
        state.last_value = value
        unit = reading.unit.value if reading is not None else ""

        if state.status == "active":
            if rule.clears(value):
                self._resolve(rule, state, now, f"back to {value:g}{_gap(unit)}{unit}")
            return

        if state.status == "cooldown":
            if now - (state.resolved_ts or 0.0) < rule.rearm_seconds:
                if rule.breaches(value):
                    state.suppressed += 1
                    state.reason = "re-arm delay"
                return
            state.status = "idle"
            state.reason = None

        if not rule.breaches(value):
            state.breach_since = None
            state.status = "idle"
            return

        if state.breach_since is None:
            state.breach_since = now
            state.status = "pending"

        held = now - state.breach_since
        if held >= rule.for_seconds:
            self._fire_threshold(rule, state, now, value, unit, held)

    # ------------------------------------------------------------------ #
    # firing and resolving
    # ------------------------------------------------------------------ #

    def _fire_threshold(
        self, rule: Rule, state: RuleState, now: float, value: float, unit: str, held: float
    ) -> None:
        state.status = "active"
        state.fired_ts = now
        state.fires += 1

        pad = _gap(unit)
        message = (
            f"{rule.sensor_key} is {value:g}{pad}{unit} "
            f"({rule.comparison.value} {rule.threshold:g}{pad}{unit} for {held:.0f}s)"
        )
        state.last_message = message

        detail: dict[str, Any] = {
            "rule_id": rule.id,
            "rule_name": rule.name,
            "kind": rule.kind.value,
            "comparison": rule.comparison.value,
            "threshold": rule.threshold,
            "value": value,
            "unit": unit,
            "for_seconds": rule.for_seconds,
            "held_seconds": round(held, 2),
            "hysteresis": rule.hysteresis,
            "conditions": [c.describe() for c in rule.when],
        }
        log.warning("ALERT %s: %s", rule.name, message)
        self._dispatch(
            AlertJob(
                event="fired",
                rule=rule,
                ts=now,
                severity=rule.severity.value,
                message=message,
                value=value,
                unit=unit,
                detail=detail,
            )
        )

    def _resolve(self, rule: Rule, state: RuleState, now: float, why: str) -> None:
        held = now - (state.fired_ts or now)
        state.status = "cooldown"
        state.resolved_ts = now
        state.breach_since = None
        message = f"{rule.name} resolved after {held:.0f}s — {why}"
        state.last_message = message
        log.info("resolved %s: %s", rule.name, why)
        self._dispatch(
            AlertJob(
                event="resolved",
                rule=rule,
                ts=now,
                severity="info",
                message=message,
                value=state.last_value,
                detail={
                    "rule_id": rule.id,
                    "rule_name": rule.name,
                    "active_seconds": round(held, 2),
                    "reason": why,
                },
            )
        )

    def _dispatch(self, job: AlertJob) -> None:
        """Broadcast now, persist and push shortly.

        The WebSocket message goes out from here, synchronously, because it is
        an in-memory hand-off and a toast should not wait on a process snapshot.
        It carries no process list; the event row does, and clients that want it
        read ``/api/events``.
        """
        if self.hub is not None:
            self.hub.broadcast(
                {
                    "type": "alert",
                    "event": job.event,
                    "ts": job.ts,
                    "alert": {
                        "rule_id": job.rule.id,
                        "rule_name": job.rule.name,
                        "kind": job.rule.kind.value,
                        "severity": job.severity,
                        "sensor_key": job.rule.sensor_key,
                        "value": job.value,
                        "unit": job.unit,
                        "message": job.message,
                    },
                }
            )
        try:
            self._jobs.put_nowait(job)
        except asyncio.QueueFull:
            # The record still exists in the log above; count the loss loudly
            # rather than pretending the push happened.
            self.jobs_dropped += 1
            log.error("alert job queue full; %s for %s not persisted", job.event, job.rule.name)

    # ------------------------------------------------------------------ #
    # worker: snapshot, persist, push
    # ------------------------------------------------------------------ #

    async def _job_loop(self) -> None:
        while True:
            job = await self._jobs.get()
            try:
                await self._handle_job(job)
            except Exception:  # noqa: BLE001 - the worker outlives any one job
                log.exception("alert job failed for %s", job.rule.name)
            finally:
                # Marked done even on failure, or a shutdown drain waits out
                # its whole timeout on a job that is never coming back.
                self._jobs.task_done()

    async def _handle_job(self, job: AlertJob) -> None:
        if job.event == "resolved":
            if self.store is not None:
                self.store.close_event(EVENT_KIND, job.rule.id, job.ts)
            if job.rule.notify and self.notify_resolve:
                await self.notifier.send(
                    f"Resolved: {job.rule.name}", job.message, severity="info", tags="white_check_mark"
                )
            return

        detail = dict(job.detail)
        body = job.message

        if self.process_snapshot:
            # Blocking, and it sleeps for the CPU sampling interval — strictly a
            # worker thread's job.
            snap = await asyncio.to_thread(
                process_snapshot,
                self.process_top,
                self.process_cpu_interval,
                self.nvml_handles(),
            )
            detail["processes"] = snap
            body = f"{job.message}\n{summarise_processes(snap)}"

        if self.store is not None:
            self.store.add_event(
                job.ts,
                EVENT_KIND,
                subtype=job.rule.kind.value,
                severity=job.severity,
                message=job.message,
                detail=detail,
                sensor_key=job.rule.sensor_key,
            )

        if job.rule.notify:
            await self.notifier.send(job.rule.name, body, severity=job.severity)

    # ------------------------------------------------------------------ #
    # baseline drift
    # ------------------------------------------------------------------ #

    async def _baseline_loop(self) -> None:
        # The first pass runs early so the API can show a real verdict rather
        # than an empty state, then settles into the configured interval.
        await asyncio.sleep(min(self.baseline_interval, 30.0))
        while True:
            try:
                await self.baseline_pass()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("baseline pass failed")
            await asyncio.sleep(self.baseline_interval)

    async def baseline_pass(self) -> None:
        """Evaluate every drift rule. Reads the disk, so never call from a listener."""
        rules = self.rules.enabled(RuleKind.BASELINE)
        self.last_baseline_pass = time.time()
        if not rules or self.store is None or not self.store.enabled:
            return

        static_keys = self.store.statics.static_keys
        for rule in rules:
            state = self._state(rule.id)
            state.last_eval_ts = time.time()

            if rule.sensor_key in static_keys:
                # Excluded from the packed history, so its stored series is a
                # constant. Drift against a constant is not a measurement.
                # Provisional, though: the classification reverts the moment the
                # sensor moves, and this rule starts working again by itself.
                state.status = "blocked"
                state.reason = "sensor is currently classified static; its history is a constant"
                continue

            result = await asyncio.to_thread(
                evaluate_drift,
                self.store,
                rule,
                idle_key=self._resolved_idle_key,
                idle_max=self.idle_max_load,
                recent_window=self.recent_window,
                baseline_window=self.baseline_window,
                min_samples=self.baseline_min_samples,
                max_points=self.baseline_max_points,
            )
            self._apply_drift(rule, state, result)

    def _apply_drift(self, rule: Rule, state: RuleState, result: DriftResult) -> None:
        state.drift = result.to_dict()
        now = time.time()

        if not result.ok:
            # Could not tell. An active alert is left alone: not knowing is not
            # the same as recovering.
            if state.status == "blocked":
                state.status = "idle"
            state.reason = result.reason
            return

        state.reason = None
        state.last_value = result.recent

        if state.status == "active":
            if result.clearing:
                self._resolve(
                    rule,
                    state,
                    now,
                    f"drift down to {result.difference:g} (under {rule.delta:g})",
                )
            return

        if state.status == "cooldown":
            if now - (state.resolved_ts or 0.0) < rule.rearm_seconds:
                if result.breaching:
                    state.suppressed += 1
                    state.reason = "re-arm delay"
                return
            state.status = "idle"

        if not result.breaching:
            state.status = "idle"
            return

        self._fire_drift(rule, state, now, result)

    def _fire_drift(self, rule: Rule, state: RuleState, now: float, result: DriftResult) -> None:
        state.status = "active"
        state.fired_ts = now
        state.fires += 1

        qualifier = "idle " if rule.require_idle else ""
        message = (
            f"{rule.sensor_key}: {qualifier}{rule.statistic} over the last "
            f"{_duration(self.recent_window)} is {result.recent:g}, "
            f"{result.difference:g} {rule.comparison.value} its "
            f"{_duration(self.baseline_window)} {rule.statistic} "
            f"of {result.baseline:g} (limit {rule.delta:g})"
        )
        state.last_message = message

        detail: dict[str, Any] = {
            "rule_id": rule.id,
            "rule_name": rule.name,
            "kind": rule.kind.value,
            "comparison": rule.comparison.value,
            "delta": rule.delta,
            **result.to_dict(),
        }
        log.warning("DRIFT %s: %s", rule.name, message)
        self._dispatch(
            AlertJob(
                event="fired",
                rule=rule,
                ts=now,
                severity=rule.severity.value,
                message=message,
                value=result.recent,
                detail=detail,
            )
        )

    # ------------------------------------------------------------------ #
    # introspection and manual test
    # ------------------------------------------------------------------ #

    async def test_fire(self, rule: Rule) -> dict[str, Any]:
        """Drive the whole delivery path for one rule without changing its state.

        Exists because the failure everyone discovers too late is a push
        pipeline that was never actually exercised.
        """
        now = time.time()
        message = f"Test of rule {rule.name!r}: {rule.describe()}"
        job = AlertJob(
            event="fired",
            rule=rule,
            ts=now,
            severity=rule.severity.value,
            message=message,
            detail={
                "rule_id": rule.id,
                "rule_name": rule.name,
                "kind": rule.kind.value,
                "test": True,
            },
        )
        if self.hub is not None:
            self.hub.broadcast(
                {
                    "type": "alert",
                    "event": "test",
                    "ts": now,
                    "alert": {
                        "rule_id": rule.id,
                        "rule_name": rule.name,
                        "severity": rule.severity.value,
                        "sensor_key": rule.sensor_key,
                        "message": message,
                    },
                }
            )
        await self._handle_job(job)
        return {
            "rule_id": rule.id,
            "message": message,
            "ntfy": self.notifier.status(),
        }

    def state_for(self, rule_id: str) -> dict[str, Any]:
        return self._state(rule_id).to_dict()

    def status(self) -> dict[str, Any]:
        states = [self._state(r.id) for r in self.rules.all()]
        return {
            "enabled": self.enabled,
            "rules": len(states),
            "active": sum(1 for s in states if s.status == "active"),
            "pending": sum(1 for s in states if s.status == "pending"),
            "blocked": sum(1 for s in states if s.status == "blocked"),
            "fires": sum(s.fires for s in states),
            "suppressed": sum(s.suppressed for s in states),
            "frames_seen": self.frames_seen,
            "jobs_queued": self._jobs.qsize(),
            "jobs_dropped": self.jobs_dropped,
            "idle_sensor_key": self._resolved_idle_key,
            "idle_max_load": self.idle_max_load,
            "recent_window": self.recent_window,
            "baseline_window": self.baseline_window,
            "last_baseline_pass": self.last_baseline_pass,
            "rules_error": self.rules.load_error,
            "ntfy": self.notifier.status(),
        }


def _gap(unit: str) -> str:
    """Space before a unit, except for the ones that read wrong with one."""
    return "" if unit in ("%", "") else " "


def _duration(seconds: float) -> str:
    """A window length in the unit a human would have used for it.

    The windows are configurable, and shrinking them for a test turned the
    alert text into "the last 0.0h ... its 0-day median", which reads as a bug
    even when the arithmetic behind it is right.
    """
    if seconds < 90:
        return f"{seconds:.0f}s"
    if seconds < 3600:
        return f"{seconds / 60:.0f}min"
    if seconds < 172800:
        text = f"{seconds / 3600:.1f}"
        return f"{text.removesuffix('.0')}h"
    return f"{seconds / 86400:.0f}-day"
