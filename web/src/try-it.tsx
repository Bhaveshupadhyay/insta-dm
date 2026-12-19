import { useState } from "react";
import type { ApiReelDetail, ApiTry } from "../../src/api-types";
import { api, useAction } from "./api";
import { LABELS } from "./labels";
import { Field, Outcome } from "./ui";

export function TryCard({ detail: { reel } }: { detail: ApiReelDetail }) {
  const [comment, setComment] = useState("");
  const [tried, setTried] = useState<{ comment: string; result: ApiTry } | null>(null);
  const go = useAction(async () => {
    const said = comment.trim();
    if (!said) throw new Error("Please write a comment first.");
    setTried({ comment: said, result: await api<ApiTry>("POST", `/reels/${reel.id}/try`, { comment: said }) });
  });
  return (
    <section className="card">
      <h2>Try it</h2>
      <p className="muted">Write a comment like your followers would, and see what it gets. Nothing is sent or posted. It uses what you have saved.</p>
      <form onSubmit={(e) => (e.preventDefault(), void go.run())}>
        <Field label="A comment">{(p) => <input {...p} value={comment} maxLength={500} placeholder="can you share it pls?" onChange={(e) => setComment(e.target.value)} />}</Field>
        <div className="row">
          <button disabled={go.busy || !comment.trim()}>{go.busy ? "Checking…" : "See what happens"}</button>
          <Outcome action={go} done="" />
        </div>
      </form>
      <div aria-live="polite">{tried && <Result {...tried} rate={reel.reply_rate} />}</div>
    </section>
  );
}

const DM_OFF = {
  no_message: "They want your offer, but this Reel has no message to send yet. Write one under “Call to action”.",
  reel: "This Reel's DM is off, so right now they'd get no DM. This is what happens once you turn it on.",
  server: "DMs are switched off on this server for now. This is what happens once they're on.",
};

const NO_REPLY = {
  off: "None: public replies are off for this Reel.",
  review: "None while the comment waits for you.",
  spam: "None: we don't answer spam.",
  tags: "None: it tags someone else.",
  failed: "We couldn't write a good one just now. When that happens, we post nothing.",
};

function Result({ comment, result: r, rate }: { comment: string; result: ApiTry; rate: number }) {
  return (
    <div className="tried">
      <blockquote>“{comment}”</blockquote>
      <dl>
        <dt>We understood</dt>
        <dd>{understood(r)}</dd>
        <dt>DM</dt>
        <dd>
          {r.dm.verdict === "send" && "Yes, this one:"}
          {r.dm.verdict === "review" && "Not by itself. It waits on your Review page, and if you approve it they get:"}
          {r.dm.verdict === "no" && "No"}
          {r.dm.text && <p className="bubble">{r.dm.text}</p>}
          {r.dm_off && <p className="hint">{DM_OFF[r.dm_off]}</p>}
        </dd>
        <dt>Public reply</dt>
        <dd>
          {r.reply.text ? <p className="reply">{r.reply.text}</p> : NO_REPLY[r.reply.why ?? "failed"]}
          {r.reply.text && <p className="hint">Replies are written fresh each time{rate < 1 ? `, and only ${Math.round(rate * 100)}% of comments get one` : ""}.</p>}
        </dd>
      </dl>
    </div>
  );
}

function understood(r: ApiTry): string {
  if (r.exact) return "Wants the offer: it's one of your exact keywords";
  const sure = r.confidence === null ? "" : ` (${Math.round(r.confidence * 100)}% sure it's a request)`;
  return `${LABELS[r.label] ?? r.label}${sure}`;
}
