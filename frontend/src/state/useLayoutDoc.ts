import { useCallback, useEffect, useRef, useState } from "react";
import { LayoutMissing, Unauthorized, fetchLayout, saveLayout } from "../api/rest";
import type { LayoutDoc } from "../api/types";

/** Where a view's layout came from, and whether it is safe to write one back. */
export type LayoutStatus = "loading" | "ready" | "unavailable";
export type SaveStatus = "clean" | "saving" | "failed";

export type LayoutBody = Omit<LayoutDoc, "name" | "created_ts" | "updated_ts">;

/** How long a change has to settle before it is written back.
 *
 * Not debouncing a gesture — only a finished gesture reaches here — but the
 * *operator*, who tends to make several adjustments in a row. Long enough to
 * collapse a burst into one write, short enough that closing the tab a second
 * after the last change still keeps it. */
const SAVE_DEBOUNCE_MS = 700;

interface Options<T> {
  /** The document name. One per view: `dashboard`, `m`, later `mini`. */
  view: string;
  initial: T;
  fromDoc: (doc: LayoutDoc) => T;
  toDoc: (state: T) => LayoutBody;
  /** What to adopt when the view has **never been saved** — the 404, and only
   *  the 404. Returning null means "start from `initial`". This is where the
   *  dashboard migrates its step-4 localStorage document; the phone has
   *  nothing to migrate and does not pass one. */
  onMissing?: () => T | null;
  /** Ran after a save lands. The dashboard uses it to record that the legacy
   *  migration is finally safe to mark done. */
  onSaved?: () => void;
}

/** One view's layout, owned by the backend.
 *
 * **The rule this exists to hold in one place: a layout is only written when
 * one was successfully read, or when the server said there is none.** A failed
 * GET is not an empty layout. If it were, a backend briefly unreachable at page
 * load would be handed a starter set the moment the socket came back, written
 * straight over a perfectly good saved arrangement.
 *
 * That is why this is a shared hook rather than a pattern copied per view.
 * There are three views in the finished design and the rule is subtle enough
 * that three implementations would mean at least one of them being wrong — and
 * being wrong here is silent, and costs the operator their layout rather than
 * throwing anything.
 *
 * A 401 lands in the same branch as any other failure, deliberately: "I was not
 * allowed to find out whether there is a layout" is not "there is no layout".
 */
export function useLayoutDoc<T>({ view, initial, fromDoc, toDoc, onMissing, onSaved }: Options<T>) {
  const [state, setState] = useState<T>(initial);
  const [status, setStatus] = useState<LayoutStatus>("loading");
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("clean");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  /** The document last known to be on the server, serialised. Anything equal to
   *  it needs no saving — which is what stops the initial load from
   *  immediately writing itself back. */
  const savedRef = useRef<string | null>(null);
  const statusRef = useRef<LayoutStatus>("loading");
  statusRef.current = status;

  /** Identifies the load whose answer is still wanted.
   *
   * **Not a per-effect `cancelled` flag, and this is the bug that found it.**
   * The load effect re-runs whenever `attempt` changes, and most of those runs
   * bail out immediately because a layout is already loaded. With a closure
   * flag, the *cleanup* of the previous run still fired and discarded the
   * answer to a fetch that was still in flight — while the run that replaced
   * it returned without starting a new one. The result was a view stuck on
   * "loading" forever, reached by nothing more exotic than the live socket
   * opening before the layout GET came back.
   *
   * Incrementing only when a fetch is actually issued means a bail-out cannot
   * invalidate anything, and a real re-fetch still supersedes an older one. */
  const requestRef = useRef(0);

  // Held in refs so a caller can pass inline closures without the load and
  // save effects re-running on every render.
  const codec = useRef({ fromDoc, toDoc, onMissing, onSaved });
  codec.current = { fromDoc, toDoc, onMissing, onSaved };

  /** Try the backend again — called when the live socket reopens.
   *
   * Two different recoveries, both of which matter. A layout that never loaded
   * has to be fetched before the view can be written to at all. A layout that
   * loaded but failed to *save* has a good arrangement sitting in memory and
   * nowhere else, and re-running the save effect is what gets it onto disk
   * without the operator having to nudge something first. */
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  // --- load ------------------------------------------------------------
  useEffect(() => {
    // Never re-fetch over a layout that is already loaded: what is in memory
    // may contain changes not yet written, and replacing it with the server's
    // older copy would discard exactly the work the retry exists to rescue.
    if (attempt > 0 && statusRef.current !== "unavailable") return;
    const request = ++requestRef.current;
    const current = () => request === requestRef.current;
    fetchLayout(view)
      .then((doc) => {
        if (!current()) return;
        const loaded = codec.current.fromDoc(doc);
        savedRef.current = JSON.stringify(codec.current.toDoc(loaded));
        setState(loaded);
        setStatus("ready");
      })
      .catch((error: unknown) => {
        if (!current()) return;
        if (error instanceof LayoutMissing) {
          // The documented first-run state, and the only answer that grants
          // permission to write a layout that was not read from the server.
          const adopted = codec.current.onMissing?.() ?? null;
          if (adopted !== null) setState(adopted);
          savedRef.current = null;
          setStatus("ready");
          return;
        }
        // Anything else — the backend down, a corrupt layout file, a 401, a
        // proxy in the way. We know nothing about what is stored, so we touch
        // nothing.
        setStatus("unavailable");
        setSaveError(
          error instanceof Unauthorized
            ? `not authorised to read this layout — ${error.message}`
            : error instanceof Error
              ? error.message
              : String(error),
        );
      });
  }, [attempt, view]);

  // --- save ------------------------------------------------------------
  useEffect(() => {
    if (status !== "ready") return;
    const body = JSON.stringify(codec.current.toDoc(state));
    if (body === savedRef.current) return;

    const timer = window.setTimeout(() => {
      setSaveStatus("saving");
      saveLayout(view, codec.current.toDoc(state))
        .then(() => {
          savedRef.current = body;
          setSaveStatus("clean");
          setSaveError(null);
          codec.current.onSaved?.();
        })
        .catch((error: unknown) => {
          // Loudly, not silently. A view that quietly stops persisting looks
          // identical to one that is persisting fine, right up until the
          // reload that loses the arrangement.
          setSaveStatus("failed");
          setSaveError(error instanceof Error ? error.message : String(error));
        });
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // `attempt` is a dependency so a save that failed while the backend was
    // down is retried when it comes back, rather than waiting for the operator
    // to change something before the arrangement reaches disk.
  }, [state, status, attempt, view]);

  return { state, setState, status, saveStatus, saveError, retry };
}
