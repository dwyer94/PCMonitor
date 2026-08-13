import type { Severity } from "../api/types";

/** The Electron shell, as the page is allowed to see it.
 *
 * **This file is the contract, and it is deliberately narrow.** The window this
 * bundle is loaded into may be a frameless Electron window or an ordinary
 * browser tab, and every route has to work in both — the brief says so of
 * `/mini` explicitly, and it is true of `/` because that is how the dashboard
 * has been developed for three steps. So nothing here is required: the bridge
 * is absent in a browser, every caller checks, and the page renders its normal
 * chrome.
 *
 * The surface mirrors `electron/preload.js` exactly. Everything on it is about
 * *window behaviour* — nothing reads a sensor, nothing writes a layout, and
 * nothing here could. The shell is a thin client and this is where that is
 * enforced rather than merely intended: a bridge that could fetch telemetry
 * would be the first step toward a second implementation of the thing the
 * backend already owns.
 */

export type ShellWindow = "main" | "mini" | "launcher";

export interface ShellState {
  /** Which window this page is in. `/` and `/mini` are ordinary routes, so the
   *  route alone cannot answer it — a main window pointed at `/mini` is a
   *  perfectly legal thing for the operator to do. */
  window: ShellWindow;
  version: string;
  /** False under `electron .` during development. Launch-at-login is refused
   *  in that case, because the login item would point at `electron.exe`. */
  packaged: boolean;
  /** The shell must never run elevated. If it somehow is, the page says so
   *  rather than the fact living only in a console nobody has open. */
  elevated: boolean;
  openAtLogin: boolean;
  alwaysOnTop: boolean;
  /** 0.35–1. `/mini`'s opacity slider; the main window is always 1. */
  opacity: number;
  /** The accelerator that summons `/mini`, or null if Windows refused to
   *  register it — something else already owns it. Shown, not guessed at. */
  hotkey: string | null;
  /** What the shell was told to load. Shown on the launcher so a wrong
   *  `PCMON_SHELL_URL` is visible rather than mysterious. */
  backendUrl: string;
  /** Whether the shell can find a backend to start. Answered before the
   *  launcher draws its button rather than after it is pressed. */
  canStartBackend: boolean;
  /** The command a human would run instead, printed when it cannot. */
  startCommand: string;
}

/** One native notification. `key` is what the main process dedupes on, which
 *  matters because the main window and `/mini` both hold their own WebSocket
 *  and will both report the same alert. */
export interface ShellNotification {
  key: string;
  title: string;
  body: string;
  severity: Severity;
}

/** Four, not two, and the distinction is what stops the launcher offering to
 *  start a backend that is already running. See `electron/health.js`. */
export type ProbeVerdict = "up" | "unauthorized" | "error" | "down";

export interface ProbeResult {
  verdict: ProbeVerdict;
  detail: string;
}

export interface ShellBridge {
  readonly version: string;
  getState(): Promise<ShellState>;
  /** Returns an unsubscribe function. */
  onState(callback: (state: ShellState) => void): () => void;
  /** Probe results pushed while the launcher is showing. The app windows never
   *  see one — by the time they exist, the backend has answered. */
  onProbe(callback: (result: ProbeResult) => void): () => void;
  notify(notification: ShellNotification): void;
  minimize(): void;
  toggleMaximize(): void;
  /** Closes *this* window. The main window hides to the tray rather than
   *  quitting, because the backend keeps evaluating alerts either way and a
   *  shell that exits on a stray click would be a shell nobody trusts. */
  close(): void;
  openMini(): void;
  setAlwaysOnTop(on: boolean): void;
  setOpacity(value: number): void;
  setOpenAtLogin(on: boolean): void;
  probeBackend(): Promise<ProbeResult>;
  /** Only honoured from the launcher page. See `electron/main.js`. */
  startBackend(): Promise<{ started: boolean; detail: string }>;
  openExternal(url: string): void;
}

declare global {
  interface Window {
    pcmonitor?: ShellBridge;
  }
}

export function shell(): ShellBridge | null {
  return typeof window !== "undefined" && window.pcmonitor ? window.pcmonitor : null;
}

export function inShell(): boolean {
  return shell() !== null;
}
