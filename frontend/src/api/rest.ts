import { authHeaders } from "./auth";
import type {
  AuthStatus,
  HealthResponse,
  HistoryCatalogRow,
  HistoryEvent,
  HistoryResponse,
  HistoryStats,
  LayoutDoc,
  SensorMeta,
} from "./types";

/** A layout that has never been saved — a 404, and nothing else.
 *
 * This exists as its own type because the difference between "there is no
 * layout" and "we could not find out whether there is a layout" decides
 * whether the client is allowed to write one. The first is the documented
 * first-run state; the second is a backend that is down, and treating it as
 * the first would overwrite a good dashboard with a starter set. Any other
 * failure stays an ordinary Error and is handled as such.
 */
export class LayoutMissing extends Error {}

/** A 401, and nothing else.
 *
 * Its own type for the same reason `LayoutMissing` is: the caller has to act
 * differently. A 401 is not a transient failure to be retried on a timer — it
 * will answer 401 forever until a human supplies a different token — so
 * anything reconnecting has to stop and ask rather than spin. */
export class Unauthorized extends Error {}

/** Every path here is relative and same-origin. There is no base URL and no
 *  environment variable holding one: production serves this bundle from the
 *  backend because LHM sets no CORS headers, and the dev server proxies so
 *  that development runs the identical topology. */
/** The most useful sentence available about why a request failed.
 *
 * FastAPI answers a validation failure with `detail` as an array of per-field
 * objects rather than a string, and a layout PUT is the first request here that
 * can plausibly trip one. Rendering `[object Object]` at the operator would
 * hide the one message that says what is actually wrong. */
async function errorDetail(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    const detail = body.detail;
    if (typeof detail === "string" && detail) return detail;
    if (Array.isArray(detail)) {
      const messages = detail
        .map((item) => (item as { msg?: string })?.msg)
        .filter((msg): msg is string => typeof msg === "string");
      if (messages.length > 0) return messages.join("; ");
    }
  } catch {
    /* a non-JSON error body is still an error */
  }
  return `${response.status} ${response.statusText}`;
}

async function getJSON<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    signal,
    headers: { accept: "application/json", ...authHeaders() },
  });
  if (response.status === 401) throw new Unauthorized(await errorDetail(response));
  if (!response.ok) throw new Error(await errorDetail(response));
  return (await response.json()) as T;
}

/** Whether this backend wants a token, and whether the one we hold is good.
 *
 * Deliberately not gated by the thing it reports on. Everything else here can
 * answer 401; this endpoint answers the question "is that 401 about me". */
export function fetchAuth(signal?: AbortSignal): Promise<AuthStatus> {
  return getJSON<AuthStatus>("/api/auth", signal);
}

/** Check a token without storing it.
 *
 * The gate must not write a token to localStorage before knowing it works, or
 * a typo becomes a stored credential that fails every request until someone
 * clears it — on a phone, with no obvious way to. */
export async function checkToken(token: string): Promise<boolean> {
  const response = await fetch("/api/auth", {
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(await errorDetail(response));
  const status = (await response.json()) as AuthStatus;
  return status.authenticated;
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return getJSON<HealthResponse>("/api/health", signal);
}

export function fetchSensors(
  includeStatic: boolean,
  signal?: AbortSignal,
): Promise<{ sensors: SensorMeta[] }> {
  return getJSON(`/api/sensors?include_static=${includeStatic}`, signal);
}

export function fetchHistory(
  keys: string[],
  fromTs: number,
  toTs: number,
  signal?: AbortSignal,
  maxPoints?: number,
): Promise<HistoryResponse> {
  const query = new URLSearchParams({
    sensors: keys.join(","),
    from: String(fromTs),
    to: String(toTs),
    tier: "auto",
  });
  // Left to the backend's default (5,000) unless a caller has a reason. The
  // history view has one: it knows how many pixels wide its chart is, and
  // asking for ten points per pixel spends a phone's radio on detail the
  // screen cannot draw.
  if (maxPoints) query.set("max_points", String(maxPoints));
  return getJSON<HistoryResponse>(`/api/history?${query}`, signal);
}

export function fetchEvents(
  fromTs: number,
  toTs: number,
  signal?: AbortSignal,
  limit = 500,
): Promise<{ count: number; events: HistoryEvent[] }> {
  const query = new URLSearchParams({
    from: String(fromTs),
    to: String(toTs),
    limit: String(limit),
  });
  return getJSON(`/api/events?${query}`, signal);
}

export function fetchHistoryStats(signal?: AbortSignal): Promise<HistoryStats> {
  return getJSON<HistoryStats>("/api/history/stats", signal);
}

/** Every sensor the database has ever held, current or not. */
export function fetchHistorySensors(
  signal?: AbortSignal,
): Promise<{ count: number; sensors: HistoryCatalogRow[] }> {
  return getJSON("/api/history/sensors", signal);
}

/** Pull an export and hand it to the browser as a download.
 *
 * Not an `<a href download>`, and the reason is the token. An anchor cannot
 * carry an `Authorization` header, so a link would have to put the token in the
 * URL — where it would land in the browser's download history and, on any
 * backend that logs, in the log. Fetching it instead keeps the credential in a
 * header exactly like every other request here, and costs one Blob.
 *
 * The filename comes from `Content-Disposition` rather than being rebuilt on
 * this side: the backend already decides it, and it encodes the tier and any
 * stride. Two implementations of that name would eventually disagree, and the
 * disagreement would be a file claiming a resolution it does not have.
 */
export async function downloadExport(
  path: string,
  fallbackName: string,
): Promise<{ filename: string; rows: number | null; tier: string | null; stride: number }> {
  const response = await fetch(path, { headers: { ...authHeaders() } });
  if (response.status === 401) throw new Unauthorized(await errorDetail(response));
  if (!response.ok) throw new Error(await errorDetail(response));

  const disposition = response.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  const filename = match?.[1] ?? fallbackName;
  const rows = Number(response.headers.get("x-pcmonitor-rows"));
  const stride = Number(response.headers.get("x-pcmonitor-stride"));

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoked on the next tick rather than immediately: Safari has been known to
  // cancel a download whose object URL is released in the same task as the
  // click that started it.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);

  return {
    filename,
    rows: Number.isFinite(rows) ? rows : null,
    tier: response.headers.get("x-pcmonitor-tier"),
    stride: Number.isFinite(stride) && stride > 0 ? stride : 1,
  };
}

/** One view's saved layout. Rejects with `LayoutMissing` on a 404 and with an
 *  ordinary Error on anything else, because the caller must tell them apart. */
export async function fetchLayout(name: string, signal?: AbortSignal): Promise<LayoutDoc> {
  const response = await fetch(`/api/layout/${name}`, {
    signal,
    headers: { accept: "application/json", ...authHeaders() },
  });
  if (response.status === 404) throw new LayoutMissing(`no layout named '${name}'`);
  // Above the generic branch, and never collapsed into `LayoutMissing`. A 401
  // is "I was not allowed to find out whether there is a layout", which is the
  // answer that must not grant permission to write one.
  if (response.status === 401) throw new Unauthorized(await errorDetail(response));
  if (!response.ok) throw new Error(await errorDetail(response));
  return (await response.json()) as LayoutDoc;
}

export async function saveLayout(
  name: string,
  doc: Omit<LayoutDoc, "name" | "created_ts" | "updated_ts">,
): Promise<LayoutDoc> {
  const response = await fetch(`/api/layout/${name}`, {
    method: "PUT",
    headers: { "content-type": "application/json", accept: "application/json", ...authHeaders() },
    body: JSON.stringify(doc),
  });
  if (response.status === 401) throw new Unauthorized(await errorDetail(response));
  if (!response.ok) throw new Error(await errorDetail(response));
  return (await response.json()) as LayoutDoc;
}
