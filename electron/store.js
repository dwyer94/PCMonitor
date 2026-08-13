"use strict";

const fs = require("node:fs");
const path = require("node:path");

/** The shell's own settings file: window geometry, opacity, whether `/mini`
 *  was open, and the login-item mirror.
 *
 * Written the way `layout.py` and `rules.py` write theirs — a temp file in the
 * same directory and an atomic `rename` — for the same reason: this is written
 * on window moves and read at startup, and a half-written file that survives a
 * crash would be a shell that cannot open its own window.
 *
 * The path is a constructor argument rather than `app.getPath('userData')`
 * reached for inside, so this file can be exercised by a plain Node test with
 * no Electron around it.
 */
class Store {
  constructor(file, defaults = {}) {
    this.file = file;
    this.defaults = defaults;
    this.data = { ...defaults };
    this._timer = null;
    this.load();
  }

  /** Never throws.
   *
   * Same instinct as `geometry.sanitize`: what is stored here is where a window
   * was, and an unreadable copy of that must cost a window position rather than
   * a launch. This is the *opposite* of the rule for layouts, where an
   * unreadable document is refused rather than replaced — because there the
   * stored thing is the operator's work. */
  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (parsed && typeof parsed === "object") {
        this.data = { ...this.defaults, ...parsed };
      }
    } catch {
      /* absent on a first run, and unreadable is handled the same way */
    }
    return this.data;
  }

  get(key) {
    return this.data[key];
  }

  /** Merge and schedule a write.
   *
   * Debounced because the caller is a window `move` handler, which on Windows
   * fires continuously for the whole of a drag. Writing per event would be
   * hundreds of fsyncs to say the window ended up 300px to the left. */
  set(patch, { immediate = false } = {}) {
    this.data = { ...this.data, ...patch };
    if (immediate) return this.flush();
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 400);
    // The timer must not be what keeps the process alive at quit time.
    if (this._timer.unref) this._timer.unref();
  }

  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    const temp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
      fs.renameSync(temp, this.file);
    } catch (error) {
      // Loud in the log, fatal to nothing. A settings file that cannot be
      // written costs the next launch its window position.
      console.error(`[pcmonitor] could not write ${this.file}: ${error.message}`);
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        /* nothing to clean up */
      }
    }
  }
}

module.exports = { Store };
