import { useState } from "react";
import type { ApiMe } from "../../src/api-types";
import { api, useAction, useDraft } from "./api";
import { DM_FOOTER } from "../../src/dm-text";
import { date, Field, Outcome, SaveBar, Switch } from "./ui";
import { blankExamplesRemoved, VoiceForm } from "./voice-form";

export function SettingsPage({ me, refresh }: { me: ApiMe; refresh: () => Promise<void> }) {
  return (
    <div className="narrow">
      <h1>Settings</h1>
      <VoiceCard me={me} refresh={refresh} />
      <LimitCard me={me} refresh={refresh} />
      <PauseCard me={me} refresh={refresh} />
      <DisconnectCard me={me} />
    </div>
  );
}

type Props = { me: ApiMe; refresh: () => Promise<void> };

function VoiceCard({ me, refresh }: Props) {
  const form = useDraft(me.settings.voice ?? me.settings.voice_default);
  const save = useAction(async () => {
    const sent = form.value;
    await api("PUT", "/settings", { voice: blankExamplesRemoved(sent) });
    await refresh();
    form.saved(sent);
  });
  return (
    <section className="card">
      <h2>Your voice</h2>
      <VoiceForm value={form.value} edit={form.edit} />
      <SaveBar action={save} dirty={form.dirty} onSave={save.run} />
    </section>
  );
}

function LimitCard({ me, refresh }: Props) {
  const s = me.settings;
  const form = useDraft({ limit: String(s.dm_per_hour) });
  const save = useAction(async () => {
    const sent = form.value;
    const n = Number(sent.limit);
    if (!sent.limit.trim() || !Number.isInteger(n)) throw new Error("Please enter a whole number.");
    await api("PUT", "/settings", { dm_per_hour: n });
    await refresh();
    form.saved(sent);
  });
  const footer = useAction(async (on: boolean) => {
    await api("PUT", "/settings", { dm_footer: on });
    await refresh();
  });
  return (
    <section className="card">
      <h2>DMs</h2>
      <Field label="Most DMs per hour" hint={`Up to ${s.dm_per_hour_max}. People over the limit get their DM later, oldest comment first.`}>
        {(p) => <input {...p} type="number" min={0} max={s.dm_per_hour_max} value={form.value.limit} onChange={(e) => form.edit({ limit: e.target.value })} />}
      </Field>
      <SaveBar action={save} dirty={form.dirty} onSave={save.run} />
      <Switch label={`End each DM with “${DM_FOOTER}”`} checked={s.dm_footer} disabled={footer.busy} onChange={footer.run} />
      <p className="hint">Instagram recommends telling people when a message is automatic, and in some places the law requires it.</p>
      <Outcome action={footer} done="Saved" />
    </section>
  );
}

function PauseCard({ me, refresh }: Props) {
  const by = me.settings.paused_by;
  const act = useAction(async () => {
    await api("POST", by ? "/resume" : "/pause");
    await refresh();
  });
  return (
    <section className="card">
      <h2>Pause everything</h2>
      <p className="muted">{by ? "Nothing is sent right now." : "Stops all DMs and public replies."} DMs wait and go out when you resume, if the comment is less than a week old. Public replies due while paused are skipped.</p>
      <button className="secondary" onClick={act.run} disabled={act.busy || by === "operator"}>{by ? "Resume" : "Pause"}</button> <Outcome action={act} done="" />
    </section>
  );
}

/** The server's own account goes on without a connection, so its Reels stay. */
function deletedBy({ own_username: own, account, others }: ApiMe): string {
  if (!own) return "the access token, Reels, comments, messages and settings.";
  const rest = [account, ...others].filter((a) => a.username !== own).map((a) => `@${a.username}`);
  const deleted = rest.length ? `the access token, the settings, and the Reels, comments and messages of ${rest.join(", ")}.` : "the access token and settings.";
  return `${deleted} @${own} is this server's own account: its Reels, comments and messages stay, and it goes on answering with the server's token. Pause it first to stop that.`;
}

function DisconnectCard({ me }: { me: ApiMe }) {
  const [typed, setTyped] = useState("");
  const names = [me.account, ...me.others].map((a) => `@${a.username}`).join(", ");
  return (
    <section className="card">
      <h2>Disconnect and delete my data</h2>
      <p className="muted">Connected on {date(me.account.connected_at)}. This disconnects {names} and deletes {deletedBy(me)} Disconnecting can't be undone.</p>
      <form method="post" action="/account/disconnect">
        <Field label={`Type ${me.account.username} to confirm`}>{(p) => <input {...p} autoComplete="off" autoCapitalize="none" value={typed} onChange={(e) => setTyped(e.target.value)} />}</Field>
        <button className="danger" disabled={typed.trim().replace(/^@/, "") !== me.account.username}>Disconnect and delete</button>
      </form>
    </section>
  );
}
