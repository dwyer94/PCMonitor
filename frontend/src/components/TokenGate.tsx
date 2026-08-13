import { useState } from "react";
import { checkToken } from "../api/rest";
import { clearToken, writeToken } from "../api/auth";

interface Props {
  /** Why we are here. A first visit and a token that stopped working want
   *  different sentences — the second has to say that something changed, or
   *  the operator retypes the same string that just failed. */
  reason: "first" | "rejected";
  onAuthenticated: () => void;
}

/** The one screen that stands between the LAN and the data.
 *
 * Shown only when the backend says a token is required *and* this browser does
 * not have a working one. On the desktop it is never shown at all: loopback is
 * exempt, so `/api/auth` answers `authenticated: true` without a token.
 *
 * The token is **checked before it is stored**. Writing first would mean a typo
 * becomes a stored credential that fails every request afterwards, on a phone,
 * with nothing on screen to explain it and no obvious way to clear it.
 */
export function TokenGate({ reason, onAuthenticated }: Props) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const token = value.trim();
    if (!token || busy) return;
    setBusy(true);
    setError(null);
    checkToken(token)
      .then((ok) => {
        if (!ok) {
          setError("That token was rejected.");
          return;
        }
        writeToken(token);
        onAuthenticated();
      })
      .catch((problem: unknown) => {
        // A network failure here is not a wrong token, and saying so matters:
        // one is fixed by typing more carefully and the other is not.
        setError(
          `Could not reach the backend — ${problem instanceof Error ? problem.message : String(problem)}`,
        );
      })
      .finally(() => setBusy(false));
  };

  return (
    <div className="gate">
      <form className="gate-panel" onSubmit={submit}>
        <p className="label gate-eyebrow">pcmonitor</p>
        <h1 className="gate-head">
          {reason === "rejected" ? "token no longer accepted" : "token required"}
        </h1>
        <p className="gate-body">
          {reason === "rejected"
            ? "The stored token was refused. It is usually because the backend was restarted with a different one."
            : "This backend is reachable over the network, so it asks for the shared token once per device."}
        </p>

        <label className="gate-field">
          <span className="label">token</span>
          <input
            className="num"
            // Not a password field. The whole difficulty is typing 32 random
            // characters correctly on a phone keyboard, and hiding them makes
            // that worse for no gain — this is a LAN telemetry token being
            // entered by its owner, not a password over someone's shoulder.
            type="text"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            autoFocus
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            inputMode="text"
            placeholder="paste or type"
          />
        </label>

        {error && <p className="gate-error">{error}</p>}

        <div className="gate-actions">
          <button className="gate-go" type="submit" disabled={busy || value.trim().length === 0}>
            {busy ? "checking" : "connect"}
          </button>
          {reason === "rejected" && (
            <button
              className="gate-clear"
              type="button"
              onClick={() => {
                clearToken();
                setValue("");
                setError(null);
              }}
            >
              forget stored token
            </button>
          )}
        </div>

        <p className="gate-hint">
          Easier: run <code>python -m pcmonitor --new-token</code> on the PC and open the link it
          prints. The token is taken out of the address bar as soon as it is stored.
        </p>
      </form>
    </div>
  );
}
