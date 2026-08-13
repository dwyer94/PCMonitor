import { useCallback, useMemo, useRef } from "react";
import type { SensorMeta } from "../api/types";
import type { PhoneState } from "../lib/phone";
import { DEFAULT_INTERVAL, STARTER_ROWS, fromDoc, moveChannel, toDoc } from "../lib/phone";
import { suggestChannels } from "../lib/starter";
import { useLayoutDoc } from "./useLayoutDoc";

export type { Channel, PhoneState } from "../lib/phone";
export { INTERVAL_CHOICES } from "../lib/phone";
export type { LayoutStatus, SaveStatus } from "./useLayoutDoc";

const VIEW = "m";

const INITIAL: PhoneState = { channels: [], interval: DEFAULT_INTERVAL };

/** The phone view's channel list, owned by the backend.
 *
 * Its own document under the name `m`, which is why layouts were keyed by view
 * in step 5. The phone's selection is not the dashboard's — the whole point of
 * this route is a handful of numbers rather than a wall of them — and one
 * shared document could not hold both. The load-and-save rules, including the
 * one about a 404 being the only thing that grants permission to write, live
 * in `useLayoutDoc` and are shared with the dashboard rather than restated.
 */
export function usePhone() {
  /** True only when the server confirmed this view has never been saved. A
   *  phone with an empty list someone chose stays empty. */
  const maySeedRef = useRef(false);

  const { state, setState, status, saveStatus, saveError, retry } = useLayoutDoc<PhoneState>({
    view: VIEW,
    initial: INITIAL,
    fromDoc,
    toDoc,
    onMissing: () => {
      // Nothing to migrate: `/m` has never existed before, so there is no
      // browser-local document from an earlier step to rescue.
      maySeedRef.current = true;
      return null;
    },
  });

  const seedFrom = useCallback(
    (catalog: SensorMeta[]) => {
      if (status !== "ready" || !maySeedRef.current || catalog.length === 0) return;
      maySeedRef.current = false;
      setState((prev) =>
        prev.channels.length > 0
          ? prev
          : {
              ...prev,
              channels: suggestChannels(catalog)
                .slice(0, STARTER_ROWS)
                .map((channel) => ({ key: channel.key, thresholds: null })),
            },
      );
    },
    [status, setState],
  );

  const toggle = useCallback(
    (key: string) => {
      setState((prev) =>
        prev.channels.some((c) => c.key === key)
          ? { ...prev, channels: prev.channels.filter((c) => c.key !== key) }
          : { ...prev, channels: [...prev.channels, { key, thresholds: null }] },
      );
    },
    [setState],
  );

  const remove = useCallback(
    (key: string) => {
      setState((prev) => ({ ...prev, channels: prev.channels.filter((c) => c.key !== key) }));
    },
    [setState],
  );

  /** Move a row one place up or down.
   *
   * Order is the only arrangement this view has, and it matters: the row read
   * first should be the one worth reading first. Drag-to-reorder was not
   * built, because on a phone that gesture competes with the scroll it sits
   * inside — two buttons are unambiguous and work one-handed. */
  const move = useCallback(
    (key: string, delta: number) => {
      setState((prev) => ({ ...prev, channels: moveChannel(prev.channels, key, delta) }));
    },
    [setState],
  );

  const clear = useCallback(() => {
    maySeedRef.current = false;
    setState((prev) => ({ ...prev, channels: [] }));
  }, [setState]);

  const setInterval = useCallback(
    (interval: number) => setState((prev) => ({ ...prev, interval })),
    [setState],
  );

  const keys = useMemo(() => state.channels.map((c) => c.key), [state.channels]);
  const selected = useMemo(() => new Set(keys), [keys]);

  return {
    ...state,
    status,
    saveStatus,
    saveError,
    keys,
    selected,
    seedFrom,
    toggle,
    remove,
    move,
    clear,
    setInterval,
    retry,
  };
}

export type Phone = ReturnType<typeof usePhone>;
