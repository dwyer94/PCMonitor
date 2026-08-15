"use strict";

const fs = require("node:fs");
const path = require("node:path");

/** Where the shell says things that outlive the moment.
 *
 * **Why this exists.** Every warning this shell can produce went to
 * `console.warn`, and a packaged Electron app is a GUI-subsystem binary with no
 * console attached — so in the only build anybody actually runs, all of it went
 * nowhere. That was tolerable while the warnings were about startup ("the
 * hotkey is taken", "this is running elevated"), because those are visible in
 * the app anyway. It stopped being tolerable the moment the compact window
 * started losing always-on-top intermittently: the loudest symptom of that
 * fault was being written to a stream with no reader, so catching it depended
 * on the operator having a PowerShell script running at the right minute.
 *
 * A file the shell appends to costs almost nothing — these lines are rare by
 * construction, since everything here only speaks on a transition — and turns
 * an intermittent fault into one that evidences itself.
 *
 * **Appended, never truncated**, for the same reason `start-backend.vbs` gives:
 * the launch before last is most of the value, and truncating on startup erases
 * it exactly when a startup fault is what you are chasing. Unlike that one this
 * *is* bounded, because it is written by a long-lived process rather than at
 * launch: past `MAX_BYTES` the file is rolled to `<name>.1` and a fresh one
 * started, keeping at most two. One roll of a half-megabyte file is thousands
 * of transitions, which is far more history than any of these questions need.
 *
 * **Nothing here may throw.** This is a shell whose governing rule is that
 * closing it must never silence an alert; a logger that can take the process
 * down with an `EACCES` would be strictly worse than no logger. Every failure
 * is swallowed and falls back to the console, which is where these lines used
 * to go anyway.
 */

const MAX_BYTES = 512 * 1024;

function stamp(now) {
  // Local time, seconds resolution, matching the backend's console format so
  // the two can be read side by side when something spans both.
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** A logger over one path. Exported separately from the shared one below so a
 *  plain Node test can drive it against a temporary file without Electron. */
function createLog(file, { maxBytes = MAX_BYTES, console: sink = console } = {}) {
  let broken = false;

  function roll() {
    // Best-effort: if the roll fails, the file simply grows, which is a much
    // smaller problem than the alternative of dropping the line.
    try {
      const { size } = fs.statSync(file);
      if (size < maxBytes) return;
      fs.rmSync(`${file}.1`, { force: true });
      fs.renameSync(file, `${file}.1`);
    } catch {
      /* no file yet, or a rename we cannot do; either way, carry on */
    }
  }

  return {
    file,

    /** Append one line, and mirror it to the console for `npm start`. */
    write(message, now = Date.now()) {
      const line = `${stamp(now)}  ${message}`;
      sink.warn(`[pcmonitor] ${message}`);
      if (broken) return line;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        roll();
        fs.appendFileSync(file, `${line}\n`, "utf8");
      } catch (error) {
        // Said once. A logger that reports its own failure on every line is a
        // second way to fill a console with noise nobody can act on.
        broken = true;
        sink.warn(`[pcmonitor] could not write ${file}: ${error.message}`);
      }
      return line;
    },
  };
}

/** The shell's own log, resolved lazily.
 *
 * Lazy because the path comes from `app.getPath("userData")`, and requiring
 * `electron` at module load would make this file unloadable from the plain-Node
 * tests — which are most of the tests here, and the reason `pin.js` and
 * `geometry.js` stay free of Electron too.
 */
let shared = null;

function write(message) {
  if (shared === null) {
    try {
      const { app } = require("electron");
      shared = createLog(path.join(app.getPath("userData"), "shell.log"));
    } catch (error) {
      // Not inside Electron, or too early to have a userData path. The message
      // still gets said; it just does not get kept.
      console.warn(`[pcmonitor] ${message}`);
      return null;
    }
  }
  return shared.write(message);
}

module.exports = { MAX_BYTES, createLog, write };
