import type { ApiMe, ApiReview, ApiReviewItem } from "../../src/api-types";
import { useAction, useApi, useChanges } from "./api";
import { Link } from "./router";
import { dateTime, LoadState, Outcome, Thumb } from "./ui";

const always = () => true;

/** Comments we weren't sure about: the creator decides who gets the DM. */
export function ReviewPage({ me, refresh: refreshMe }: { me: ApiMe; refresh: () => Promise<void> }) {
  const { data, error, reload, refresh, set } = useApi<ApiReview>("/review", always, 60_000); // the time left runs out
  const change = useChanges<ApiReview>({ set, refresh });
  if (!data) return <LoadState error={error} retry={reload} />;
  const decide = async (id: string, action: "dm" | "skip") => {
    await change("POST", `/review/${id}`, { action });
    await refreshMe().catch(() => undefined); // only the number in the menu
  };
  return (
    <div className="medium">
      <h1>Review</h1>
      <p className="lead">We weren't sure if these people want what you offer, so nobody got a DM yet. You decide.</p>
      {data.delayed && <p className="notice warn" role="status">Your choice is saved, but we can't send DMs right this moment. We'll try again by ourselves, usually within half an hour.</p>}
      {data.comments.length ? (
        <ul className="card comments">
          {data.comments.map((c) => <ReviewItem key={c.id} item={c} me={me} decide={decide} />)}
        </ul>
      ) : (
        <div className="empty">
          <h2>Nothing to review</h2>
          <p className="muted">Clear requests get their DM by themselves. Comments we aren't sure about show up here.</p>
        </div>
      )}
      {data.total > data.comments.length && <p className="muted">Showing the {data.comments.length} oldest of {data.total}. The rest follow as you decide.</p>}
    </div>
  );
}

const left = (hours: number) => (hours >= 48 ? `${Math.floor(hours / 24)} days left` : hours >= 1 ? `${hours} h left` : "Less than an hour left");

function ReviewItem({ item: c, me, decide }: { item: ApiReviewItem; me: ApiMe; decide: (id: string, action: "dm" | "skip") => Promise<void> }) {
  const act = useAction((action: "dm" | "skip") => decide(c.id, action));
  const who = c.username ? `@${c.username}` : "Someone";
  return (
    <li className="review">
      <Thumb src={c.reel.thumbnail} />
      <div>
        <div className="comment-head">
          <strong>{who}</strong>
          <span className="muted">{dateTime(c.at)}</span>
          <span className={`chip ${c.hours_left < 24 ? "warn" : "off"}`}>{left(c.hours_left)}</span>
        </div>
        <p>{c.text}</p>
        <p className="muted">
          {c.confidence === null ? "We couldn't check this one" : `${Math.round(c.confidence * 100)}% sure it's a request`} · on <Link to={`/reels/${c.reel.id}`}>{c.reel.title || "Untitled Reel"}</Link>
        </p>
        <div className="row">
          <button className="small" onClick={() => act.run("dm")} disabled={act.busy || !c.can_send} aria-label={`Send the DM to ${who}`}>Send DM</button>
          <button className="small secondary" onClick={() => act.run("skip")} disabled={act.busy} aria-label={`Skip ${who}`}>Skip</button>
          {!c.can_send && <span className="hint">{me.dms_live ? "This Reel's DM or its automation is off." : "DMs are switched off on this server for now."}</span>}
          <Outcome action={act} done="" />
        </div>
      </div>
    </li>
  );
}
