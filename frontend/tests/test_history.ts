/** `/history` range arithmetic, markers and series rules.
 *
 * Run directly, no test framework — Node strips the types itself:
 *
 *     cd frontend && node tests/test_history.ts
 *
 * What is worth testing here is everything that can quietly show the operator a
 * picture of the wrong thing:
 *
 * * a **null never joining a trace** — this rule moved out of `Sparkline.tsx`
 *   so the post-mortem chart could share it, and a line drawn straight through
 *   time a sensor was not reporting is a fabricated measurement in the one
 *   document anybody reads after a crash;
 * * **range arithmetic that never runs into the future**, because empty space
 *   to the right of a chart looks exactly like a machine that stopped
 *   recording;
 * * **the five gap classes staying five**, and never collapsing into a pair
 *   that share a tone *and* a pattern — a dirty shutdown and a clean reboot
 *   looking alike is the specific failure crash detection exists to prevent;
 * * the **span, not the window**, being what persists on the layout document.
 */

import type { HistoryEvent, LayoutDoc, SensorMeta } from "../src/api/types.ts";
import * as history from "../src/lib/history.ts";
import { indexAt, maxStepFor, scaleFor, segments, summarise, typicalStep } from "../src/lib/series.ts";

const CPU = "AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)";
const FAN = "Fans|Fan|Fan #1";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function near(a: number, b: number, tolerance = 1e-6): boolean {
  return Math.abs(a - b) <= tolerance;
}

const NOW = 1_786_500_000;

function event(over: Partial<HistoryEvent> = {}): HistoryEvent {
  return {
    id: 1,
    ts: NOW - 600,
    ts_end: NOW - 300,
    kind: "gap",
    subtype: "dirty",
    severity: "critical",
    sensor_key: null,
    message: "unclean shutdown",
    detail: null,
    ...over,
  };
}

const tests: Record<string, () => void> = {
  // --- the null rule ---------------------------------------------------

  "a null breaks a trace instead of joining across it"() {
    const runs = segments([1, 2, 3, 4, 5], [10, 11, null, 13, 14]);
    assert(runs.length === 2, `expected two runs, got ${runs.length}`);
    assert(runs[0]!.length === 2 && runs[1]!.length === 2, "the hole did not split the run");
    assert(
      !runs.some((run) => run.some(([, v]) => v === 0)),
      "absence became a point at zero",
    );
  },

  "a hole in *time* breaks a trace even with no null to mark it"() {
    // Found on real data: while the backend is not running there is no frame at
    // all, so a gap leaves two perfectly good readings either side and nothing
    // in between. Drawn naively the trace runs straight across the same gap the
    // view is hatching as a shutdown — the chart contradicting its own marker.
    const ts = [0, 1, 2, 220, 221, 222];
    const values = [40, 41, 42, 43, 44, 45];
    assert(segments(ts, values).length === 1, "the unbounded call changed behaviour");
    const step = maxStepFor(ts);
    assert(step === 3, `expected 3× a 1s sample interval, got ${step}`);
    const runs = segments(ts, values, step);
    assert(runs.length === 2, `a 218s hole produced ${runs.length} runs`);
    assert(runs[0]!.length === 3 && runs[1]!.length === 3, "the split landed in the wrong place");
  },

  "a slow poll does not shatter a trace"() {
    // Three times the interval, deliberately loose: a poll that ran long or an
    // interval the operator changed must not fragment the line.
    const ts = [0, 1, 2, 3, 5.2, 6, 7];
    assert(segments(ts, ts.map(() => 1), maxStepFor(ts)).length === 1, "a 2.2s step split the run");
  },

  "the sampling interval is the median, never the mean"() {
    // The mean is exactly what a gap inflates, and a gap is what this looks for.
    const ts = [0, 1, 2, 3, 4, 3600, 3601, 3602];
    assert(typicalStep(ts) === 1, `median step came back as ${typicalStep(ts)}`);
    assert(maxStepFor(ts, 60) === 180, "the tier's bucket did not raise the floor");
    assert(maxStepFor([1, 2]) === Infinity, "two points claimed to know their interval");
  },

  "a lone sample between two holes is still a run"() {
    const runs = segments([1, 2, 3], [null, 42, null]);
    assert(runs.length === 1 && runs[0]!.length === 1, "the only real sample was dropped");
  },

  "a summary counts samples, never absences"() {
    const stats = summarise([null, 4, null, 8, null]);
    assert(stats.samples === 2, `samples ${stats.samples}`);
    assert(stats.min === 4 && stats.max === 8, "min/max picked up an absence");
    assert(stats.last === 8, "last reading was not the last *real* reading");
    const none = summarise([null, null]);
    assert(none.samples === 0 && none.min === null, "a series of holes reported a value");
  },

  "a flat series still gets a band to sit in"() {
    const scale = scaleFor([5, 5, 5], { warm: null, critical: null });
    assert(scale.max > scale.min, "a constant produced a zero-height scale");
  },

  "a distant limit does not squash the trace"() {
    const near45 = scaleFor([44, 45, 46], { warm: 70, critical: 85 });
    assert(near45.max < 50, `an 85 °C limit dragged the scale to ${near45.max}`);
  },

  "the crosshair lands on a sample that exists, never between two"() {
    const ts = [10, 20, 30, 40];
    assert(indexAt(ts, 9) === -1, "a time before the series resolved to a sample");
    assert(indexAt(ts, 10) === 0, "the first sample was missed");
    assert(indexAt(ts, 29.9) === 1, "the crosshair rounded forward into the future");
    assert(indexAt(ts, 999) === 3, "a time past the end did not clamp to the last sample");
    assert(indexAt([], 5) === -1, "an empty series answered with an index");
  },

  // --- range arithmetic -------------------------------------------------

  "panning never runs past now"() {
    const range = history.rangeEndingNow(3600, NOW);
    const forward = history.panRange(range, 0.5, NOW);
    assert(near(forward.to, NOW), `panned into the future: ${forward.to - NOW}s`);
    assert(near(forward.to - forward.from, 3600), "panning changed the width");
    const back = history.panRange(range, -1, NOW);
    assert(near(back.to, NOW - 3600), "panning back did not move a whole window");
  },

  "zooming holds the anchor in place"() {
    const range = { from: NOW - 3600, to: NOW - 1800 };
    const anchor = range.from + (range.to - range.from) * 0.25;
    const zoomed = history.zoomRange(range, 0.5, anchor, NOW);
    const ratio = (anchor - zoomed.from) / (zoomed.to - zoomed.from);
    assert(near(ratio, 0.25, 1e-6), `anchor drifted to ${ratio}`);
    assert(near(zoomed.to - zoomed.from, 900), "the zoom factor was not applied");
  },

  "a span is clamped at both ends rather than refused"() {
    const range = { from: NOW - 120, to: NOW };
    const tiny = history.zoomRange(range, 0.001, undefined, NOW);
    assert(near(tiny.to - tiny.from, history.MIN_SPAN), `min span ${tiny.to - tiny.from}`);
    const huge = history.zoomRange(range, 1e6, undefined, NOW);
    assert(near(huge.to - huge.from, history.MAX_SPAN), `max span ${huge.to - huge.from}`);
    // The layout API rejects a window_seconds over 30 days, so a span that
    // could exceed it would be a save that 422s rather than a wide chart.
    assert(history.MAX_SPAN === 30 * 86400, "the ceiling drifted from the API's");
  },

  "a wobbled click is not a selection"() {
    const range = { from: NOW - 3600, to: NOW };
    assert(history.rangeFromDrag(range, 100, 103, 1000) === null, "a 3px twitch zoomed the view");
    const dragged = history.rangeFromDrag(range, 100, 300, 1000);
    assert(dragged !== null, "a 200px drag selected nothing");
    assert(near(dragged!.to - dragged!.from, 720), `selected ${dragged!.to - dragged!.from}s`);
  },

  "going to an event shows the ground either side of it"() {
    const gap = event({ ts: NOW - 4000, ts_end: NOW - 3000 });
    const range = history.rangeAround(gap, 3600, NOW);
    assert(range.from < gap.ts, "the range started inside the gap");
    assert(range.to > gap.ts_end!, "the range ended inside the gap");
    assert(near(range.to - range.from, 3000), `width ${range.to - range.from}`);
  },

  "going to an instant keeps the current width"() {
    const alert = event({ kind: "alert", ts: NOW - 5000, ts_end: null });
    const range = history.rangeAround(alert, 1800, NOW);
    assert(near(range.to - range.from, 1800), "an instant event changed the span");
    assert(range.from < alert.ts && range.to > alert.ts, "the event fell outside its own range");
  },

  "axis ticks are durations a person thinks in"() {
    for (const span of [900, 3600, 6 * 3600, 86400, 7 * 86400, 30 * 86400]) {
      const ticks = history.axisTicks({ from: NOW - span, to: NOW });
      assert(ticks.length >= 2, `a ${span}s range produced ${ticks.length} ticks`);
      assert(ticks.length <= 20, `a ${span}s range produced ${ticks.length} ticks`);
      const step = history.tickStep(span);
      assert(span / step <= 7.001, `${span}s at a ${step}s step is too many ticks`);
      assert(
        ticks.every((tick) => tick.t >= NOW - span && tick.t <= NOW),
        "a tick fell outside the range",
      );
    }
  },

  // --- markers ----------------------------------------------------------

  "five gap classes stay five, and no two look alike"() {
    const classes = ["dirty", "clean", "process", "stall", "unknown"];
    const styles = classes.map((subtype) => history.markerStyle(event({ subtype })));
    const signatures = new Set(styles.map((style) => `${style.tone}:${style.pattern}`));
    assert(signatures.size === 5, `five classes collapsed into ${signatures.size} appearances`);
    // The one pairing the brief names outright.
    const dirty = history.markerStyle(event({ subtype: "dirty" }));
    const clean = history.markerStyle(event({ subtype: "clean" }));
    assert(dirty.tone === "critical", `a crash is drawn ${dirty.tone}`);
    assert(clean.tone !== "critical", "a clean reboot is drawn as an emergency");
  },

  "an unclassified gap is never drawn as a clean one"() {
    const style = history.markerStyle(event({ subtype: null }));
    assert(style.tone === "warm", `an unclassified gap is drawn ${style.tone}`);
    assert(
      style.pattern !== history.markerStyle(event({ subtype: "clean" })).pattern,
      "an unknown gap borrowed the clean restart's appearance",
    );
  },

  "an alert is coloured by severity and never by gap subtype"() {
    const critical = history.markerStyle(
      event({ kind: "alert", subtype: "threshold", severity: "critical" }),
    );
    const warning = history.markerStyle(
      event({ kind: "alert", subtype: "baseline", severity: "warning" }),
    );
    assert(critical.tone === "critical" && warning.tone === "warm", "severity was ignored");
    assert(critical.pattern === "alert" && warning.pattern === "alert", "an alert wove itself as a gap");
  },

  "an open alert span runs to the edge rather than reading as an instant"() {
    const range = { from: NOW - 3600, to: NOW };
    const open = history.markerExtent(
      event({ kind: "alert", ts: NOW - 1800, ts_end: null }),
      range,
    );
    assert(open !== null, "an open span did not render");
    assert(near(open!.x1, 100), `an unresolved alert stopped at ${open!.x1}%`);
    assert(near(open!.x0, 50), `the start moved to ${open!.x0}%`);
  },

  "a marker outside the range is not drawn at the edge"() {
    const range = { from: NOW - 600, to: NOW };
    assert(
      history.markerExtent(event({ ts: NOW - 99999, ts_end: NOW - 90000 }), range) === null,
      "an old event was clamped onto the left edge instead of dropped",
    );
    const straddling = history.markerExtent(
      event({ ts: NOW - 99999, ts_end: NOW - 300 }),
      range,
    );
    assert(straddling !== null && near(straddling.x0, 0), "a straddling span lost its overlap");
  },

  "the legend lists only what is on screen"() {
    const events = [
      event({ id: 1, subtype: "dirty" }),
      event({ id: 2, subtype: "dirty" }),
      event({ id: 3, subtype: "clean" }),
    ];
    const legend = history.legendFor(events);
    assert(legend.length === 2, `legend listed ${legend.length} classes for two kinds`);
    assert(legend[0]!.tone === "critical", "the legend did not lead with the worst class");
    assert(history.legendFor([]).length === 0, "an empty range still drew a legend");
  },

  // --- persistence ------------------------------------------------------

  "the span persists on the document, and the window does not"() {
    const body = history.toDoc({
      channels: [{ key: CPU, thresholds: null }, { key: FAN, thresholds: null }],
      interval: 1,
      span: 6 * 3600,
    });
    assert(body.window_seconds === 6 * 3600, `span stored as ${body.window_seconds}`);
    assert(body.columns === 1, "the history view stored itself as a grid");
    assert(
      body.tiles.map((t) => t.y).join(",") === "0,1",
      "channel order was not carried by y",
    );
    assert(
      !JSON.stringify(body).includes('"from"'),
      "an absolute window leaked onto the document",
    );
  },

  "a document round-trips through the shared stack codec"() {
    const state = {
      channels: [{ key: FAN, thresholds: { warm: 400, critical: null } }],
      interval: 1,
      span: 900,
    };
    const doc: LayoutDoc = { name: "history", created_ts: 1, updated_ts: 2, ...history.toDoc(state) };
    const back = history.fromDoc(doc);
    assert(back.span === 900, `span came back as ${back.span}`);
    assert(back.channels[0]!.key === FAN, "the channel was lost");
    assert(
      back.channels[0]!.thresholds?.warm === 400,
      "a hand-set limit was flattened on the way back",
    );
  },

  "a hand-edited span outside the API's range is clamped, not sent"() {
    const doc: LayoutDoc = {
      name: "history",
      created_ts: 1,
      updated_ts: 2,
      ...history.toDoc({ channels: [], interval: 1, span: 900 }),
      window_seconds: 400 * 86400,
    };
    assert(history.fromDoc(doc).span === history.MAX_SPAN, "an absurd span survived the load");
  },

  // --- catalog ----------------------------------------------------------

  "the picker offers sensors the machine no longer reports"() {
    const live: SensorMeta[] = [
      {
        key: CPU,
        hardware: "AMD Ryzen 7 9800X3D",
        hardware_type: "cpu",
        hardware_path: "/amdcpu/0",
        sensor: "Core (Tctl/Tdie)",
        sensor_type: "Temperature",
        unit: "°C",
        value: 44.5,
        static: false,
      },
    ];
    const recorded = [
      {
        key: CPU,
        hardware: "AMD Ryzen 7 9800X3D",
        sensor: "Core (Tctl/Tdie)",
        sensor_type: "Temperature",
        unit: "°C" as const,
        samples: 10,
        first_value: 40,
        min_value: 40,
        max_value: 60,
        changed: true,
        first_seen: NOW - 9000,
        last_seen: NOW,
        static: false,
        constant_value: null,
      },
      {
        key: "Old Drive|Temperature|Drive",
        hardware: "Old Drive",
        sensor: "Drive",
        sensor_type: "Temperature",
        unit: "°C" as const,
        samples: 500,
        first_value: 30,
        min_value: 30,
        max_value: 44,
        changed: true,
        first_seen: NOW - 90000,
        last_seen: NOW - 50000,
        static: false,
        constant_value: null,
      },
    ];
    const merged = history.mergeCatalog(live, recorded);
    assert(merged.length === 2, `merged to ${merged.length} sensors`);
    const gone = merged.find((s) => s.key === "Old Drive|Temperature|Drive")!;
    assert(gone !== undefined, "a sensor with history but no live reading was dropped");
    assert(gone.hardware_type === "unknown", "a departed sensor claimed a hardware type");
    assert(
      merged.every((s) => s.value === null),
      "the history picker showed a live value",
    );
    assert(
      merged.find((s) => s.key === CPU)!.hardware_type === "cpu",
      "the live catalog did not enrich the recorded row",
    );
  },

  "a sensor too new to have stats is still offered"() {
    const live: SensorMeta[] = [
      {
        key: FAN,
        hardware: "Fans",
        hardware_type: "cooler",
        hardware_path: "/lpc/nct/0",
        sensor: "Fan #1",
        sensor_type: "Fan",
        unit: "RPM",
        value: 970,
        static: false,
      },
    ];
    const merged = history.mergeCatalog(live, []);
    assert(merged.length === 1 && merged[0]!.key === FAN, "a brand-new database offered nothing");
  },

  // --- export -----------------------------------------------------------

  "the export covers exactly what is on screen"() {
    const range = { from: NOW - 3600, to: NOW };
    const path = history.exportPath([CPU, FAN], range);
    assert(path.startsWith("/api/export?"), `export path ${path}`);
    const query = new URLSearchParams(path.slice(path.indexOf("?") + 1));
    assert(Number(query.get("from")) === range.from, "the export asked for a different start");
    assert(Number(query.get("to")) === range.to, "the export asked for a different end");
    assert(query.get("sensors") === `${CPU},${FAN}`, "the export asked for different sensors");
    // No tier: the backend picks the same one it picked for the chart, and a
    // second opinion here could only disagree with it.
    assert(!query.has("tier"), "the export pinned a tier of its own");
  },

  "the events export covers the same range"() {
    const range = { from: NOW - 60, to: NOW };
    const query = new URLSearchParams(history.eventsExportPath(range).split("?")[1]);
    assert(Number(query.get("from")) === range.from && Number(query.get("to")) === range.to,
      "the events export drifted from the window");
  },
};

let failures = 0;
for (const [name, fn] of Object.entries(tests).sort()) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${(error as Error).message}`);
  }
}
const total = Object.keys(tests).length;
console.log(`\n${total - failures}/${total} passed`);
process.exit(failures ? 1 : 0);
