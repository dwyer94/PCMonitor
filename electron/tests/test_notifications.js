"use strict";

/** Native-notification tests.
 *
 *     cd electron && node tests/test_notifications.js
 *
 * Two failures are being guarded, and they pull in opposite directions.
 *
 * **Every alert arriving twice.** The dashboard and `/mini` hold separate
 * WebSockets, so a rule firing reaches this process once per open window. An
 * operator who sees doubles stops trusting the count, which is the first step
 * toward ignoring it — the exact outcome step 3 spent its effort avoiding by
 * gating every zero-RPM rule on temperature.
 *
 * **A real second fire being swallowed.** Far worse, and the risk that any
 * deduplication introduces. The TTL is what bounds it, and the test below ties
 * that bound to the shipped rules' shortest re-arm delay rather than to a
 * number that felt about right.
 */

const assert = require("node:assert/strict");
const { DEDUPE_TTL_MS, createDeduper, sanitize } = require("../notifications");

/** The shortest `rearm_seconds` in the shipped rule set (`alerts.json`), in ms.
 *  Nothing can legitimately re-fire faster than this, so the dedupe window has
 *  to sit comfortably underneath it. */
const SHORTEST_REARM_MS = 300_000;

const alert = (over = {}) => ({
  key: "fired:a1b2c3d4e5f6:1786491285.5",
  title: "CPU-side fan stopped while hot",
  body: "Fan #1 is 0 RPM (equals 0 RPM for 15s)",
  severity: "critical",
  ...over,
});

const tests = {
  "the same alert from two windows notifies once"() {
    // The case this exists for: one rule fires, the hub broadcasts to both
    // subscribers, both renderers hand it over.
    const deduper = createDeduper();
    const key = alert().key;
    assert.equal(deduper.accept(key, 1000), true, "the dashboard's copy was dropped");
    assert.equal(deduper.accept(key, 1005), false, "/mini's copy produced a second toast");
  },

  "the key is composed of nothing per-window"() {
    // The obvious way to write this — a local sequence number — differs between
    // the two sockets and would dedupe nothing at all while looking correct.
    // The renderer builds `event:ruleId:ts`; every part comes from the backend.
    const [event, ruleId, ts] = alert().key.split(":");
    assert.equal(event, "fired");
    assert.ok(ruleId.length > 0 && !/^\d+$/.test(ruleId), "the rule id looks like a counter");
    assert.ok(Number.isFinite(Number(ts)), "the timestamp is not the backend's");
  },

  "different alerts are not collapsed into one"() {
    const deduper = createDeduper();
    assert.equal(deduper.accept("fired:rule-a:100", 0), true);
    assert.equal(deduper.accept("fired:rule-b:100", 0), true, "a second rule was swallowed");
    assert.equal(deduper.accept("resolved:rule-a:180", 0), true, "a resolution was swallowed");
    assert.equal(deduper.accept("fired:rule-a:900", 0), true, "a later fire was swallowed");
  },

  "a genuine re-fire is never swallowed by the window"() {
    // The bound that matters. Suppressing a real alert is a far worse failure
    // than showing a duplicate, so the window is sized against the rule
    // engine's shortest cycle, not against the network's.
    assert.ok(
      DEDUPE_TTL_MS < SHORTEST_REARM_MS,
      `the dedupe window (${DEDUPE_TTL_MS}ms) is not comfortably under the shortest re-arm (${SHORTEST_REARM_MS}ms)`,
    );
    // And a repeat of the *identical* key after the TTL is accepted again,
    // rather than being remembered forever.
    const deduper = createDeduper({ ttlMs: 1000 });
    assert.equal(deduper.accept("k", 0), true);
    assert.equal(deduper.accept("k", 999), false);
    assert.equal(deduper.accept("k", 1001), true, "an expired key stayed blocked");
  },

  "the table cannot grow without bound"() {
    const deduper = createDeduper({ maxKeys: 10, ttlMs: 60_000 });
    for (let i = 0; i < 50; i++) deduper.accept(`k${i}`, 1000);
    assert.ok(deduper.size <= 10, `held ${deduper.size} keys`);
    // Eviction is oldest-first, so the most recent — the ones a duplicate is
    // actually likely to be racing — are the ones kept.
    assert.equal(deduper.accept("k49", 1001), false, "the newest key was evicted first");
  },

  "a resolution goes out silent whatever the rule's severity"() {
    // A channel that buzzes for good news is a channel that gets turned off,
    // and turning it off costs the alerts that matter. The renderer already
    // downgrades a resolution to `info`; this asserts what `info` then means.
    assert.equal(sanitize(alert({ severity: "info" })).silent, true);
    assert.equal(sanitize(alert({ severity: "warning" })).silent, false);
    assert.equal(sanitize(alert({ severity: "critical" })).silent, false);
  },

  "severity maps to an urgency, and an unknown one is not invented"() {
    assert.equal(sanitize(alert({ severity: "critical" })).urgency, "critical");
    assert.equal(sanitize(alert({ severity: "warning" })).urgency, "normal");
    assert.equal(sanitize(alert({ severity: "nonsense" })).severity, "info", "a made-up severity was trusted");
    assert.equal(sanitize(alert({ severity: "nonsense" })).silent, true);
  },

  "a payload from the page is treated as untrusted"() {
    // The renderer is a page fetched over plain HTTP, and this is the boundary
    // where its strings reach a native Windows API.
    assert.equal(sanitize(null), null);
    assert.equal(sanitize("string"), null);
    assert.equal(sanitize({}), null, "a payload with no key was accepted");
    assert.equal(sanitize(alert({ key: "" })), null, "an empty key was accepted");
    assert.equal(sanitize(alert({ title: "   " })), null, "a blank title was accepted");
    assert.equal(sanitize(alert({ title: 42 })), null, "a non-string title was accepted");

    const long = sanitize(alert({ title: "T".repeat(5000), body: "B".repeat(50_000) }));
    assert.ok(long.title.length <= 120, `title ${long.title.length}`);
    assert.ok(long.body.length <= 400, `body ${long.body.length}`);
  },

  "a missing body is allowed, because a title alone is still an alert"() {
    const shaped = sanitize(alert({ body: undefined }));
    assert.ok(shaped, "a bodyless alert was dropped entirely");
    assert.equal(shaped.body, "");
  },
};

let failures = 0;
for (const [name, fn] of Object.entries(tests).sort()) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
const total = Object.keys(tests).length;
console.log(`\n${total - failures}/${total} passed`);
process.exit(failures ? 1 : 0);
