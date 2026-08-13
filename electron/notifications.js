"use strict";

/** Deduplicating the same alert arriving twice.
 *
 * **Two windows, two WebSockets, one alert.** The dashboard and `/mini` are
 * separate renderers and each holds its own socket to the hub — that is what
 * makes them independent, and it is why closing one does not affect the other.
 * The consequence is that a rule firing produces two `alert` messages, one per
 * subscriber, and both renderers hand it over. Without this, every alert on
 * this machine is two identical toasts, and an operator who sees doubles learns
 * to distrust the count.
 *
 * It has to live in the main process, because that is the only place that can
 * see both. The renderers cannot do it: they do not know about each other, and
 * making them know would be building a coordination channel between two windows
 * that currently share nothing but a server.
 *
 * The key comes from the renderer and is composed of the rule id, the event and
 * the backend's own timestamp — none of which are per-window. What is
 * deliberately *not* in the key is anything local: a local sequence number
 * would differ between the two sockets and dedupe nothing, which is the obvious
 * way to write this and have it silently not work.
 */

/** How long a key is remembered.
 *
 * It only has to outlive the gap between two windows receiving the same
 * broadcast, which is milliseconds. A minute is enormous by that measure and
 * still far below the shortest re-arm delay any shipped rule has (300s), so a
 * genuine second fire of the same rule can never be swallowed by this. That
 * bound is the one that matters: suppressing a real alert is a much worse
 * failure than showing a duplicate, so the window is sized against the *rule
 * engine's* shortest cycle rather than against the network. */
const DEDUPE_TTL_MS = 60_000;

/** Enough for a burst, bounded so a misbehaving page cannot grow this without
 *  limit. Eviction is oldest-first, and oldest is also least likely to matter. */
const MAX_KEYS = 500;

function createDeduper({ ttlMs = DEDUPE_TTL_MS, maxKeys = MAX_KEYS } = {}) {
  /** Insertion-ordered, which is what makes the eviction below oldest-first. */
  const seen = new Map();

  return {
    /** True the first time a key is offered, false while it is remembered. */
    accept(key, now = Date.now()) {
      // Sweep first, so a key whose TTL has expired is genuinely accepted again
      // rather than being blocked by its own stale entry.
      for (const [existing, at] of seen) {
        if (now - at >= ttlMs) seen.delete(existing);
        else break; // insertion order means everything after this is younger
      }

      if (seen.has(key)) return false;
      seen.set(key, now);

      while (seen.size > maxKeys) {
        const oldest = seen.keys().next().value;
        seen.delete(oldest);
      }
      return true;
    },
    get size() {
      return seen.size;
    },
  };
}

/** Anything a page hands over is untrusted input, even our own page.
 *
 * The renderer loads over HTTP from the backend, so this is the boundary where
 * a string of unbounded length or a missing field would otherwise reach a
 * native Windows API. Truncation lengths are what a Windows toast actually
 * shows before it elides. */
function sanitize(payload) {
  if (!payload || typeof payload !== "object") return null;
  const key = typeof payload.key === "string" ? payload.key.slice(0, 200) : "";
  const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 120) : "";
  const body = typeof payload.body === "string" ? payload.body.trim().slice(0, 400) : "";
  if (!key || !title) return null;
  const severity = ["info", "warning", "critical"].includes(payload.severity)
    ? payload.severity
    : "info";
  return {
    key,
    title,
    body,
    severity,
    // `info` covers resolutions and test fires. Neither is news about a fault,
    // and a notification channel that buzzes for good news is a notification
    // channel that gets turned off — which would cost the alerts that matter.
    // The urgency field is a no-op on Windows; `silent` is what does the work.
    silent: severity === "info",
    urgency: severity === "critical" ? "critical" : severity === "warning" ? "normal" : "low",
  };
}

module.exports = { DEDUPE_TTL_MS, MAX_KEYS, createDeduper, sanitize };
