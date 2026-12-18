import { useId, type ReactNode } from "react";
import type { AnalysisStatus } from "../../src/statuses";
import type { ApiError } from "./api";

const STATUS: Record<AnalysisStatus, { text: string; tone: string }> = {
  queued: { text: "Processing", tone: "busy" },
  fetching: { text: "Processing", tone: "busy" },
  analyzing: { text: "Processing", tone: "busy" },
  ready: { text: "Ready", tone: "ok" },
  needs_input: { text: "Needs your video", tone: "warn" },
  failed: { text: "Couldn't process", tone: "bad" },
};

export const isBusy = (s: AnalysisStatus | null) => s === "queued" || s === "fetching" || s === "analyzing";

export function StatusChip({ status }: { status: AnalysisStatus | null }) {
  const { text, tone } = status ? STATUS[status] : { text: "Not analysed", tone: "off" };
  return (
    <span className={`chip ${tone}`}>
      {tone === "busy" && <span className="spinner" aria-hidden />}
      {text}
    </span>
  );
}

export function Switch(p: { label: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="switch">
      <input type="checkbox" role="switch" checked={p.checked} disabled={p.disabled} onChange={(e) => p.onChange(e.target.checked)} />
      <span className="track" aria-hidden />
      <span>{p.label}</span>
    </label>
  );
}

export function Field(p: { label: string; hint?: ReactNode; children: (ids: { id: string; "aria-describedby"?: string }) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{p.label}</label>
      {p.children({ id, "aria-describedby": p.hint ? `${id}-hint` : undefined })}
      {p.hint && (
        <p className="hint" id={`${id}-hint`}>
          {p.hint}
        </p>
      )}
    </div>
  );
}

export function SaveBar(p: { action: { busy: boolean; error: string | null; done: boolean }; dirty: boolean; label?: string; onSave: () => void }) {
  return (
    <div className="savebar">
      <button onClick={p.onSave} disabled={p.action.busy || !p.dirty}>
        {p.action.busy ? "Saving…" : (p.label ?? "Save")}
      </button>
      <Outcome action={p.action} done="Saved" />
    </div>
  );
}

export function Outcome({ action, done }: { action: { error: string | null; done: boolean }; done: string }) {
  return (
    <span role="status" className={action.error ? "error" : "done"}>
      {action.error ?? (action.done ? done : "")}
    </span>
  );
}

export function LoadState({ error, retry }: { error: ApiError | null; retry: () => void }) {
  if (!error) return <p className="loading"><span className="spinner" aria-hidden /> Loading…</p>;
  return (
    <div className="card">
      <p className="error">{error.message}</p>
      <button className="secondary" onClick={retry}>Try again</button>
    </div>
  );
}

export function Thumb({ src, className }: { src: string | null; className?: string }) {
  // Instagram's image links expire: the grey tile behind shows instead.
  return (
    <div className={`thumb ${className ?? ""}`}>
      {src && <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={(e) => (e.currentTarget.hidden = true)} />}
    </div>
  );
}

export const date = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
export const dateTime = (ms: number) => new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
