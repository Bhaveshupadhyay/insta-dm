import type { ApiMe } from "../../src/api-types";
import { api, useAction, useDraft } from "./api";
import { Outcome } from "./ui";
import { blankExamplesRemoved, VoiceForm } from "./voice-form";

export function WelcomePage({ me, saved, skip }: { me: ApiMe; saved: () => Promise<void>; skip: () => void }) {
  const form = useDraft(me.settings.voice ?? me.settings.voice_default);
  const save = useAction(async () => {
    await api("PUT", "/settings", { voice: blankExamplesRemoved(form.value) });
    await saved();
  });
  return (
    <div className="narrow">
      <h1>Welcome, @{me.account.username}</h1>
      <p className="lead">How should your public replies sound? We're bringing in your recent Reels meanwhile.</p>
      <section className="card">
        <VoiceForm value={form.value} edit={form.edit} />
        <div className="savebar">
          <button onClick={save.run} disabled={save.busy}>{save.busy ? "Saving…" : "Continue to your Reels"}</button>
          <button className="secondary" onClick={skip}>Skip for now</button>
          <Outcome action={save} done="" />
        </div>
      </section>
    </div>
  );
}
