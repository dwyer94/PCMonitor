"use strict";

/** Elevation-check tests.
 *
 *     cd electron && node tests/test_elevation.js
 *
 * This file exists because the check it covers was broken in the way a safety
 * check must never be broken: **it reported "not elevated" unconditionally.**
 * `execFile("whoami", …)` resolves through `PATH`, Git for Windows ships a
 * POSIX `whoami` at `C:\Program Files\Git\usr\bin\whoami`, and that binary
 * rejects `/groups`, exits non-zero, and lands in the `catch` — which returns
 * false, because a failed check is not evidence of elevation.
 *
 * Every part of that reasoning is correct in isolation. Together they produce a
 * check that passes on an elevated process, which is worse than having no check
 * at all: the titlebar would stay quiet and the operator would keep running a
 * shell with a privilege the whole design spends effort not needing.
 *
 * So the tests below do not check "does `isElevated()` return false" — it did
 * that while broken. They check that the *mechanism* works: the right binary,
 * producing output the parse actually recognises.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const elevation = require("../elevation");

const onWindows = process.platform === "win32";

const tests = {
  "the check runs a Windows binary, not whatever PATH offers"() {
    if (!onWindows) return;
    assert.match(elevation.WHOAMI, /System32[\\/]whoami\.exe$/i, `resolved to ${elevation.WHOAMI}`);
    assert.ok(fs.existsSync(elevation.WHOAMI), `${elevation.WHOAMI} does not exist`);
    // The shadowing binary that caused this, if it is installed here. Not a
    // failure — its presence is normal and is exactly the hazard.
    assert.notEqual(
      elevation.WHOAMI.toLowerCase(),
      "whoami",
      "the check is still resolving through PATH",
    );
  },

  "that binary answers /groups with something the parse can read"() {
    if (!onWindows) return;
    // The half that the broken version failed. The POSIX `whoami` errors here,
    // and its non-zero exit was being swallowed as "not elevated".
    const output = execFileSync(elevation.WHOAMI, ["/groups"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    assert.match(
      output,
      /S-1-16-\d+/,
      "no mandatory integrity level in the output — the parse target is gone",
    );
  },

  "the SIDs it looks for are the ones Windows actually uses"() {
    assert.equal(elevation.HIGH_INTEGRITY, "S-1-16-12288");
    assert.equal(elevation.SYSTEM_INTEGRITY, "S-1-16-16384");
  },

  "this process is not elevated"() {
    // Meaningful only because the two tests above establish that a `false`
    // here came from reading a token rather than from a command that failed.
    assert.equal(elevation.isElevated(), false, "the shell is running elevated");
  },

  "the answer agrees with the raw output"() {
    if (!onWindows) return;
    // Ties the verdict to the evidence, so a future refactor cannot quietly
    // start returning a constant.
    const output = execFileSync(elevation.WHOAMI, ["/groups"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    const looksElevated =
      output.includes(elevation.HIGH_INTEGRITY) || output.includes(elevation.SYSTEM_INTEGRITY);
    assert.equal(elevation.isElevated(), looksElevated, "the verdict disagrees with whoami");
  },
};

let failures = 0;
for (const [name, fn] of Object.entries(tests).sort()) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
const total = Object.keys(tests).length;
console.log(`\n${total - failures}/${total} passed`);
process.exit(failures ? 1 : 0);
