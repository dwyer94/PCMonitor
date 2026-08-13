import { useEffect, useMemo, useRef, useState } from "react";
import type { SensorMeta } from "../api/types";
import { formatValue } from "../lib/format";
import { displayHardware, groupByHardware, makeMatcher } from "../lib/sensors";

interface Props {
  catalog: SensorMeta[];
  values: Record<string, number | null>;
  selected: Set<string>;
  onToggle: (key: string) => void;
  onClear: () => void;
  onClose: () => void;
  /** What the right-hand column says about a row, when the live reading is not
   *  the useful answer. The history view passes one: it is choosing what to
   *  look at in the *past*, and a column of current values there would be the
   *  only number on the page that is not about the range being shown. Left
   *  unset, every other route keeps the live value it has always had. */
  describe?: (sensor: SensorMeta) => { value: string; unit: string };
}

export function SensorPicker({
  catalog,
  values,
  selected,
  onToggle,
  onClear,
  onClose,
  describe,
}: Props) {
  const [query, setQuery] = useState("");
  const [showStatic, setShowStatic] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const staticCount = useMemo(() => catalog.filter((s) => s.static).length, [catalog]);

  const groups = useMemo(() => {
    const matches = makeMatcher(query);
    // Static sensors are configuration constants — `Critical Temperature`,
    // `Thermal Sensor High Limit` — and hiding them is the difference between
    // a 242-row list and a usable one. Classification is provisional on the
    // backend and reverts the moment a sensor moves, and every snapshot
    // rebuilds this catalog, so the hidden set changes underfoot by design.
    const visible = catalog.filter((s) => (showStatic || !s.static) && matches(s));
    return groupByHardware(visible);
  }, [catalog, query, showStatic]);

  const shown = groups.reduce((total, group) => total + group.sensors.length, 0);

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="picker" aria-label="sensor picker">
        <header className="picker-head">
          <h2 className="label">Channels</h2>
          <button className="chip" onClick={onClose} title="close (esc)">
            close
          </button>
        </header>

        <div className="picker-search">
          <input
            ref={searchRef}
            type="search"
            value={query}
            placeholder={`search ${catalog.length} sensors`}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        <div className="picker-filters">
          <label className="picker-toggle">
            <input
              type="checkbox"
              checked={showStatic}
              onChange={(event) => setShowStatic(event.target.checked)}
            />
            <span className="label">show constants</span>
          </label>
          <span className="label picker-count">
            <span className="num">{shown}</span> of <span className="num">{catalog.length}</span>
            {staticCount > 0 && !showStatic && (
              <>
                {" · "}
                <span className="num">{staticCount}</span> constant
              </>
            )}
          </span>
        </div>

        <div className="picker-list">
          {groups.length === 0 && <p className="label picker-empty">nothing matches</p>}
          {groups.map((group) => (
            <section key={group.hardware} className="picker-group">
              <h3 className="label picker-group-head">
                <span title={group.hardware}>{displayHardware(group.hardware)}</span>
                <span className="picker-group-type">{group.hardwareType}</span>
              </h3>
              {group.sensors.map((sensor) => {
                const live = sensor.key in values ? values[sensor.key]! : sensor.value;
                const described = describe?.(sensor);
                return (
                  <button
                    key={sensor.key}
                    className="picker-row"
                    data-on={selected.has(sensor.key) || undefined}
                    data-static={sensor.static || undefined}
                    onClick={() => onToggle(sensor.key)}
                    title={sensor.key}
                  >
                    <span className="picker-mark" aria-hidden="true" />
                    <span className="picker-name">{sensor.sensor}</span>
                    <span className="label picker-type">{sensor.sensor_type}</span>
                    <span className="num picker-value">
                      {described ? described.value : formatValue(live, sensor.unit, sensor.sensor_type)}
                    </span>
                    <span className="label picker-unit">
                      {described ? described.unit : sensor.unit}
                    </span>
                  </button>
                );
              })}
            </section>
          ))}
        </div>

        <footer className="picker-foot">
          <span className="label">
            <span className="num">{selected.size}</span> selected
          </span>
          <button className="chip" onClick={onClear} disabled={selected.size === 0}>
            clear all
          </button>
        </footer>
      </aside>
    </>
  );
}
