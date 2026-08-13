"use strict";

const path = require("node:path");
const { execFileSync } = require("node:child_process");

/** Is this process running elevated?
 *
 * The brief is unambiguous: **only LHM needs Administrator**, because it loads
 * a kernel driver to read CPU MSRs and the SuperIO chip over port I/O. This
 * shell makes HTTP requests to loopback and shows a web page. It needs nothing,
 * and the original brief's "run it at highest privileges since LHM needs it
 * anyway" was already corrected once, for the backend, in step 1.
 *
 * Prevention is not this file's job and never can be — a process cannot drop
 * its own elevation. It is done where it works, in the packaging:
 * `requestedExecutionLevel: asInvoker` in the manifest, and a `perMachine:
 * false` NSIS installer that writes to `%LOCALAPPDATA%` and therefore never
 * raises a UAC prompt at all. Nothing in the shell ever spawns with `runas`.
 *
 * What this file does is *check that the prevention worked*, because the one
 * path around all of it is an operator right-clicking "Run as administrator",
 * and the whole point of the manifest is worth nothing if that happens silently
 * every day. The answer is surfaced on the titlebar rather than logged, because
 * a console nobody has open is not where a standing misconfiguration should
 * live.
 *
 * **The method matters.** The obvious `net session` returns a non-zero exit
 * when the Server service is stopped, whatever the token — a false "not
 * elevated" on exactly the hardened machine most likely to care. `whoami
 * /groups` reports the token's mandatory integrity level directly and does not
 * depend on any service being up:
 *
 *   S-1-16-12288  High Mandatory Level    — elevated
 *   S-1-16-16384  System Mandatory Level  — SYSTEM
 *   S-1-16-8192   Medium Mandatory Level  — an ordinary user, which is correct
 */
const HIGH_INTEGRITY = "S-1-16-12288";
const SYSTEM_INTEGRITY = "S-1-16-16384";

/** The absolute path, and it is not pedantry — it is the bug this check had.
 *
 * `execFile("whoami", …)` resolves through `PATH`, and Git for Windows puts a
 * POSIX `whoami` in `C:\Program Files\Git\usr\bin`. Launched from any shell
 * carrying that — which is every shell a developer runs `npm start` from — the
 * wrong binary answers, rejects `/groups` as "extra operand", exits non-zero,
 * and the `catch` below reports **not elevated**. Always. On a genuinely
 * elevated process.
 *
 * That is the worst possible failure for a safety check: it passes, silently,
 * whatever is true. It was caught only because the self-test printed the
 * shadowed binary's complaint to stderr while its own assertion said `ok`.
 * The lesson generalises past this file — a check whose failure mode is
 * indistinguishable from success has to be verified against the case it is
 * supposed to catch, not just observed passing.
 */
const WHOAMI = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "whoami.exe");

function isElevated() {
  if (process.platform !== "win32") {
    // Not the target platform, and guessing would be worse than declining to
    // answer: `geteuid() === 0` is right for POSIX but this app has never been
    // run there and the honest answer is "unknown, assume not".
    return false;
  }
  try {
    const output = execFileSync(WHOAMI, ["/groups"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    return output.includes(HIGH_INTEGRITY) || output.includes(SYSTEM_INTEGRITY);
  } catch {
    // A failed check is not evidence of elevation. Claiming it would put a
    // permanent warning on the titlebar of a correctly configured machine,
    // which is how a warning gets learned as noise and ignored when it is real.
    return false;
  }
}

module.exports = { HIGH_INTEGRITY, SYSTEM_INTEGRITY, WHOAMI, isElevated };
