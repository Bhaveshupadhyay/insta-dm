import { useState } from "react";
import type { ActivityFilter, ApiActivity, ApiComment, ApiCta, ApiMe, ApiReelDetail } from "../../src/api-types";
import { api, useAction, useApi, useDraft } from "./api";
import { Link } from "./router";
import { date, dateTime, Field, isBusy, LoadState, Outcome, SaveBar, StatusChip, Switch, Thumb } from "./ui";

type Update = (d: ApiReelDetail) => void;
interface Part {
  detail: ApiReelDetail;
  update: Update;
}

export function ReelPage({ id, me }: { id: string; me: ApiMe }) {
  const { data, error, reload, set } = useApi<ApiReelDetail>(`/reels/${id}`, (d) => isBusy(d.reel.status));
  const toggle = useAction(async (on: boolean) => set(await api("PATCH", `/reels/${id}`, { automation_on: on })));
  if (!data) return <LoadState error={error} retry={reload} />;
  const { reel } = data;
  return (
    <>
      <Link to="/" className="back">← Your Reels</Link>
      <div className="detail">
        <aside>
          <Thumb src={reel.thumbnail} className="big" />
          <StatusChip status={reel.status} />
          {reel.posted_at && <span className="muted">Posted {date(reel.posted_at)}</span>}
          {reel.permalink && <a href={reel.permalink} target="_blank" rel="noreferrer">Open in Instagram</a>}
        </aside>
        <div className="sections">
          <div className="title">
            <h1>{reel.title || "Untitled Reel"}</h1>
            <Switch label={reel.automation_on ? "Answering comments" : "Not answering"} checked={reel.automation_on} disabled={toggle.busy} onChange={toggle.run} />
          </div>
          <Outcome action={toggle} done="" />
          <Processing detail={data} update={set} />
          <CtaCard detail={data} update={set} me={me} />
          <UnderstoodCard detail={data} update={set} />
          <RepliesCard detail={data} update={set} />
          <ActivityCard id={id} />
        </div>
      </div>
    </>
  );
}

// ---------- processing ----------

function Processing({ detail, update }: Part) {
  const { id, status } = detail.reel;
  const retry = useAction(async () => update(await api("POST", `/reels/${id}/analyze`)));
  if (isBusy(status)) {
    return <p className="notice" role="status"><span className="spinner" aria-hidden /> Processing your Reel… This usually takes a minute or two.</p>;
  }
  if (status === "needs_input") {
    return (
      <div className="notice warn">
        <p><strong>We couldn't watch this Reel.</strong> Instagram doesn't share the video when a Reel uses licensed music. Upload the video, or paste your script under “What the AI understood”. Until then we work from the caption.</p>
        <Upload detail={detail} update={update} />
      </div>
    );
  }
  if (status === "failed" || status === null) {
    return (
      <div className="notice warn">
        <p>{status ? <><strong>We couldn't process this Reel.</strong> We tried several times. You can try again, or upload the video yourself.</> : "This Reel hasn't been analysed yet."}</p>
        <div className="row">
          <button onClick={retry.run} disabled={retry.busy}>{status ? "Try again" : "Analyse it"}</button>
          <Upload detail={detail} update={update} />
        </div>
        <Outcome action={retry} done="" />
      </div>
    );
  }
  return null;
}

function Upload({ detail, update }: Part) {
  const send = useAction(async (file: File) => {
    if (!file.type.startsWith("video/")) throw new Error("Please choose a video file.");
    if (file.size > 100 * 1024 * 1024) throw new Error("The video can be at most 100 MB.");
    update(await api("POST", `/reels/${detail.reel.id}/video`, file));
  });
  return (
    <div className="row">
      <label className={`button secondary ${send.busy ? "disabled" : ""}`}>
        {send.busy ? "Uploading…" : "Upload the video"}
        <input type="file" accept="video/*" className="visually-hidden" disabled={send.busy} onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void send.run(file);
        }} />
      </label>
      <Outcome action={send} done="" />
    </div>
  );
}

// ---------- call to action ----------

const NEW_CTA: ApiCta = { source: "manual", offer: "", intent: "", example_phrases: [], dm_message: "", dm_link: "", enabled: false };

function CtaCard({ detail, update, me }: Part & { me: ApiMe }) {
  const found = detail.analysis?.cta.found ? detail.analysis.cta : null;
  const saved = detail.cta ?? NEW_CTA;
  // Until the creator has saved one, writing a message turns the DM on; they can still switch it off.
  const first = !detail.cta || detail.cta.source === "detected";
  const form = useDraft({ ...saved, phrases: saved.example_phrases.join(", ") });
  const v = form.value;
  const save = useAction(async () => {
    const { offer, intent, dm_message, dm_link, enabled } = v;
    const example_phrases = v.phrases.split(/[,\n]/).map((p) => p.trim()).filter(Boolean);
    update(await api("PUT", `/reels/${detail.reel.id}/cta`, { offer, intent, dm_message, dm_link, enabled, example_phrases }));
    form.reset();
  });
  const preview = [v.dm_message.trim(), v.dm_message.includes(v.dm_link.trim()) ? "" : v.dm_link.trim()].filter(Boolean).join("\n");
  return (
    <section className="card">
      <h2>Call to action</h2>
      {found?.type === "comment_for_dm" ? (
        <blockquote>“{found.quote}”<footer>{{ voiceover: "You say this in the Reel", on_screen: "Shown on screen", caption: "In your caption" }[found.where ?? "caption"]}</footer></blockquote>
      ) : detail.reel.status === "ready" ? (
        <p className="muted">We didn't find a “comment and I'll DM you” call to action in this Reel. You can still set one up.</p>
      ) : null}
      <div className="two">
        <div>
          <Field label="What you offer">{(p) => <input {...p} value={v.offer} maxLength={200} placeholder="My free Notion course" onChange={(e) => form.edit({ offer: e.target.value })} />}</Field>
          <Field label="Who should get it">{(p) => <input {...p} value={v.intent} maxLength={300} placeholder="People asking to get the course" onChange={(e) => form.edit({ intent: e.target.value })} />}</Field>
          <Field label="Example comments" hint="Separate with commas. These are examples, not keywords: “can you share it?” counts too.">
            {(p) => <input {...p} value={v.phrases} placeholder="COURSE, send link" onChange={(e) => form.edit({ phrases: e.target.value })} />}
          </Field>
          <Field label="Your message" hint="Sent exactly as you write it. One DM per person for this Reel.">
            {(p) => <textarea {...p} rows={3} value={v.dm_message} maxLength={1000} placeholder="Hey! Here's the course I promised 🙌" onChange={(e) => form.edit({ dm_message: e.target.value, ...(first && !v.dm_message && { enabled: true }) })} />}
          </Field>
          <Field label="Link">{(p) => <input {...p} type="url" inputMode="url" value={v.dm_link} placeholder="https://" onChange={(e) => form.edit({ dm_link: e.target.value })} />}</Field>
        </div>
        <div className="preview" aria-label="Preview of the DM">
          <span className="muted">Preview</span>
          <p className={preview ? "bubble" : "bubble empty-bubble"}>{preview || "Your message shows here"}</p>
        </div>
      </div>
      <Switch label="Send this DM" checked={v.enabled} onChange={(enabled) => form.edit({ enabled })} />
      {v.enabled && me.live && !me.dms_live && <p className="hint">DMs are switched off on this server for now. Your message is saved and is sent once they're on.</p>}
      {v.enabled && !detail.reel.automation_on && <p className="hint">This Reel isn't answering comments. Turn that on at the top of the page too.</p>}
      <SaveBar action={save} dirty={form.dirty} label={v.enabled && !saved.enabled ? "Save and turn on" : "Save"} onSave={save.run} />
    </section>
  );
}

// ---------- what the AI understood ----------

const SCRIPT_FROM: Record<string, string> = { manual: "Your own script.", caption: "Taken from your caption.", caption_only: "Taken from your caption." };

function UnderstoodCard({ detail, update }: Part) {
  const { reel, analysis: a } = detail;
  const [editing, setEditing] = useState(false);
  const form = useDraft({ script: reel.script ?? "" });
  const save = useAction(async () => {
    update(await api("PATCH", `/reels/${reel.id}`, { script: form.value.script }));
    form.reset();
    setEditing(false);
  });
  const part = (title: string, body: string | undefined) => body?.trim() && <><h3>{title}</h3><p>{body}</p></>;
  const more = (title: string, body: string | undefined) => body?.trim() && <details><summary>{title}</summary><p className="pre">{body}</p></details>;
  return (
    <section className="card">
      <h2>What the AI understood</h2>
      {a ? (
        <>
          {a.basis === "caption" && <p className="muted">From the caption only.</p>}
          {part("Summary", a.summary)}
          {part("Story", a.story)}
          {part("Lesson", a.lesson)}
          {more("Voiceover", a.voiceover)}
          {more("On-screen text", a.on_screen_text)}
        </>
      ) : (
        <p className="muted">{isBusy(reel.status) ? "This fills in once processing is done." : "Nothing yet."}</p>
      )}
      <h3>Script for public replies</h3>
      {editing ? (
        <>
          <Field label="Script" hint={`${form.value.script.length} of 4000 characters. Once you edit it, we never overwrite it.`}>
            {(p) => <textarea {...p} rows={10} maxLength={4000} value={form.value.script} onChange={(e) => form.edit({ script: e.target.value })} />}
          </Field>
          <div className="row">
            <SaveBar action={save} dirty={form.dirty} onSave={save.run} />
            <button className="secondary" onClick={() => (form.reset(), setEditing(false))}>Cancel</button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">{SCRIPT_FROM[reel.script_source ?? ""] ?? (reel.script ? "Written by the AI from your Reel." : "None yet.")} Replies use it to answer questions.</p>
          {reel.script && <details><summary>Read it</summary><p className="pre">{reel.script}</p></details>}
          <button className="secondary" onClick={() => setEditing(true)}>{reel.script ? "Edit script" : "Paste your script"}</button>
        </>
      )}
    </section>
  );
}

// ---------- public replies ----------

function RepliesCard({ detail, update }: Part) {
  const { reel } = detail;
  const form = useDraft({ rate: Math.round(reel.reply_rate * 100), limit: reel.max_thread_replies, faq: reel.faq });
  const v = form.value;
  const save = useAction(async () => {
    update(await api("PATCH", `/reels/${reel.id}`, { reply_rate: v.rate / 100, max_thread_replies: v.limit, faq: v.faq }));
    form.reset();
  });
  return (
    <section className="card">
      <h2>Public replies</h2>
      <Switch label="Reply under comments" checked={v.rate > 0} onChange={(on) => form.edit({ rate: on ? 100 : 0 })} />
      {v.rate > 0 && (
        <>
          <Field label={`Reply to ${v.rate}% of comments`} hint="Replying to every comment can look automated. 50–80% feels natural.">
            {(p) => <input {...p} type="range" min={5} max={100} step={5} value={v.rate} onChange={(e) => form.edit({ rate: Number(e.target.value) })} />}
          </Field>
          <Field label="Most replies in one thread">
            {(p) => (
              <select {...p} value={v.limit ?? ""} onChange={(e) => form.edit({ limit: e.target.value ? Number(e.target.value) : null })}>
                <option value="">Default (3)</option>
                {[1, 2, 3, 4, 5].concat(v.limit && v.limit > 5 ? [v.limit] : []).map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            )}
          </Field>
          <Field label="Facts for answering questions" hint="Prices, dates, how to join. Replies never guess: without a fact here or in the script, they invite the person to DM you.">
            {(p) => <textarea {...p} rows={4} maxLength={3000} value={v.faq} onChange={(e) => form.edit({ faq: e.target.value })} />}
          </Field>
        </>
      )}
      <SaveBar action={save} dirty={form.dirty} onSave={save.run} />
    </section>
  );
}

// ---------- activity ----------

const TABS: Array<[ActivityFilter, string]> = [["all", "All"], ["dm", "Got a DM"], ["replied", "Got a reply"], ["skipped", "No answer"]];
const LABELS: Record<string, string> = { wants_link: "Wants the offer", question: "Question", spam: "Spam", review: "Not sure", other: "Other" };

function outcomes(c: ApiComment): string[] {
  const dm: Partial<Record<ApiComment["dm_status"], string>> = {
    sent: "DM sent", dry_run: "DM (test only, not sent)", pending: "Waiting", sending: "Sending", review: "Not sure, so no DM",
    duplicate_user: "Already got the DM", failed: "DM failed", expired: "Too old to DM",
  };
  const reply: Partial<Record<ApiComment["reply_status"], string>> = {
    sent: "Replied", dry_run: "Reply (test only, not posted)", queued: "Reply on its way", posting: "Reply on its way", failed: "Reply failed",
  };
  const out = [dm[c.dm_status], reply[c.reply_status]].filter((s) => s !== undefined);
  return out.length ? out : ["No answer"];
}

function ActivityCard({ id }: { id: string }) {
  const [filter, setFilter] = useState<ActivityFilter>("all");
  return (
    <section className="card">
      <h2>Activity</h2>
      <div className="tabs" role="group" aria-label="Show">
        {TABS.map(([f, text]) => <button key={f} aria-pressed={f === filter} onClick={() => setFilter(f)}>{text}</button>)}
      </div>
      <CommentList key={filter} path={`/reels/${id}/comments?filter=${filter}`} />
    </section>
  );
}

function CommentList({ path }: { path: string }) {
  const { data, error, reload, set } = useApi<ApiActivity>(path);
  const more = useAction(async () => {
    const page = await api<ApiActivity>("GET", `${path}&before=${data!.next}`);
    set({ comments: [...data!.comments, ...page.comments], next: page.next });
  });
  if (!data) return <LoadState error={error} retry={reload} />;
  if (!data.comments.length) return <p className="muted">No comments here yet.</p>;
  return (
    <>
      <ul className="comments">
        {data.comments.map((c) => (
          <li key={c.id}>
            <div className="comment-head">
              <strong>{c.username ? `@${c.username}` : "Someone"}</strong>
              <span className="muted">{dateTime(c.at)}</span>
              {c.label && <span className="chip off">{LABELS[c.label] ?? c.label}{c.confidence !== null && ` · ${Math.round(c.confidence * 100)}%`}</span>}
            </div>
            <p>{c.text || <em className="muted">GIF or sticker</em>}</p>
            <span className="muted">{outcomes(c).join(" · ")}</span>
            {c.reply_text && <p className="reply">{c.reply_text}</p>}
          </li>
        ))}
      </ul>
      {data.next && <button className="secondary" onClick={more.run} disabled={more.busy}>{more.busy ? "Loading…" : "Show more"}</button>}
      <Outcome action={more} done="" />
    </>
  );
}
