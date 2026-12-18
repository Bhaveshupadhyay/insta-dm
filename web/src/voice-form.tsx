import type { Voice } from "../../src/voice";
import { Field } from "./ui";

export const blankExamplesRemoved = (v: Voice): Voice => ({ ...v, examples: v.examples.filter((e) => e.comment.trim() || e.reply.trim()) });

export function VoiceForm({ value: v, edit }: { value: Voice; edit: (change: Partial<Voice>) => void }) {
  const example = (i: number, change: Partial<Voice["examples"][number]>) => edit({ examples: v.examples.map((e, j) => (j === i ? { ...e, ...change } : e)) });
  return (
    <>
      <Field label="Language">
        {(p) => (
          <select {...p} value={v.language} onChange={(e) => edit({ language: e.target.value as Voice["language"] })}>
            <option value="match">Same as the comment</option>
            <option value="hinglish">Always Hinglish</option>
            <option value="english">Always English</option>
          </select>
        )}
      </Field>
      <Field label="When you write in Hindi or Hinglish">
        {(p) => (
          <select {...p} value={v.forms} onChange={(e) => edit({ forms: e.target.value as Voice["forms"] })}>
            <option value="neutral">Neutral: avoid “karta / karti hoon”</option>
            <option value="feminine">Feminine: “bataungi”, “karti hoon”</option>
            <option value="masculine">Masculine: “bataunga”, “karta hoon”</option>
          </select>
        )}
      </Field>
      <Field label="Your tone">{(p) => <textarea {...p} rows={2} maxLength={500} value={v.tone} onChange={(e) => edit({ tone: e.target.value })} />}</Field>
      <fieldset>
        <legend>Example replies (optional)</legend>
        <p className="hint">Five to ten real replies of yours do more than any description.</p>
        {v.examples.map((e, i) => (
          <div className="example" key={i}>
            <input aria-label={`Comment ${i + 1}`} placeholder="Comment" maxLength={200} value={e.comment} onChange={(x) => example(i, { comment: x.target.value })} />
            <input aria-label={`Your reply ${i + 1}`} placeholder="Your reply" maxLength={120} value={e.reply} onChange={(x) => example(i, { reply: x.target.value })} />
            <button type="button" className="secondary" aria-label={`Remove example ${i + 1}`} onClick={() => edit({ examples: v.examples.filter((_, j) => j !== i) })}>×</button>
          </div>
        ))}
        {v.examples.length < 10 && <button type="button" className="secondary" onClick={() => edit({ examples: [...v.examples, { comment: "", reply: "" }] })}>Add an example</button>}
      </fieldset>
    </>
  );
}
