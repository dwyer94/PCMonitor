import type { HardwareType, SensorMeta } from "../api/types";

/** Reading order for the picker: the things this dashboard exists to watch
 *  first, the accounting last. Derived sits high because those sensors are the
 *  ones the drift rules key on. */
const HARDWARE_RANK: Record<HardwareType, number> = {
  cpu: 0,
  gpu: 1,
  derived: 2,
  cooler: 3,
  memory: 4,
  superio: 5,
  motherboard: 6,
  storage: 7,
  psu: 8,
  battery: 9,
  network: 10,
  unknown: 11,
};

export interface HardwareGroup {
  hardware: string;
  hardwareType: HardwareType;
  sensors: SensorMeta[];
}

/** LHM reads DIMM names straight out of SPD, and one module on this machine
 *  reports `Micron Technology - CP16G64C38U5W.M8D3?> } (#3)`. Only unprintable
 *  bytes are folded to whitespace and collapsed; the visible junk is genuinely
 *  what the module reports, and inventing a rule to delete `?>` would risk
 *  deleting something real on the next machine. */
export function displayHardware(name: string): string {
  let out = "";
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    // C0 controls, DEL, and the replacement character a bad SPD byte decodes to.
    out += code < 0x20 || code === 0x7f || code === 0xfffd ? " " : ch;
  }
  return out.replace(/s+/g, " ").trim();
}

export function groupByHardware(sensors: SensorMeta[]): HardwareGroup[] {
  const groups = new Map<string, HardwareGroup>();
  for (const sensor of sensors) {
    let group = groups.get(sensor.hardware);
    if (!group) {
      group = {
        hardware: sensor.hardware,
        hardwareType: sensor.hardware_type,
        sensors: [],
      };
      groups.set(sensor.hardware, group);
    }
    group.sensors.push(sensor);
  }
  const ordered = [...groups.values()];
  ordered.sort((a, b) => {
    const rank = (HARDWARE_RANK[a.hardwareType] ?? 99) - (HARDWARE_RANK[b.hardwareType] ?? 99);
    return rank !== 0 ? rank : a.hardware.localeCompare(b.hardware);
  });
  for (const group of ordered) {
    group.sensors.sort(
      (a, b) =>
        a.sensor_type.localeCompare(b.sensor_type) ||
        a.sensor.localeCompare(b.sensor, undefined, { numeric: true }),
    );
  }
  return ordered;
}

/** Every whitespace-separated term must appear somewhere in the sensor's
 *  identity. With 242 sensors, `cpu temp` needs to work as a search; a single
 *  substring match over the whole key does not do that. */
export function makeMatcher(query: string): (sensor: SensorMeta) => boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return () => true;
  return (sensor) => {
    const haystack =
      `${sensor.hardware} ${sensor.sensor} ${sensor.sensor_type} ${sensor.hardware_type} ${sensor.unit}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  };
}

/** `hardware | sensor_type | sensor`. Split for display only — never build a
 *  key by concatenation on this side, the backend owns that format. */
export function splitKey(key: string): { hardware: string; type: string; sensor: string } {
  const parts = key.split("|");
  return {
    hardware: parts[0] ?? "",
    type: parts[1] ?? "",
    sensor: parts.slice(2).join("|"),
  };
}
