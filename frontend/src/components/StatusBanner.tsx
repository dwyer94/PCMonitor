import type { Health } from "../api/types";
import type { FeedState } from "../api/useLiveFeed";
import type { LayoutStatus, SaveStatus } from "../state/useDashboard";

interface Props {
  state: FeedState;
  stale: boolean;
  age: number;
  health: Health | null;
  layoutStatus: LayoutStatus;
  saveStatus: SaveStatus;
  layoutError: string | null;
}

interface Notice {
  tone: "warm" | "critical";
  headline: string;
  detail: string;
}

/** What the dashboard is prepared to say about itself.
 *
 * A stale dashboard that looks live is worse than one that admits it is
 * broken — that sentence is in the brief and this component is where it is
 * enforced. `frozen` gets the loudest treatment of the three because it is the
 * only failure that otherwise looks like perfect health: LHM wedges, keeps
 * answering HTTP 200, and every number on screen stays plausible forever.
 */
function noticesFor(state: FeedState, stale: boolean, age: number, health: Health | null): Notice[] {
  const notices: Notice[] = [];
  const sources = Object.values(health?.sources ?? {});

  // Above `disconnected`, and never folded into it. The backend is up and
  // answering correctly; what is wrong is the token, and no amount of
  // reconnecting will change that — so the feed has stopped trying, and saying
  // "reconnecting" here would be a lie about both the fault and the remedy.
  if (state === "unauthorized") {
    notices.push({
      tone: "critical",
      headline: "not authorised",
      detail:
        "The backend rejected this browser's token, so the live feed has stopped. " +
        "Nothing below is current. Re-enter the token to reconnect.",
    });
  }

  if (state === "disconnected") {
    notices.push({
      tone: "critical",
      headline: "disconnected",
      detail:
        "The live feed is down and reconnecting. Every value below is the last one that arrived, not the current one.",
    });
  }

  // Driven by the poller state, not by `health.sources`.
  //
  // This was the bug: a `frame` message carries only `state`, and a full
  // `health` block arrives on a snapshot — which the hub sends on a *layout*
  // change, not a state change. So `sources[...].frozen` stayed false forever
  // and the loudest banner in the app never appeared, in exactly the failure
  // mode the brief singles out as the dangerous one. The state word arrives on
  // every single frame, so that is what the headline hangs off; the per-source
  // detail below is enrichment, and its absence must not silence the warning.
  if (state === "frozen") {
    const wedged = sources.find((source) => source.frozen);
    const name = wedged?.name ?? "the source";
    const polls = wedged ? `${wedged.identical_polls} polls` : "many polls";
    notices.push({
      tone: "critical",
      headline: "source frozen",
      detail:
        `${name} has returned byte-identical data for ${polls} and is still answering normally. ` +
        "These readings are not current, and the hardware behind them is unobserved.",
    });
  }

  if (state === "down") {
    notices.push({
      tone: "critical",
      headline: "no source reporting",
      detail: "The backend is polling but no source returned a reading.",
    });
  }

  if (state === "degraded") {
    const failed = sources.filter((source) => !source.ok);
    notices.push({
      tone: "warm",
      headline: "degraded",
      detail: failed.length
        ? failed.map((source) => `${source.name}: ${source.error ?? "not reporting"}`).join(" · ")
        : "One of the sensor sources is not reporting. Some sensors are missing rather than wrong.",
    });
  }

  for (const source of sources) {
    if (source.diagnostic?.likely_not_elevated) {
      notices.push({
        tone: "warm",
        headline: "libre hardware monitor is not elevated",
        detail:
          source.diagnostic.detail ??
          "Without Administrator, LHM silently omits CPU package temperatures and fan tachometers.",
      });
    }
  }

  // Frames have stopped arriving even though nothing above admits a fault.
  if (stale && state !== "disconnected" && !notices.some((n) => n.tone === "critical")) {
    notices.push({
      tone: "critical",
      headline: "feed stalled",
      detail: `No frame for ${age.toFixed(0)} seconds. The socket is open, so this is the backend or the network, not a dropped connection.`,
    });
  }

  return notices;
}

/** What the dashboard is prepared to say about its own arrangement.
 *
 * Warm, never critical. The telemetry is fine in both of these; what is at
 * risk is the arrangement of the tiles, and spending the critical colour on
 * that would put a lost dashboard layout on the same footing as a wedged
 * sensor source. But they are said out loud, because the alternative is a grid
 * that silently stopped persisting and looks exactly like one that has not.
 */
function layoutNotices(
  layoutStatus: LayoutStatus,
  saveStatus: SaveStatus,
  error: string | null,
): Notice[] {
  if (layoutStatus === "unavailable") {
    return [
      {
        tone: "warm",
        headline: "layout not loaded",
        detail:
          `The saved layout could not be read${error ? ` — ${error}` : ""}. Nothing will be ` +
          "written back, so whatever is stored is intact; anything rearranged now is not kept.",
      },
    ];
  }
  if (saveStatus === "failed") {
    return [
      {
        tone: "warm",
        headline: "layout not saved",
        detail:
          `The last change could not be stored${error ? ` — ${error}` : ""}. The dashboard on ` +
          "screen is correct, but a reload will bring back the last arrangement that saved.",
      },
    ];
  }
  return [];
}

export function StatusBanner({
  state,
  stale,
  age,
  health,
  layoutStatus,
  saveStatus,
  layoutError,
}: Props) {
  const notices = [
    ...noticesFor(state, stale, age, health),
    ...layoutNotices(layoutStatus, saveStatus, layoutError),
  ];
  if (notices.length === 0) return null;

  return (
    <div className="banners">
      {notices.map((notice) => (
        <div key={notice.headline} className="banner" data-tone={notice.tone}>
          <span className="banner-hatch" aria-hidden="true" />
          <span className="label banner-head">{notice.headline}</span>
          <span className="banner-detail">{notice.detail}</span>
        </div>
      ))}
    </div>
  );
}
