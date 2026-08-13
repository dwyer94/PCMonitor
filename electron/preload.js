"use strict";

const { contextBridge, ipcRenderer } = require("electron");

/** The entire surface the page is given, and it is deliberately this small.
 *
 * `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. The page
 * gets exactly the functions below and cannot reach `require`, the filesystem,
 * or any Electron module — this file runs in an isolated world and only what is
 * handed to `exposeInMainWorld` crosses.
 *
 * **Nothing here reads a sensor or writes a layout, and that is the point.**
 * The shell is a thin client: the page talks to the backend over the same HTTP
 * and WebSocket it uses in a browser tab, and it does so *because* this bridge
 * gives it no alternative. Every function below is about window behaviour —
 * position, opacity, visibility, the login item — plus one native notification
 * and one way to ask whether the backend is answering. A bridge that could
 * fetch telemetry would be the first step toward a second implementation of
 * what the backend already owns, and there would be no natural place to stop.
 *
 * CommonJS rather than ESM, and required: a sandboxed preload is loaded as
 * CommonJS, and `sandbox: false` is the setting that would change that. It is
 * not worth an import statement.
 *
 * The renderer is a page served over plain HTTP from the backend, so `main.js`
 * treats everything arriving on these channels as untrusted input regardless of
 * how narrow the surface looks from here.
 */

/** Keep the state channel's listeners together so `onState` can hand back a
 *  real unsubscribe. Returning the raw `ipcRenderer.off` would leak the
 *  `ipcRenderer` object itself into the page. */
function channel(name) {
  const listeners = new Set();
  ipcRenderer.on(name, (_event, payload) => {
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch (error) {
        console.error(`[pcmonitor] a ${name} listener threw`, error);
      }
    }
  });
  return (callback) => {
    if (typeof callback !== "function") return () => {};
    listeners.add(callback);
    return () => listeners.delete(callback);
  };
}

const onStateMessage = channel("shell:state");
/** Probe results pushed while the launcher is on screen, so its detail line
 *  stays current instead of freezing on whatever the first attempt said. */
const onProbeMessage = channel("shell:probe-result");

contextBridge.exposeInMainWorld("pcmonitor", {
  version: process.env.PCMON_SHELL_VERSION || "0.0.0",

  getState: () => ipcRenderer.invoke("shell:get-state"),

  onState: onStateMessage,
  onProbe: onProbeMessage,

  notify: (notification) => ipcRenderer.send("shell:notify", notification),

  minimize: () => ipcRenderer.send("shell:minimize"),
  toggleMaximize: () => ipcRenderer.send("shell:toggle-maximize"),
  close: () => ipcRenderer.send("shell:close"),
  openMini: () => ipcRenderer.send("shell:open-mini"),

  setAlwaysOnTop: (on) => ipcRenderer.send("shell:set-always-on-top", !!on),
  setOpacity: (value) => ipcRenderer.send("shell:set-opacity", Number(value)),
  setOpenAtLogin: (on) => ipcRenderer.send("shell:set-open-at-login", !!on),

  probeBackend: () => ipcRenderer.invoke("shell:probe"),
  /** Honoured only for the local launcher page — enforced in `main.js` by the
   *  sender's URL, because a check on this side of the bridge would be a check
   *  inside the thing being protected. */
  startBackend: () => ipcRenderer.invoke("shell:start-backend"),

  openExternal: (url) => ipcRenderer.send("shell:open-external", String(url)),
});
