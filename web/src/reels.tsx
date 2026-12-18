import type { ApiMe, ApiReel } from "../../src/api-types";
import { api, useAction, useApi } from "./api";
import { Link } from "./router";
import { date, isBusy, LoadState, Outcome, StatusChip, Thumb } from "./ui";

const CTA_TEXT: Record<ApiReel["cta"], string | null> = {
  none: null,
  detected: "Call to action found: add your message",
  on: "DM set up",
  off: "DM off",
};

export function ReelsPage({ me }: { me: ApiMe }) {
  const { data, error, reload, refresh } = useApi<{ reels: ApiReel[] }>("/reels", (d) => d.reels.some((r) => isBusy(r.status)));
  const look = useAction(async () => {
    await api("POST", "/reels/import");
    await refresh();
  });
  if (!data) return <LoadState error={error} retry={reload} />;
  return (
    <>
      <div className="title">
        <h1>Your Reels</h1>
        <div className="actions">
          <Outcome action={look} done="Up to date" />
          <button className="secondary" onClick={look.run} disabled={look.busy}>{look.busy ? "Checking…" : "Check for new Reels"}</button>
        </div>
      </div>
      {data.reels.length === 0 ? (
        <div className="empty card">
          <h2>No Reels here yet</h2>
          <p>We bring in Reels that @{me.account.username} posted in the last 6 days: Instagram only lets us answer comments that are less than a week old. New Reels show up by themselves within 15 minutes.</p>
        </div>
      ) : (
        <ul className="grid">{data.reels.map((r) => <ReelCard key={r.id} reel={r} />)}</ul>
      )}
    </>
  );
}

function ReelCard({ reel: r }: { reel: ApiReel }) {
  return (
    <li>
      <Link to={`/reels/${r.id}`} className="reel">
        <Thumb src={r.thumbnail} />
        <div className="reel-body">
          <div className="chips">
            <StatusChip status={r.status} />
            <span className={`chip ${r.automation_on ? "ok" : "off"}`}>{r.automation_on ? "On" : "Off"}</span>
          </div>
          <strong className="clamp">{r.title || "Untitled Reel"}</strong>
          {CTA_TEXT[r.cta] && <span className={r.cta === "detected" ? "todo" : "muted"}>{CTA_TEXT[r.cta]}</span>}
          <dl className="counts">
            <div><dd>{r.comments}</dd><dt>comments</dt></div>
            <div><dd>{r.dms}</dd><dt>DMs</dt></div>
            <div><dd>{r.replies}</dd><dt>replies</dt></div>
          </dl>
          {r.posted_at && <span className="muted">{date(r.posted_at)}</span>}
        </div>
      </Link>
    </li>
  );
}
