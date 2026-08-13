"use strict";

const path = require("node:path");

/** Where the backend is, and how the shell is allowed to know.
 *
 * **One URL, and it is an origin rather than a base path.** The page fetches
 * everything relative — that rule is three steps old and is why there is no
 * `VITE_API_URL` anywhere in the frontend — so this is not an API base URL
 * sneaking in by the back door. It is the address of a window's first
 * navigation, which is the one thing a shell genuinely has to be told.
 *
 * The default is loopback, and loopback is the case that needs no token: the
 * backend exempts it, so the desktop has never had to hold a credential. The
 * override exists because `PCMON_AUTH_ALLOW_LOOPBACK=false` is supported and
 * because pointing this at `http://pcmonitor.local:8088` from a second machine
 * is a legitimate thing to want. Neither changes the code path — the page
 * behaves identically and asks for a token if it is asked for one.
 */
const DEFAULT_URL = "http://127.0.0.1:8088";

function backendUrl() {
  const raw = (process.env.PCMON_SHELL_URL || DEFAULT_URL).trim();
  try {
    // Normalised through URL so a trailing slash, a missing scheme or a stray
    // path cannot produce two spellings of one origin — `will-navigate` compares
    // origins, and a mismatch there would lock the window out of its own app.
    return new URL(raw).origin;
  } catch {
    console.error(`[pcmonitor] PCMON_SHELL_URL is not a URL: ${raw} — using ${DEFAULT_URL}`);
    return DEFAULT_URL;
  }
}

/** Where the backend's source tree is, for the launcher's start button.
 *
 * Deliberately a search with a stated order rather than a guess, and it is
 * allowed to fail. A packaged shell installed to `%LOCALAPPDATA%` has no
 * business assuming a Python checkout sits anywhere near it — the brief's own
 * deployment is a Scheduled Task at logon, which means the backend is normally
 * already running and this button is never needed. When the search comes up
 * empty the launcher says so and prints the command to run by hand, rather than
 * offering a button that fails.
 */
function backendDir() {
  if (process.env.PCMON_SHELL_BACKEND_DIR) {
    return path.resolve(process.env.PCMON_SHELL_BACKEND_DIR);
  }
  // Development, and the case this actually serves: `electron/` is a sibling of
  // `backend/` in the repository.
  return path.resolve(__dirname, "..", "backend");
}

/** The interpreter the README tells the operator to use. */
function venvPython(dir) {
  return path.join(dir, ".venv", "Scripts", "python.exe");
}

module.exports = { DEFAULT_URL, backendDir, backendUrl, venvPython };
