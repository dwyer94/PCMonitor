"use strict";

/** Is the backend there, and if not, what kind of not-there.
 *
 * The brief asks for one thing here: on launch, hit `/api/health` and, if the
 * backend is down, say so with a start button rather than showing a blank
 * window. Doing that correctly turns entirely on **not collapsing three
 * different failures into "down"**, because the right response to each is
 * different and two of them are actively harmed by offering to start a second
 * backend.
 *
 *   `up`            — answered, and happy. Load the app.
 *   `unauthorized`  — answered 401. The backend is running *perfectly*; what is
 *                     wrong is that this machine has no token and loopback is
 *                     not exempt (`PCMON_AUTH_ALLOW_LOOPBACK=false`, which the
 *                     README documents as supported). Load the app, because the
 *                     page carries the token gate — it is the one screen that
 *                     can actually fix this, and a start button here would
 *                     offer to solve a problem nobody has.
 *   `error`         — answered, but not with a 200. Something is listening on
 *                     that port. It may be a wedged backend, or a 500, or an
 *                     entirely different program. Load the app anyway: its
 *                     `disconnected` / `frozen` banners are a far better
 *                     diagnosis than anything this file could write, and
 *                     starting a second backend would only fail on the port.
 *   `down`          — nothing answered at all. **Only this offers to start it.**
 *
 * Only the last one is the launcher's case, and only the last one can be
 * remedied by launching a process. Getting that wrong the other way — treating
 * a 401 as "down" — would put a start button in front of an operator whose
 * backend is already running, and the second process would die on the port.
 */

/** Long enough for a loopback request against a busy machine, short enough that
 *  a launch does not visibly hang on it. A backend that is up answers this in
 *  single-digit milliseconds; a port with nothing on it refuses immediately.
 *  The timeout only matters for a host that blackholes, which loopback does
 *  not — it is here so a mistyped `PCMON_SHELL_URL` pointing at a firewalled
 *  LAN address cannot stall startup indefinitely. */
const PROBE_TIMEOUT_MS = 4000;

/** Turn whatever came back — a response or a thrown error — into a verdict.
 *
 * Pure, and separate from the request, so the table above can be tested
 * without a socket. Every branch here has a test in `tests/test_health.js`.
 */
function classify(outcome) {
  if (outcome.error) {
    return { verdict: "down", detail: describeError(outcome.error) };
  }
  const { status } = outcome;
  if (status === 401) {
    return {
      verdict: "unauthorized",
      detail: "the backend requires a token and this machine has not presented one",
    };
  }
  if (status >= 200 && status < 300) {
    return { verdict: "up", detail: `HTTP ${status}` };
  }
  return {
    verdict: "error",
    detail: `something answered on this port with HTTP ${status}`,
  };
}

/** A sentence, not a stack trace. This reaches the launcher window and is the
 *  only explanation the operator gets, so `ECONNREFUSED` is spelled out. */
function describeError(error) {
  // Two vocabularies, because two stacks reach here. Node reports a `code` and
  // says `ECONNREFUSED`; Chromium reports through the *message* and says
  // `net::ERR_CONNECTION_REFUSED`. `probe` runs on Chromium's stack in the app
  // and Node's in the tests, so matching only one of them silently reduces this
  // function to passing a raw error string to an operator — which is the exact
  // thing its docstring promises not to do.
  const code = (error && (error.code || (error.cause && error.cause.code))) || "";
  const text = [code, error && error.message, error && error.cause && error.cause.message]
    .filter(Boolean)
    .join(" ");

  if (/ECONNREFUSED|ERR_CONNECTION_REFUSED/.test(text)) return "nothing is listening on that port";
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED/.test(text)) {
    return "that host name does not resolve";
  }
  if (/ETIMEDOUT|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/.test(text) || error.name === "TimeoutError") {
    return "no answer before the timeout — a firewall, or a host that is not there";
  }
  // The one that cost an evening. Both vocabularies again: Chromium says
  // ERR_CERT_*, Node says UNABLE_TO_VERIFY_LEAF_SIGNATURE. Named explicitly
  // because "fetch failed" sent the operator to look at the backend, which was
  // healthy and recording the whole time.
  if (/ERR_CERT|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO|CERT_HAS_EXPIRED|ALTNAME/.test(text)) {
    return "the certificate was refused — the CA that signed it is not trusted here";
  }
  // Answered, then hung up. Overwhelmingly this is http:// aimed at a TLS port,
  // which is what a half-finished move to HTTPS leaves behind.
  if (/ERR_EMPTY_RESPONSE|ECONNRESET|EPROTO|UND_ERR_SOCKET/.test(text)) {
    return "something answered on that port and closed — an http:// URL against an https:// port?";
  }
  if (error.name === "AbortError") return "the probe was cancelled";
  return (error && error.message) || String(error);
}

/** `GET {baseUrl}/api/health`, classified.
 *
 * No token is ever sent. The shell holds no credential and must not start
 * holding one: the token belongs to the *page*, in `localStorage`, where the
 * gate can ask for it and the operator can clear it. A shell that cached a copy
 * would be a second place for it to go stale, and a second place for it to
 * leak. That is precisely why `unauthorized` is a verdict rather than a
 * failure — this probe is *expected* to be refused on a backend configured
 * that way, and the page handles it from there.
 *
 * `fetchImpl` is injectable for two reasons, and the second one is not a test
 * convenience. The tests drive every branch of `classify` through it without a
 * listening socket — and **main.js passes Electron's `net.fetch` in
 * production**, because the default below is Node's, and Node does not read the
 * Windows certificate store. Against a locally-trusted certificate that fails
 * with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` while Chromium loads the same URL
 * happily, so the probe would report a backend down whose dashboard renders
 * perfectly. The default stays Node's `fetch` so this file remains requirable
 * outside Electron, which is what lets the tests run in plain Node at all.
 */
async function probe(baseUrl, fetchImpl = globalThis.fetch) {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/health`;
  try {
    const response = await fetchImpl(url, {
      // `no-store`, because the one thing this must never do is report health
      // from a cached answer written while the backend was still alive.
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return classify({ status: response.status });
  } catch (error) {
    return classify({ error });
  }
}

/** Whether this verdict means the page is the better thing to show.
 *
 * Three of the four verdicts do. The page is a far better diagnostic than the
 * launcher for anything that answered, and it is the *only* thing that can fix
 * a 401. */
function shouldLoadApp(verdict) {
  return verdict !== "down";
}

module.exports = { PROBE_TIMEOUT_MS, classify, describeError, probe, shouldLoadApp };
