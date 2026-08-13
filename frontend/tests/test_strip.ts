/** Strip-chart tests.
 *
 * Run directly, no test framework — Node strips the types itself:
 *
 *     cd frontend && node tests/test_strip.ts
 *
 * The strip is the one chart here with no axis, no labels and no legend
 * entries, so nothing on screen would contradict it if the arithmetic behind a
 * height were wrong. Everything that decides what a height *means* is asserted
 * here: which sensors it carries, that the scale is fixed rather than derived
 * from the data, that a reading past the band is compressed rather than clipped
 * or clamped, and that the bucket ring keeps absence and a hole in time apart.
 *
 * The last of those is the one step 8 learned the hard way on `/history`: a
 * chart that draws through a gap is a fabricated measurement, and no fixture
 * produces that shape by accident.
 */

import type { SensorMeta, Unit } from "../src/api/types.ts";
import type { Bucket } from "../src/lib/strip.ts";
import {
  BAND_EDGES,
  STRIP_BUCKET_SECONDS,
  addSample,
  bandFor,
  bandLegend,
  bucketSeries,
  bucketStart,
  centreOf,
  plotY,
  stripChannels,
  trimBuckets,
} from "../src/lib/strip.ts";
import { maxStepFor, segments } from "../src/lib/series.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function close(a: number, b: number, tolerance = 1e-9): boolean {
  return Math.abs(a - b) <= tolerance;
}

let seq = 0;
function sensor(
  hardware: string,
  hardwareType: SensorMeta["hardware_type"],
  sensorType: string,
  name: string,
  unit: Unit,
  options: { static?: boolean; value?: number | null } = {},
): SensorMeta {
  seq++;
  return {
    key: `${hardware}|${sensorType}|${name}`,
    hardware,
    hardware_type: hardwareType,
    hardware_path: `/${hardwareType}/${seq}`,
    sensor: name,
    sensor_type: sensorType,
    unit,
    value: options.value ?? 42,
    static: options.static ?? false,
  };
}

/** A catalog shaped like this machine's: the sensors that matter, the
 *  datasheet constants LHM reports alongside them, and the workload sensors
 *  the strip deliberately leaves out. */
function catalog(): SensorMeta[] {
  return [
    sensor("AMD Ryzen 7 9800X3D", "cpu", "Temperature", "Core (Tctl/Tdie)", "°C"),
    sensor("AMD Ryzen 7 9800X3D", "cpu", "Temperature", "CCD1 (Tdie)", "°C"),
    sensor("NVIDIA GeForce RTX 5080", "gpu", "Temperature", "GPU Core", "°C"),
    sensor("Fans", "cooler", "Fan", "Fan #1", "RPM", { value: 1100 }),
    sensor("Fans", "cooler", "Fan", "Fan #2", "RPM", { value: 1259 }),
    // Never turns. Classified static, and therefore not on the strip — the fan
    // alarm is a backend rule against the live frame, not this chart.
    sensor("Fans", "cooler", "Fan", "Fan #5", "RPM", { value: 0, static: true }),
    // Datasheet constants. LHM calls all four of these temperature sensors.
    sensor("Micron", "memory", "Temperature", "Thermal Sensor High Limit", "°C", { static: true }),
    sensor("Micron", "memory", "Temperature", "Temperature Sensor Resolution", "°C", { static: true }),
    sensor("Samsung SSD 990", "storage", "Temperature", "Critical Temperature", "°C", { static: true }),
    sensor("Samsung SSD 990", "storage", "Temperature", "Composite Temperature", "°C"),
    // Workload, not condition. All excluded by type.
    sensor("AMD Ryzen 7 9800X3D", "cpu", "Load", "CPU Core #1", "%"),
    sensor("AMD Ryzen 7 9800X3D", "cpu", "Load", "CPU Total", "%"),
    sensor("AMD Ryzen 7 9800X3D", "cpu", "Power", "Package", "W"),
    sensor("AMD Ryzen 7 9800X3D", "cpu", "Clock", "Core #1", "MHz"),
    sensor("ITE IT8696E", "superio", "Voltage", "Vcore", "V"),
  ];
}

const tests: Record<string, () => void> = {
  "the strip carries temperatures and fans and nothing else"() {
    const keys = stripChannels(catalog()).map((c) => c.key);
    const types = new Set(keys.map((k) => k.split("|")[1]));
    assert(
      [...types].sort().join(",") === "Fan,Temperature",
      `the strip picked up other sensor types: ${[...types].sort()}`,
    );
    // Named explicitly, because "workload rather than condition" is the whole
    // argument and a future edit that quietly re-adds Load would pass any
    // count-based assertion.
    for (const excluded of ["CPU Total", "Package", "Core #1", "Vcore"]) {
      assert(
        !keys.some((k) => k.endsWith(`|${excluded}`)),
        `${excluded} reached the strip; it moves with what the machine is doing`,
      );
    }
  },

  "static sensors are excluded, which is what drops the datasheet constants"() {
    const keys = stripChannels(catalog()).map((c) => c.key);
    for (const constant of [
      "Thermal Sensor High Limit",
      "Temperature Sensor Resolution",
      "Critical Temperature",
    ]) {
      assert(
        !keys.some((k) => k.endsWith(`|${constant}`)),
        `${constant} is a datasheet number, not a reading, and it reached the strip`,
      );
    }
    assert(
      keys.some((k) => k.endsWith("|Composite Temperature")),
      "the SSD's real temperature was dropped along with its limits",
    );
    assert(
      !keys.some((k) => k.endsWith("|Fan #5")),
      "a permanently stopped fan header reached the strip",
    );
  },

  "channels are ordered by hardware, so the cap is stable"() {
    // Overlaid traces have no visible order, but the 48-channel cap does — and
    // a cap that dropped a different sensor each poll would make traces blink.
    const first = stripChannels(catalog()).map((c) => c.key).join("|");
    const shuffled = catalog().reverse();
    assert(
      stripChannels(shuffled).map((c) => c.key).join("|") === first,
      "the channel order depended on the order the catalog arrived in",
    );
    assert(
      stripChannels(catalog())[0]!.key.startsWith("AMD Ryzen"),
      "the CPU did not sort first",
    );
  },

  "an empty catalog is an empty strip, not a crash"() {
    assert(stripChannels([]).length === 0, "channels appeared from nowhere");
    assert(bandLegend([]).length === 0, "a legend was written for no channels");
  },

  "the scale is fixed by unit and never derived from the data"() {
    // The whole point. A chart that rescales to whatever it holds draws a 0.2
    // degree wobble and a 20 degree climb identically.
    assert(bandFor("°C") === 10, `°C band moved: ${bandFor("°C")}`);
    assert(bandFor("RPM") === 400, `RPM band moved: ${bandFor("RPM")}`);
    // Same sensor, same shape, ten times the magnitude — different heights.
    const small = plotY(51, 50, bandFor("°C"));
    const large = plotY(60, 50, bandFor("°C"));
    assert(small > large, "a larger departure did not draw further from centre");
    assert(!close(small, large), "two very different departures drew at the same height");
  },

  "the legend names every unit on screen, once"() {
    const legend = bandLegend(stripChannels(catalog()));
    assert(
      legend.join(" · ") === "±10 °C · ±400 RPM",
      `the legend does not describe the scale: ${legend.join(" · ")}`,
    );
  },

  "the centre of the band is the median, not the mean"() {
    // A load spike drags a mean and barely touches a median, and that is what
    // stops an excursion from redefining "normal" for the rest of the hour.
    // Not that the centre cannot move — adding samples moves any median — but
    // that it moves by a fraction of what the mean moves by.
    const quiet = [50, 50, 51, 50, 50, 50, 51];
    const spiked = [...quiet, 95, 96, 97];
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

    assert(centreOf(quiet) === 50, `median of a quiet hour: ${centreOf(quiet)}`);
    const drift = Math.abs(centreOf(spiked)! - centreOf(quiet)!);
    const meanDrift = Math.abs(mean(spiked) - mean(quiet));
    assert(drift <= 1, `a three-sample spike moved the centre by ${drift}`);
    assert(
      drift * 5 < meanDrift,
      `the centre is barely more robust than a mean would be: ${drift} vs ${meanDrift}`,
    );
    // And in band terms it is small: a full band of °C is 10, so this is a
    // twentieth of the plot rather than a visible jump.
    assert(
      Math.abs(plotY(50, centreOf(spiked)!, bandFor("°C")) - 50) < 3,
      "the spike shifted every quiet trace visibly",
    );
  },

  "a series with nothing real in it has no normal"() {
    assert(centreOf([]) === null, "an empty series was given a normal");
    assert(centreOf([null, null]) === null, "a series of absences was given a normal");
    assert(centreOf([null, 7, null]) === 7, "absence was counted as a sample");
  },

  "the centre of the band is where a sensor at its own normal draws"() {
    assert(close(plotY(50, 50, 10), 50), `a sensor at its median did not draw at centre`);
  },

  "the band edges are where the scale stops being linear"() {
    assert(close(plotY(60, 50, 10), BAND_EDGES[0]), "a full band above centre missed the top edge");
    assert(close(plotY(40, 50, 10), BAND_EDGES[1]), "a full band below centre missed the bottom edge");
    // Linear inside: half a band is half the distance to the edge.
    assert(close(plotY(55, 50, 10), 37.5), `inside the band is not linear: ${plotY(55, 50, 10)}`);
  },

  "beyond the band a trace is compressed, never clipped and never clamped"() {
    // Clipping makes the one sensor that has gone badly wrong invisible.
    // Clamping pins it flat against the edge, where it is indistinguishable
    // from a calm sensor sitting high — two opposite states drawn as one shape.
    const two = plotY(70, 50, 10);
    const three = plotY(80, 50, 10);
    const ten = plotY(150, 50, 10);
    assert(two < BAND_EDGES[0], "a reading past the band did not move past the edge");
    assert(three < two && ten < three, "an over-range trace stopped moving; it was clamped");
    for (const y of [two, three, ten, plotY(1e6, 50, 10)]) {
      assert(y > 0 && y < 100, `an over-range trace left the chart entirely: y=${y}`);
    }
    // Continuous in slope at the seam, so there is no visible kink where the
    // measurement ends and the compression begins.
    assert(
      Math.abs(plotY(60.001, 50, 10) - plotY(59.999, 50, 10)) < 0.01,
      "the trace kinks at the band edge",
    );
  },

  "the compression is symmetric"() {
    for (const d of [1, 5, 12, 40, 400]) {
      assert(
        close(plotY(50 + d, 50, 10) - 50, -(plotY(50 - d, 50, 10) - 50), 1e-9),
        `a departure of ${d} drew differently up and down`,
      );
    }
  },

  "a zero band does not divide by zero"() {
    // Only reachable through a hand-edited unit table, but a NaN here would be
    // an invisible path attribute and a trace that silently vanishes.
    assert(Number.isFinite(plotY(60, 50, 0)), "a zero band produced a non-finite height");
  },

  "samples fold into buckets and the bucket's value is their mean"() {
    const buckets: Bucket[] = [];
    for (const [t, v] of [
      [1000, 10],
      [1005, 20],
      [1009, 30],
      [1010, 7],
    ] as Array<[number, number]>) {
      addSample(buckets, t, v, STRIP_BUCKET_SECONDS);
    }
    const series = bucketSeries(buckets);
    assert(series.ts.join(",") === "1000,1010", `bucket boundaries: ${series.ts}`);
    assert(series.values[0] === 20, `bucket mean: ${series.values[0]}`);
    assert(series.values[1] === 7, `second bucket: ${series.values[1]}`);
  },

  "a bucket of nothing but absences is absence, not zero"() {
    // The distinction the whole chart rests on. A mean of no samples is not 0
    // RPM — and on a fan, 0 RPM is the alarm.
    const buckets: Bucket[] = [];
    addSample(buckets, 1000, null, STRIP_BUCKET_SECONDS);
    addSample(buckets, 1003, null, STRIP_BUCKET_SECONDS);
    const series = bucketSeries(buckets);
    assert(series.values.length === 1, `absences did not open a bucket: ${series.values.length}`);
    assert(series.values[0] === null, `an empty bucket read as ${series.values[0]}`);
  },

  "absence and a hole in time break a trace differently"() {
    // Two different failures with two different shapes, and neither may be
    // drawn through. Absence leaves a bucket behind; a backend that was not
    // running leaves nothing at all, and only `maxStep` can see that one.
    const buckets: Bucket[] = [];
    addSample(buckets, 1000, 50, STRIP_BUCKET_SECONDS);
    addSample(buckets, 1010, null, STRIP_BUCKET_SECONDS); // sensor dropped out
    addSample(buckets, 1020, 51, STRIP_BUCKET_SECONDS);
    // ...then the backend stopped for five minutes.
    addSample(buckets, 1320, 52, STRIP_BUCKET_SECONDS);
    addSample(buckets, 1330, 52, STRIP_BUCKET_SECONDS);

    const { ts, values } = bucketSeries(buckets);
    const runs = segments(ts, values, maxStepFor(ts, STRIP_BUCKET_SECONDS));
    assert(runs.length === 3, `expected three runs across the two holes, got ${runs.length}`);
    assert(
      runs.every((run) => run.every(([, v]) => Number.isFinite(v))),
      "a run carried an absence",
    );
    // And the gap really is a gap: no run spans both sides of it.
    assert(
      !runs.some((run) => run[0]![0] < 1300 && run[run.length - 1]![0] > 1300),
      "a trace was drawn straight across five minutes that were never recorded",
    );
  },

  "a bucket that has closed is not reopened by a late sample"() {
    // One frame can arrive out of order right after a reseed, while the history
    // fetch was in flight. Appending it would put the axis out of order, and
    // everything downstream assumes it is not.
    const buckets: Bucket[] = [];
    addSample(buckets, 1000, 50, STRIP_BUCKET_SECONDS);
    addSample(buckets, 1020, 51, STRIP_BUCKET_SECONDS);
    addSample(buckets, 1005, 99, STRIP_BUCKET_SECONDS);
    const { ts, values } = bucketSeries(buckets);
    assert(ts.join(",") === "1000,1020", `axis went out of order: ${ts}`);
    assert(values[0] === 50, `a late sample was folded into a closed bucket: ${values[0]}`);
  },

  "buckets scroll off the front and the ring stays bounded"() {
    const buckets: Bucket[] = [];
    for (let t = 0; t < 7200; t += 1) addSample(buckets, t, 50, STRIP_BUCKET_SECONDS);
    assert(buckets.length === 720, `one bucket per 10s over 7200s: ${buckets.length}`);
    trimBuckets(buckets, 3600);
    assert(buckets.length === 360, `after trimming to an hour: ${buckets.length}`);
    assert(buckets[0]!.t === 3600, `trimmed to the wrong boundary: ${buckets[0]!.t}`);
    trimBuckets(buckets, 0);
    assert(buckets.length === 360, "trimming to a cutoff already past dropped rows");
    trimBuckets(buckets, 1e12);
    assert(buckets.length === 0, "a cutoff past every bucket left some behind");
  },

  "bucket boundaries are absolute, so seed and live tail share one grid"() {
    // Not relative to whenever the page happened to open. If they were, the
    // seam between the seeded hour and the live tail would be a bucket of some
    // other width, and the median step that decides what counts as a hole
    // would be measured across it.
    assert(bucketStart(1786659267.778, 10) === 1786659260, "bucket start is not quantised");
    assert(bucketStart(1786659260, 10) === 1786659260, "an exact boundary moved");
    assert(bucketStart(0.5, 10) === 0, "a bucket before the epoch went the wrong way");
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
