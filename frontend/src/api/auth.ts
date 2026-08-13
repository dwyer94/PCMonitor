/** The shared token, and how it gets onto a phone.
 *
 * Two mechanisms, because the honest one is unusable on its own. A 32-character
 * random string typed on a phone keyboard is typed wrong, and the second
 * attempt is typed wrong too — so the normal path is a link
 * (`http://pcmonitor.local:8088/m?token=…`) opened once, from which the token is
 * lifted, stored, and **removed from the address bar**. The typed field stays
 * for the case where the link is not available.
 *
 * Stripping the query is not cosmetic. Left there it survives into the phone's
 * history, into the title of a shared or bookmarked page, and into any
 * screenshot of the dashboard — and it is the only credential this system has.
 */

const TOKEN_KEY = "pcmonitor.token.v1";

/** iOS Safari in private browsing throws on `localStorage.setItem`, and a
 *  phone is where this app is most likely to meet that. Falling back to a
 *  module-level variable keeps the session working; it is lost on reload,
 *  which is a far better outcome than the page failing to load at all. */
let memory: string | null = null;

export function readToken(): string | null {
  if (memory !== null) return memory;
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function writeToken(token: string): void {
  memory = token;
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* private browsing; `memory` carries it for this session */
  }
}

export function clearToken(): void {
  memory = null;
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* nothing stored to remove */
  }
}

/** Lift `?token=…` out of the URL, store it, and rewrite the address bar.
 *
 * Called once before anything renders. `replaceState` rather than `pushState`
 * so the back button does not walk back onto the credential.
 */
export function adoptTokenFromUrl(): void {
  const url = new URL(location.href);
  const token = url.searchParams.get("token");
  if (!token) return;
  writeToken(token);
  url.searchParams.delete("token");
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

/** Authorization header for a fetch, or nothing when there is no token.
 *
 * Sent even on loopback, where the backend exempts it. Deciding here whether
 * the request "needs" a token would mean this file knowing the backend's
 * exemption rules, which is exactly the sort of duplicated policy that goes
 * out of step. Send it; let the one place that decides, decide. */
export function authHeaders(): Record<string, string> {
  const token = readToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** A WebSocket URL carrying the token.
 *
 * The query string is not a preference — browsers give `WebSocket` no way to
 * set a request header. See `backend/pcmonitor/auth.py` for why that is
 * acceptable here and what the alternatives cost. */
export function withToken(url: string): string {
  const token = readToken();
  if (!token) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}token=${encodeURIComponent(token)}`;
}
