"use strict";

/** The shell's log file.
 *
 *     cd electron && node tests/test_log.js
 *
 * Two properties carry the weight, and neither is "it writes the line".
 *
 * The first is that it **cannot throw**. This logger is called from inside the
 * pin keeper's tick and from the IPC handlers, and the rule this whole shell is
 * built around is that closing it must never silence an alert — a logger that
 * can take the process down over a permissions error would be strictly worse
 * than the console it replaced.
 *
 * The second is that it is **bounded**. It is written by a process that runs
 * for weeks, and the failure of an unbounded log is not that the disk fills, it
 * is that nobody opens a file that size, which returns us to having no
 * evidence.
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createLog, MAX_BYTES } = require("../log");

/** A console that records instead of printing, so a test run stays readable
 *  and the mirroring can be asserted. */
function quiet() {
  const lines = [];
  return { lines, warn: (m) => lines.push(m) };
}

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pcmon-log-"));
}

const tests = {
  "a line is timestamped, appended, and mirrored to the console"() {
    const dir = tmpdir();
    const file = path.join(dir, "shell.log");
    const sink = quiet();
    const log = createLog(file, { console: sink });

    log.write("compact window LOST always-on-top", Date.parse("2026-08-14T22:31:04"));
    log.write("compact window REGAINED always-on-top after 95s and 19 refused re-asserts");

    const body = fs.readFileSync(file, "utf8");
    const lines = body.trimEnd().split("\n");
    assert.equal(lines.length, 2, "the second line replaced the first instead of appending");
    assert.match(lines[0], /^2026-08-14 22:31:04 {2}compact window LOST always-on-top$/);
    assert.equal(sink.lines.length, 2, "nothing reached the console");
    assert.match(sink.lines[0], /^\[pcmonitor\] compact window LOST/);
  },

  "a second logger appends to the same file rather than truncating it"() {
    // The launch before last is most of the value when a startup fault is what
    // is being chased, which is exactly what truncating on open would erase.
    const dir = tmpdir();
    const file = path.join(dir, "shell.log");
    createLog(file, { console: quiet() }).write("first run");
    createLog(file, { console: quiet() }).write("second run");

    const body = fs.readFileSync(file, "utf8");
    assert.ok(body.includes("first run"), "the earlier run was erased");
    assert.ok(body.includes("second run"));
  },

  "the file is rolled once it passes the cap, and only one roll is kept"() {
    const dir = tmpdir();
    const file = path.join(dir, "shell.log");
    const log = createLog(file, { maxBytes: 300, console: quiet() });

    for (let i = 0; i < 40; i += 1) log.write(`line ${i} ${"x".repeat(20)}`);

    assert.ok(fs.existsSync(`${file}.1`), "nothing was rolled");
    assert.ok(!fs.existsSync(`${file}.2`), "more than one roll was kept");
    assert.ok(
      fs.statSync(file).size <= 300 + 200,
      `the live file grew past the cap: ${fs.statSync(file).size}`,
    );
    // The most recent line has to be in the live file, or a roll would mean
    // looking in two places for the thing that just happened.
    assert.ok(fs.readFileSync(file, "utf8").includes("line 39"));
  },

  "an unwritable path costs the line, not the process"() {
    const sink = quiet();
    // A path whose parent is a *file* cannot be created as a directory.
    const dir = tmpdir();
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "not a directory");
    const log = createLog(path.join(blocker, "nested", "shell.log"), { console: sink });

    assert.doesNotThrow(() => log.write("a line nobody can keep"));
    assert.doesNotThrow(() => log.write("and another"));

    assert.ok(
      sink.lines.some((l) => l.includes("a line nobody can keep")),
      "the message was lost as well as the file",
    );
    assert.equal(
      sink.lines.filter((l) => l.includes("could not write")).length,
      1,
      "the logger complained about itself more than once",
    );
  },

  "the cap is large enough to hold an incident and small enough to open"() {
    assert.ok(MAX_BYTES >= 64 * 1024, `${MAX_BYTES} is too small to hold any history`);
    assert.ok(MAX_BYTES <= 8 * 1024 * 1024, `${MAX_BYTES} is a file nobody will read`);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
console.log(`\n${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`);
process.exit(failed ? 1 : 0);
