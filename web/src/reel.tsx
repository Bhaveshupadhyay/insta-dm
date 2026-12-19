import { useEffect, useState } from "react";
import type { ActivityFilter, ApiActivity, ApiCheck, ApiComment, ApiCta, ApiMe, ApiReelDetail } from "../../src/api-types";
import { withFooter } from "../../src/dm-text";
import { api, useAction, useApi, useChanges, useDraft } from "./api";
import { LABELS } from "./labels";
import { Link } from "./router";
import { TryCard } from "./try-it";
import { date, dateTime, Field, isBusy, LoadState, Outcome, SaveBar, StatusChip, Switch, Thumb } from "./ui";

/** Sends a change of this Reel; the page then shows the new state. */
type Change = (method: string, path: string, body?: unknown) => Promise<void>;
interface Part {
  detail: ApiReelDetail;
  change: Change;
}

export function ReelPage({ id, me }: { id: string; me: ApiMe }) {
  const { data, error, reload, refresh, set } = useApi<ApiReelDetail>(`/reels/${id}`, (d) => isBusy(d.reel.status));
  const change = useChanges<ApiReelDetail>({ set, refresh });
  const toggle = useAction((on: boolean) => change("PATCH", `/reels/${id}`, { automation_on: on }));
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
          <Processing detail={data} change={change} />
          <CtaCard detail={data} change={change} me={me} />
          <TryCard detail={data} />
          <UnderstoodCard detail={data} change={change} />
          <RepliesCard detail={data} change={change} />
          <ActivityCard id={id} on={reel.automation_on} />
        </div>
      </div>
    </>
  );
}

// ---------- processing ----------

function Processing({ detail, change }: Part) {
  const { status } = detail.reel;
  if (isBusy(status)) {
    return <p className="notice" role="status"><span className="spinner" aria-hidden /> Processing your Reel… This usually takes a minute or two.</p>;
  }
  if (status === "needs_input") {
    return (
      <div className="notice warn">
        <p><strong>We couldn't watch this Reel.</strong> Instagram doesn't share the video when a Reel uses licensed music. Upload the video, or paste your script under “What the AI understood”. Until then we work from the caption.</p>
        <Upload detail={detail} change={change} />
      </div>
    );
  }
  return status === "ready" ? null : <NotAnalysed detail={detail} change={change} />;
}

/** The analysis failed, or never ran. */
function NotAnalysed({ detail, change }: Part) {
  const { id, status } = detail.reel;
  const retry = useAction(() => change("POST", `/reels/${id}/analyze`));
  return (
    <div className="notice warn">
      <p>{status ? <><strong>We couldn't process this Reel.</strong> We tried several times. You can try again, or upload the video yourself.</> : "This Reel hasn't been analysed yet."}</p>
      <div className="row">
        <button onClick={retry.run} disabled={retry.busy}>{status ? "Try again" : "Analyse it"}</button>
        <Upload detail={detail} change={change} />
      </div>
      <Outcome action={retry} done="" />
    </div>
  );
}

function Upload({ detail, change }: Part) {
  const send = useAction(async (file: File) => {
    if (!file.type.startsWith("video/")) throw new Error("Please choose a video file.");
    if (file.size > 100 * 1024 * 1024) throw new Error("The video can be at most 100 MB.");
    await change("POST", `/reels/${detail.reel.id}/video`, file);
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

const NEW_CTA: ApiCta = { source: "manual", offer: "", intent: "", example_phrases: [], strict_keywords: [], dm_message: "", dm_link: "", enabled: false };

/** Until the creator has saved one, writing a message turns the DM on; they can still switch it off. */
const neverSaved = (cta: ApiCta | null) => !cta || cta.source === "detected";

type CtaForm = ApiCta & { phrases: string; exact: string };

const commaList = (s: string) => s.split(/[,\n]/).map((p) => p.trim()).filter(Boolean);

function CtaCard({ detail, change, me }: Part & { me: ApiMe }) {
  const saved = detail.cta ?? NEW_CTA;
  const form = useDraft<CtaForm>({ ...saved, phrases: saved.example_phrases.join(", "), exact: saved.strict_keywords.join(", ") });
  const v = form.value;
  const save = useAction(async () => {
    const { offer, intent, dm_message, dm_link, enabled } = v;
    const lists = { example_phrases: commaList(v.phrases), strict_keywords: commaList(v.exact) };
    await change("PUT", `/reels/${detail.reel.id}/cta`, { offer, intent, dm_message, dm_link, enabled, ...lists });
    form.saved(v);
  });
  const message = (dm_message: string) => {
    const first = neverSaved(detail.cta) && !v.dm_message;
    form.edit(first ? { dm_message, enabled: true } : { dm_message });
  };
  return (
    <section className="card">
      <h2>Call to action</h2>
      <FoundCta detail={detail} />
      <div className="two">
        <div>
          <Field label="What you offer">{(p) => <input {...p} value={v.offer} maxLength={200} placeholder="My free Notion course" onChange={(e) => form.edit({ offer: e.target.value })} />}</Field>
          <Field label="Who should get it">{(p) => <input {...p} value={v.intent} maxLength={300} placeholder="People asking to get the course" onChange={(e) => form.edit({ intent: e.target.value })} />}</Field>
          <Field label="Example comments" hint="Separate with commas. These are examples, not keywords: “can you share it?” counts too.">
            {(p) => <input {...p} value={v.phrases} placeholder="COURSE, send link" onChange={(e) => form.edit({ phrases: e.target.value })} />}
          </Field>
          <Field label="Exact keywords (optional)" hint="A comment that is only this word always gets the DM, without the AI deciding. Capitals, emoji and punctuation don't matter.">
            {(p) => <input {...p} value={v.exact} placeholder="COURSE" onChange={(e) => form.edit({ exact: e.target.value })} />}
          </Field>
          <Field label="Your message" hint="Your words, never rewritten. One DM per person for this Reel.">
            {(p) => <textarea {...p} rows={3} value={v.dm_message} maxLength={1000} placeholder="Hey! Here's the course I promised 🙌" onChange={(e) => message(e.target.value)} />}
          </Field>
          <Field label="Link">{(p) => <input {...p} type="url" inputMode="url" value={v.dm_link} placeholder="https://" onChange={(e) => form.edit({ dm_link: e.target.value })} />}</Field>
        </div>
        <Preview message={v.dm_message.trim()} link={v.dm_link.trim()} footer={me.settings.dm_footer} />
      </div>
      <Switch label="Send this DM" checked={v.enabled} onChange={(enabled) => form.edit({ enabled })} />
      {v.enabled && <NotSentYet me={me} automationOn={detail.reel.automation_on} />}
      <SaveBar action={save} dirty={form.dirty} label={v.enabled && !saved.enabled ? "Save and turn on" : "Save"} onSave={save.run} />
    </section>
  );
}

const CTA_WHERE = { voiceover: "You say this in the Reel", on_screen: "Shown on screen", caption: "In your caption" };

function FoundCta({ detail: { analysis, reel } }: { detail: ApiReelDetail }) {
  const cta = analysis?.cta;
  if (cta?.found && cta.type === "comment_for_dm") return <blockquote>“{cta.quote}”<footer>{CTA_WHERE[cta.where ?? "caption"]}</footer></blockquote>;
  if (reel.status !== "ready") return null;
  return <p className="muted">We didn't find a “comment and I'll DM you” call to action in this Reel. You can still set one up.</p>;
}

function Preview({ message, link, footer }: { message: string; link: string; footer: boolean }) {
  const dm = withFooter(message.includes(link) ? message : `${message}\n${link}`.trim(), footer);
  return (
    <div className="preview" aria-label="Preview of the DM">
      <span className="muted">Preview</span>
      <p className={dm ? "bubble" : "bubble empty-bubble"}>{dm || "Your message shows here"}</p>
    </div>
  );
}

/** Why a DM that is on isn't sent. */
function NotSentYet({ me, automationOn }: { me: ApiMe; automationOn: boolean }) {
  return (
    <>
      {me.live && !me.dms_live && <p className="hint">DMs are switched off on this server for now. Your message is saved and is sent once they're on.</p>}
      {!automationOn && <p className="hint">This Reel isn't answering comments. Turn that on at the top of the page too.</p>}
    </>
  );
}

// ---------- what the AI understood ----------

const SCRIPT_FROM: Record<string, string> = { manual: "Your own script.", caption: "Taken from your caption.", caption_only: "Taken from your caption." };

function UnderstoodCard({ detail, change }: Part) {
  return (
    <section className="card">
      <h2>What the AI understood</h2>
      <Analysis detail={detail} />
      <h3>Script for public replies</h3>
      <Script detail={detail} change={change} />
    </section>
  );
}

function Analysis({ detail: { analysis: a, reel } }: { detail: ApiReelDetail }) {
  if (!a) return <p className="muted">{isBusy(reel.status) ? "This fills in once processing is done." : "Nothing yet."}</p>;
  const part = (title: string, body: string) => body.trim() && <><h3>{title}</h3><p>{body}</p></>;
  return (
    <>
      {a.basis === "caption" && <p className="muted">From the caption only.</p>}
      {part("Summary", a.summary)}
      {part("Story", a.story)}
      {part("Lesson", a.lesson)}
      <More title="Voiceover" body={a.voiceover} />
      <More title="On-screen text" body={a.on_screen_text} />
    </>
  );
}

const More = ({ title, body }: { title: string; body: string | null }) => (body?.trim() ? <details><summary>{title}</summary><p className="pre">{body}</p></details> : null);

function Script({ detail, change }: Part) {
  const { reel } = detail;
  const [editing, setEditing] = useState(false);
  if (editing) return <ScriptEditor detail={detail} change={change} close={() => setEditing(false)} />;
  return (
    <>
      <p className="muted">{SCRIPT_FROM[reel.script_source ?? ""] ?? (reel.script ? "Written by the AI from your Reel." : "None yet.")} Replies use it to answer questions.</p>
      <More title="Read it" body={reel.script} />
      <button className="secondary" onClick={() => setEditing(true)}>{reel.script ? "Edit script" : "Paste your script"}</button>
    </>
  );
}

function ScriptEditor({ detail: { reel }, change, close }: Part & { close: () => void }) {
  const form = useDraft({ script: reel.script ?? "" });
  const { script } = form.value;
  const save = useAction(async () => {
    const sent = form.value;
    await change("PATCH", `/reels/${reel.id}`, { script });
    if (form.saved(sent)) close();
  });
  return (
    <>
      <Field label="Script" hint={`${script.length} of 4000 characters. Once you edit it, we never overwrite it.`}>
        {(p) => <textarea {...p} rows={10} maxLength={4000} value={script} onChange={(e) => form.edit({ script: e.target.value })} />}
      </Field>
      <div className="row">
        <SaveBar action={save} dirty={form.dirty} onSave={save.run} />
        <button className="secondary" onClick={close} disabled={save.busy}>Cancel</button>
      </div>
    </>
  );
}

// ---------- public replies ----------

function RepliesCard({ detail, change }: Part) {
  const { reel } = detail;
  const form = useDraft({ rate: Math.round(reel.reply_rate * 100), limit: reel.max_thread_replies, faq: reel.faq });
  const v = form.value;
  const save = useAction(async () => {
    await change("PATCH", `/reels/${reel.id}`, { reply_rate: v.rate / 100, max_thread_replies: v.limit, faq: v.faq });
    form.saved(v);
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
            {(p) => <LimitSelect ids={p} limit={v.limit} pick={(limit) => form.edit({ limit })} />}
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

/** null: the server's default. The admin API can set more than 5. */
function LimitSelect({ ids, limit, pick }: { ids: { id: string }; limit: number | null; pick: (n: number | null) => void }) {
  const options = [...new Set([1, 2, 3, 4, 5, limit ?? 1])];
  return (
    <select {...ids} value={limit ?? ""} onChange={(e) => pick(Number(e.target.value) || null)}>
      <option value="">Default</option>
      {options.map((n) => <option key={n} value={n}>{n}</option>)}
    </select>
  );
}

// ---------- activity ----------

const TABS: Array<[ActivityFilter, string]> = [["all", "All"], ["dm", "Got a DM"], ["replied", "Got a reply"], ["skipped", "No answer"]];

function outcomes(c: ApiComment): string[] {
  const dm: Partial<Record<ApiComment["dm_status"], string>> = {
    sent: "DM sent", dry_run: "DM (test only, not sent)", pending: "Waiting", sending: "Sending", review: "Waiting on your Review page",
    duplicate_user: "Already got the DM", failed: "DM failed", expired: "Too old to DM",
  };
  const reply: Partial<Record<ApiComment["reply_status"], string>> = {
    sent: "Replied", dry_run: "Reply (test only, not posted)", queued: "Reply on its way", posting: "Reply on its way", failed: "Reply failed",
  };
  const out = [dm[c.dm_status], reply[c.reply_status]].filter((s) => s !== undefined);
  return out.length ? out : ["No answer"];
}

/** How long the list keeps itself fresh after a check: the answers take a few seconds. */
const WATCH_MS = 60_000;

function ActivityCard({ id, on }: { id: string; on: boolean }) {
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [checked, setChecked] = useState<{ at: number; result: ApiCheck } | null>(null);
  const [watching, setWatching] = useState(false);
  const [list, setList] = useState(0);
  const check = useAction(async () => {
    const result = await api<ApiCheck>("POST", `/reels/${id}/check`);
    setChecked({ at: Date.now(), result });
    if (!result.found) return;
    setWatching(true);
    setList((n) => n + 1); // from the first page, where the new ones are
  });
  useEffect(() => {
    if (!watching) return;
    const t = setTimeout(() => setWatching(false), WATCH_MS);
    return () => clearTimeout(t);
  }, [watching, checked]);
  return (
    <section className="card">
      <h2>Activity</h2>
      <div className="row">
        <button className="secondary" onClick={check.run} disabled={check.busy || !on}>{check.busy ? "Checking…" : "Check for new comments"}</button>
        <Outcome action={check} done="" />
      </div>
      <p className="hint" role="status">{checked && !check.error ? checkedText(checked.result) : "We find new comments by ourselves. This looks for them right now."}</p>
      <div className="tabs" role="group" aria-label="Show">
        {TABS.map(([f, text]) => <button key={f} aria-pressed={f === filter} onClick={() => setFilter(f)}>{text}</button>)}
      </div>
      <CommentList key={`${filter} ${list}`} path={`/reels/${id}/comments?filter=${filter}`} watch={watching} />
    </section>
  );
}

function checkedText({ found, no_author, partial }: ApiCheck): string {
  const hidden = no_author ? ` Instagram didn't tell us who wrote ${no_author === 1 ? "1 comment" : `${no_author} comments`}, so we can't answer ${no_author === 1 ? "it" : "them"}.` : "";
  if (!found) return `No new comments to answer.${hidden}`;
  return `Found ${found === 1 ? "1 new comment" : `${found} new comments`}. The answers show up below in a few seconds; public replies can take a minute or two.${hidden}${partial ? " Instagram stopped answering halfway, so some older comments may be missing." : ""}`;
}

function CommentList({ path, watch }: { path: string; watch: boolean }) {
  // A refresh reads the first page only, so it would take away what "Show more" added.
  const [paged, setPaged] = useState(false);
  const { data, error, reload, set } = useApi<ApiActivity>(path, () => watch && !paged, 3000);
  const more = useAction(async () => {
    const page = await api<ApiActivity>("GET", `${path}&before=${data!.next}`);
    setPaged(true);
    set({ comments: [...data!.comments, ...page.comments], next: page.next });
  });
  if (!data) return <LoadState error={error} retry={reload} />;
  if (!data.comments.length) return <p className="muted">No comments here yet.</p>;
  return (
    <>
      <ul className="comments">
        {data.comments.map((c) => <Comment key={c.id} comment={c} />)}
      </ul>
      {data.next && <button className="secondary" onClick={more.run} disabled={more.busy}>{more.busy ? "Loading…" : "Show more"}</button>}
      <Outcome action={more} done="" />
    </>
  );
}

function Comment({ comment: c }: { comment: ApiComment }) {
  return (
    <li>
      <div className="comment-head">
        <strong>{c.username ? `@${c.username}` : "Someone"}</strong>
        <span className="muted">{dateTime(c.at)}</span>
        {c.label && <LabelChip label={c.label} confidence={c.confidence} />}
      </div>
      <p>{c.text || <em className="muted">{c.erased ? "Deleted after 90 days" : "GIF or sticker"}</em>}</p>
      <span className="muted">{outcomes(c).join(" · ")}</span>
      {c.reply_text && <p className="reply">{c.reply_text}</p>}
    </li>
  );
}

function LabelChip({ label, confidence }: { label: string; confidence: number | null }) {
  return <span className="chip off">{LABELS[label] ?? label}{confidence !== null && ` · ${Math.round(confidence * 100)}%`}</span>;
}
