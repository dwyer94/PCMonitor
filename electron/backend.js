"use strict";

const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { backendDir, venvPython } = require("./config");

/** Starting the backend from the launcher's button.
 *
 * The narrowest thing that could satisfy "say so with a start button rather
 * than showing a blank window", and narrow on purpose. Three properties, each
 * of which is a decision:
 *
 * **It never elevates.** `spawn` with no shell, no `runas`, no verb — the child
 * inherits this process's token, and this process is `asInvoker`. The backend
 * needs no elevation and the brief corrected the original claim that it did.
 * Only LHM needs Administrator, and this button does not start LHM: LHM is
 * started elevated at logon by Task Scheduler and, per the operator's own note,
 * by hand. A button here that tried to elevate anything would be the shell
 * quietly acquiring the one privilege the design spends effort not needing.
 *
 * **It is detached, and it outlives this window.** The backend exists to be
 * recording when something goes wrong; tying its lifetime to a viewer would
 * mean closing the dashboard stops the history and silences every alert. That
 * is the exact failure the brief rules out in the sentence about ntfy firing
 * regardless. `detached: true` plus `unref()` is what makes closing the shell —
 * or the shell crashing — leave the backend running.
 *
 * **It reports rather than assumes.** The button does not report success
 * because a process was spawned. It spawns, and then the launcher goes on
 * probing `/api/health` until the backend actually answers — a Python process
 * that starts and dies on a port conflict looks identical to a successful
 * start for the first half-second, and "started" is not a claim worth making
 * on that evidence.
 */

/** Can this button be offered at all, and if not, what should the operator be
 *  told to type?
 *
 * Never a guess. A start button that fails is worse than an absent one with the
 * command written next to it.
 */
function resolveBackend() {
  const dir = backendDir();
  const python = venvPython(dir);
  if (!fs.existsSync(dir)) {
    return { available: false, dir, python, reason: `no backend directory at ${dir}` };
  }
  if (!fs.existsSync(python)) {
    return {
      available: false,
      dir,
      python,
      reason: `no virtualenv interpreter at ${python}`,
    };
  }
  return { available: true, dir, python, reason: null };
}

/** The command a human would run, for the launcher to print when the button is
 *  not available. Exactly the line in the README, so the two cannot drift. */
function manualCommand() {
  return "cd backend && .venv/Scripts/python.exe -m pcmonitor";
}

function startBackend() {
  const resolved = resolveBackend();
  if (!resolved.available) {
    return { started: false, detail: resolved.reason };
  }
  try {
    const child = spawn(resolved.python, ["-m", "pcmonitor"], {
      cwd: resolved.dir,
      detached: true,
      windowsHide: true,
      // Inherited, never a shell, and no elevation verb. The child gets this
      // process's token and nothing more.
      shell: false,
      stdio: "ignore",
    });
    child.unref();
    return {
      started: true,
      pid: child.pid,
      // Carefully worded. All that is known at this instant is that a process
      // exists; whether it can hold port 8088 is what the health probe is about
      // to find out, and it is the launcher that keeps asking.
      detail: `started ${resolved.python} (pid ${child.pid}) — waiting for it to answer`,
    };
  } catch (error) {
    return { started: false, detail: error.message };
  }
}

module.exports = { manualCommand, resolveBackend, startBackend };
