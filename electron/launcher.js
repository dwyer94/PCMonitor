"use strict";

/** The launcher's behaviour. Plain DOM, no framework, no bundler.
 *
 * This page is loaded from disk while the backend is unreachable, so it can
 * afford no build step and no dependency — including React, which lives in the
 * bundle the backend serves. Sixty lines of `textContent` is the whole job.
 *
 * It does not probe. The main process owns that, both because it is already
 * polling and because a page that measured its own liveness would be a second
 * implementation of `health.js` with a second opinion about what a 401 means.
 * This page renders what it is told and offers two buttons.
 */

const bridge = window.pcmonitor;

const el = {
  headline: document.getElementById("headline"),
  url: document.getElementById("url"),
  detail: document.getElementById("detail"),
  warn: document.getElementById("warn"),
  start: document.getElementById("start"),
  retry: document.getElementById("retry"),
  manual: document.getElementById("manual"),
  command: document.getElementById("command"),
  note: document.getElementById("note"),
  quit: document.getElementById("quit"),
};

/** The main process passes these on the file URL so the first paint is already
 *  correct, rather than flashing a placeholder while the first IPC round-trip
 *  completes. */
const params = new URLSearchParams(location.search);
el.url.textContent = params.get("url") || "";
if (params.get("detail")) el.detail.textContent = params.get("detail");

/** What each verdict means on this screen.
 *
 * Three of the four should never be seen here — the main process loads the app
 * for anything that answered, so reaching this page at all means `down`. They
 * are handled anyway, because the retry button can land on one: the backend may
 * have come up between the poll and the press, and a screen that said "not
 * answering" while it was answering would be the same class of lie as a stale
 * dashboard looking live.
 */
const VERDICTS = {
  down: {
    headline: "the backend is not answering",
    canStart: true,
    warn: true,
  },
  unauthorized: {
    headline: "the backend wants a token",
    // It is running. Starting a second one would fail on the port and fix
    // nothing — the token gate on the page is what fixes this.
    canStart: false,
    warn: false,
  },
  error: {
    headline: "something else answered on that port",
    canStart: false,
    warn: false,
  },
  up: {
    headline: "the backend is answering",
    canStart: false,
    warn: false,
  },
};

function render(result) {
  const shape = VERDICTS[result.verdict] || VERDICTS.down;
  el.headline.textContent = shape.headline;
  el.detail.textContent = result.detail || "";
  el.warn.hidden = !shape.warn;
  el.start.disabled = !shape.canStart || el.start.dataset.unavailable === "true";
}

async function refresh() {
  el.note.textContent = "";
  el.retry.disabled = true;
  try {
    render(await bridge.probeBackend());
  } finally {
    el.retry.disabled = false;
  }
}

el.retry.addEventListener("click", refresh);

el.start.addEventListener("click", async () => {
  el.start.disabled = true;
  const result = await bridge.startBackend();
  // Deliberately not "started". A process exists; whether it can hold the port
  // is what the main process's poll is about to find out, and it will swap this
  // window for the dashboard the moment the backend actually answers.
  el.note.textContent = result.started
    ? "starting — this window will become the dashboard as soon as it answers"
    : `could not start it — ${result.detail}`;
  if (!result.started) el.start.disabled = false;
});

el.quit.addEventListener("click", () => bridge.close());

// Pushed by the main process each time its own poll comes back, so the detail
// line stays current instead of freezing on whatever the first attempt said.
bridge.onProbe(render);

bridge.getState().then((state) => {
  el.url.textContent = state.backendUrl;
  el.command.textContent = state.startCommand;
  if (!state.canStartBackend) {
    // No button that is going to fail. The command it would have run is printed
    // instead, which is the same line the README gives.
    el.start.dataset.unavailable = "true";
    el.start.disabled = true;
    el.manual.hidden = false;
  }
});

refresh();
