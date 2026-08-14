import type { SensorMeta } from "../api/types";

export type StarterMode = "readout" | "sparkline";

export interface StarterChannel {
  key: string;
  mode: StarterMode;
}

/** Pick a first-run channel set from whatever this machine actually reports.
 *
 * Hard-coding `AMD Ryzen 7 9800X3D|Temperature|Core (Tctl/Tdie)` would work
 * exactly once, on this machine, until the CPU is replaced. Everything below
 * selects by hardware type and sensor type with a name preference, so a
 * different machine gets a sensible starting point rather than eight empty
 * tiles. This is also why the backend seeds no layout of its own: it would
 * have to name sensors to do it.
 *
 * **One heuristic, two views.** The dashboard packs these into rectangles and
 * the phone stacks them; both start from this list. Two lists would drift, and
 * the drift would be invisible — nobody compares their first run on a desktop
 * against their first run on a phone, so a phone that quietly stopped showing
 * GPU temperature would go unnoticed for months. `mode` is advisory: `/m`
 * ignores it, because a stacked list of large numbers is what the brief asks
 * that route to be.
 */
export function suggestChannels(catalog: SensorMeta[]): StarterChannel[] {
  const pick = (
    hardwareType: SensorMeta["hardware_type"] | SensorMeta["hardware_type"][],
    sensorType: string,
    prefer: string[] = [],
    filter?: (s: SensorMeta) => boolean,
  ): SensorMeta | undefined => {
    const wanted = Array.isArray(hardwareType) ? hardwareType : [hardwareType];
    const candidates = catalog.filter(
      (s) =>
        wanted.includes(s.hardware_type) &&
        s.sensor_type === sensorType &&
        !s.static &&
        (!filter || filter(s)),
    );
    for (const needle of prefer) {
      const hit = candidates.find((s) => s.sensor.toLowerCase().includes(needle));
      if (hit) return hit;
    }
    return candidates[0];
  };

  const chosen: Array<[SensorMeta | undefined, StarterMode]> = [
    [pick("cpu", "Temperature", ["tctl", "tdie", "package", "core"]), "sparkline"],
    [pick("gpu", "Temperature", ["core", "hot", "junction"]), "sparkline"],
    [pick("cpu", "Load", ["total"]), "readout"],
    [pick("gpu", "Load", ["core", "gpu"]), "readout"],
    // Only a fan that is actually turning. Five chassis headers here are
    // unpopulated and the GPU idles fan-stopped, so "the first Fan sensor"
    // would very likely put a permanent 0 RPM on the starter set.
    // Fans belong to whatever owns the header — a SuperIO chip or the GPU —
    // and only a standalone AIO node reports as `cooler`, so all three count.
    [pick(["superio", "cooler", "gpu"], "Fan", [], (s) => s.value !== null && s.value > 0), "readout"],
    [pick("derived", "Power", ["total"]), "sparkline"],
    // Physical memory, not the page file: LHM reports both as `memory | Load |
    // Memory`, and "Virtual Memory" sorts first.
    [pick("memory", "Load", ["memory", "used"], (s) => !/virtual/i.test(s.hardware)), "readout"],
    [pick("cpu", "Power", ["package"]), "readout"],
  ];

  const seen = new Set<string>();
  const channels: StarterChannel[] = [];
  for (const [sensor, mode] of chosen) {
    if (!sensor || seen.has(sensor.key)) continue;
    seen.add(sensor.key);
    channels.push({ key: sensor.key, mode });
  }
  return channels;
}
