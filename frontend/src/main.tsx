import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import History from "./History";
import Mini from "./Mini";
import Phone from "./Phone";
import { adoptTokenFromUrl, readToken } from "./api/auth";
import { fetchAuth } from "./api/rest";
import { TokenGate } from "./components/TokenGate";
import "./styles/tokens.css";
import "./styles/gate.css";

// Before anything renders and before the first request goes out: lift a token
// out of `?token=…`, store it, and take it out of the address bar. A phone
// arrives here by opening a link exactly once, and the credential must not
// survive in its history.
adoptTokenFromUrl();

/** Which view this URL is.
 *
 * No router dependency, and none is needed: the routes do not nest and none of
 * them takes a parameter. `react-router` would be more code shipped to a phone
 * than the entire decision it is making. The backend's SPA fallback is what
 * makes a hard refresh on `/m`, `/mini` or `/history` resolve to this bundle in
 * the first place.
 *
 * The route is the whole decision, including inside Electron. `/mini` is an
 * ordinary URL that happens to be what the compact window is pointed at, and
 * opening it in a browser tab is a supported thing the brief asks for — so
 * nothing here consults the shell bridge. */
function View() {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/m") return <Phone />;
  if (path === "/mini") return <Mini />;
  if (path === "/history") return <History />;
  return <App />;
}

type Gate = "checking" | "open" | "first" | "rejected";

/** Ask the backend whether it wants a token before rendering anything that
 *  needs one.
 *
 * The important case is the one that does *not* gate: if `/api/auth` cannot be
 * reached at all, this renders the app anyway. A backend that is down must go
 * on producing the honest `disconnected` state that step 4 built and step 5
 * verified — not a token prompt, which would blame the operator for a machine
 * being off and offer them nothing that could possibly help.
 *
 * On the desktop this never appears: loopback is exempt, so `/api/auth`
 * answers `authenticated: true` with no token in hand.
 */
function AuthBoundary() {
  const [gate, setGate] = useState<Gate>("checking");

  useEffect(() => {
    const controller = new AbortController();
    fetchAuth(controller.signal)
      .then((status) => {
        if (!status.required || status.authenticated) {
          setGate("open");
          return;
        }
        // A stored token that is refused is a different message from no token
        // at all — otherwise the operator retypes the string that just failed.
        setGate(readToken() ? "rejected" : "first");
      })
      .catch(() => setGate("open"));
    return () => controller.abort();
  }, []);

  if (gate === "checking") return null;
  if (gate === "open") return <View />;
  return <TokenGate reason={gate} onAuthenticated={() => setGate("open")} />;
}

const root = document.getElementById("root");
if (!root) throw new Error("#root is missing from index.html");

createRoot(root).render(
  <StrictMode>
    <AuthBoundary />
  </StrictMode>,
);
