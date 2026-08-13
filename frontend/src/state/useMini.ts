import { useCallback, useMemo, useRef } from "react";
import type { SensorMeta } from "../api/types";
import type { MiniState } from "../lib/mini";
import { DEFAULT_INTERVAL, STARTER_ROWS, fromDoc, moveChannel, toDoc } from "../lib/mini";
import { suggestChannels } from "../lib/starter";
import { useLayoutDoc } from "./useLayoutDoc";

export type { Channel } from "../lib/mini";
export type { MiniState } from "../lib/mini";
export { INTERVAL_CHOICES } from "../lib/mini";
export type { LayoutStatus, SaveStatus } from "./useLayoutDoc";

const VIEW = "mini";

const INITIAL: MiniState = { channels: [], interval: DEFAULT_INTERVAL };

/** The compact window's channel list, owned by the backend.
 *
 * Its own document under the name `mini` — the third and last of the views
 * layouts were keyed by name for in step 5. The selection genuinely differs
 * from the other two: the dashboard is a wall, the phone is six big numbers,
 * and this is the handful worth keeping on top of everything else all day.
 *
 * The load-and-save rules, including the one about a 404 being the only thing
 * that grants permission to write, live in `useLayoutDoc` and are shared with
 * both other views rather than restated here. That was the argument for
 * extracting them in step 6, and this is the third caller it was extracted for.
 *
 * **Window geometry is deliberately not in here.** It is not layout: it belongs
 * to the shell, not the server, and lives in the Electron app's own store. See
 * `electron/geometry.js` for the reasoning, which is worth reading before
 * anyone is tempted to move it.
 */
export function useMini() {
  /** True only when the server confirmed this view has never been saved. A
   *  window with an empty list someone chose stays empty. */
  const maySeedRef = useRef(false);

  const { state, setState, status, saveStatus, saveError, retry } = useLayoutDoc<MiniState>({
    view: VIEW,
    initial: INITIAL,
    fromDoc,
    toDoc,
    onMissing: () => {
      // Nothing to migrate: `/mini` has never existed before, so there is no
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

export type Mini = ReturnType<typeof useMini>;
