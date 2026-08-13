import type { ShellState } from "../lib/shell";
import { shell } from "../lib/shell";

/** The main window's titlebar, drawn by the page because the window is
 *  frameless.
 *
 * **Rendered only inside the shell**, never in a browser tab — `App` decides
 * that, and the whole component is absent otherwise. A browser tab already has
 * a titlebar and painting a second one would be the decoration-that-isn't-data
 * the brief rules out.
 *
 * It is deliberately thinner and quieter than Windows' own: this window is a
 * dashboard that runs fullscreen on a second monitor, and the chrome should
 * cost as little of that monitor as it can while still being grabbable. The
 * only thing here that takes colour is the elevation warning, which is the one
 * fact on this bar that means something is wrong.
 */
export function TitleBar({ state }: { state: ShellState }) {
  const bridge = shell();
  if (!bridge) return null;

  return (
    <div className="titlebar">
      {/* The drag region. `-webkit-app-region: drag` swallows pointer events
          wholesale, so every control below has to opt back out — which is why
          the region is its own element rather than the bar itself. */}
      <div className="titlebar-drag">
        <span className="label titlebar-name">PCMonitor</span>
        <span className="label titlebar-version">
          <span className="num">{state.version}</span>
        </span>
        {state.elevated && (
          // Only LHM needs Administrator. This process makes HTTP calls to
          // loopback and needs nothing, and saying so on screen is the point:
          // an elevated shell is a fact that would otherwise live in a console
          // nobody has open.
          <span className="titlebar-warn label" title="Only Libre Hardware Monitor needs Administrator. Restart this app as a normal user.">
            running elevated
          </span>
        )}
      </div>

      <div className="titlebar-tools">
        <button className="titlebar-button" onClick={() => bridge.openMini()} title="Compact window">
          mini
        </button>
        <button
          className="titlebar-button titlebar-glyph"
          onClick={() => bridge.minimize()}
          aria-label="minimise"
        >
          &#xE921;
        </button>
        <button
          className="titlebar-button titlebar-glyph"
          onClick={() => bridge.toggleMaximize()}
          aria-label="maximise"
        >
          &#xE922;
        </button>
        {/* Hides to the tray rather than quitting. The backend goes on
            evaluating rules and ntfy goes on firing either way, so closing
            this window has never been able to silence an alert — but a window
            that vanishes for good on a stray click is still one nobody leaves
            open. */}
        <button
          className="titlebar-button titlebar-glyph titlebar-close"
          onClick={() => bridge.close()}
          aria-label="close to tray"
          title="Close to tray. Alerting continues regardless."
        >
          &#xE8BB;
        </button>
      </div>
    </div>
  );
}
