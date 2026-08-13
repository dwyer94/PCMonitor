import { useEffect, useRef, useState } from "react";
import type { AlertRecord } from "../api/useLiveFeed";
import type { ShellState } from "../lib/shell";
import { shell } from "../lib/shell";

/** The shell's own state, or null in a browser tab.
 *
 * Pushed rather than polled: everything on it changes because *the shell*
 * changed it — a window was pinned, the login item was toggled, the hotkey
 * failed to register — so there is nothing here a timer would learn first.
 */
export function useShellState(): ShellState | null {
  const [state, setState] = useState<ShellState | null>(null);

  useEffect(() => {
    const bridge = shell();
    if (!bridge) return;
    let live = true;
    bridge.getState().then((initial) => {
      if (live) setState(initial);
    });
    const off = bridge.onState((next) => {
      if (live) setState(next);
    });
    return () => {
      live = false;
      off();
    };
  }, []);

  return state;
}

/** Hand alerts arriving on the WebSocket to the shell's native notifier.
 *
 * **A convenience on top, and never the delivery mechanism.** The backend
 * evaluates every rule whether or not anything is open, writes the event row,
 * and pushes to ntfy — so closing this app costs a toast on this screen and
 * nothing else. That ordering is the reason this hook is four lines of state:
 * if it fails, misfires or is never mounted, no alert is lost.
 *
 * Every window runs it, including `/mini`, and both will report the same alert
 * from their own sockets. Deduplication is the *main process's* job rather than
 * this one's, because only the main process can see both — see
 * `electron/notifications.js`. What this side guarantees is a stable key to
 * dedupe on: the rule, the event and the backend's own timestamp, none of which
 * are per-window.
 */
export function useShellNotifications(alerts: AlertRecord[]): void {
  // Local ids are a per-window monotonic counter, so this only says "newer than
  // anything this window has already handed over". It cannot and need not mean
  // anything to the other window.
  const highest = useRef(0);

  useEffect(() => {
    const bridge = shell();
    if (!bridge || alerts.length === 0) return;
    const fresh = alerts.filter((alert) => alert.id > highest.current);
    if (fresh.length === 0) return;
    highest.current = Math.max(...fresh.map((alert) => alert.id));

    // Oldest first, so a burst arrives in the order it happened.
    for (const alert of [...fresh].reverse()) {
      bridge.notify({
        key: `${alert.event}:${alert.ruleId}:${alert.ts}`,
        // The rule's name is the operator's own sentence about what went
        // wrong; the engine's message carries the number that proves it.
        title:
          alert.event === "resolved"
            ? `Resolved · ${alert.ruleName}`
            : alert.event === "test"
              ? `Test · ${alert.ruleName}`
              : alert.ruleName,
        body: alert.message,
        // A resolution is not a warning about anything, so it goes out silent
        // whatever the rule's own severity is. Buzzing for good news is how an
        // alert channel gets muted.
        severity: alert.event === "fired" ? alert.severity : "info",
      });
    }
  }, [alerts]);
}
