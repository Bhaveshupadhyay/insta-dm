import { useCallback, useEffect, useRef, useState } from "react";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const file = body instanceof Blob;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": file ? body.type : "application/json" },
      body: body === undefined ? undefined : file ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "We couldn't reach the server. Check your connection and try again.");
  }
  if (res.status === 401) {
    location.assign("/connect");
    return new Promise(() => {}); // leaving the page
  }
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || data === null) throw new ApiError(res.status, data?.error ?? "Something went wrong. Please try again.");
  return data;
}

export interface Loaded<T> {
  data: T | null;
  error: ApiError | null;
  reload: () => Promise<void>;
  set: (data: T) => void;
}

/** GET, again every 5 s while `poll` says so. An answer that arrives after a newer one, or after set(), is dropped. */
export function useApi<T>(path: string, poll?: (data: T) => boolean): Loaded<T> {
  const [state, setState] = useState<{ path: string; data: T | null; error: ApiError | null }>({ path, data: null, error: null });
  const turn = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const data = await api<T>("GET", path);
      if (mine === turn.current) setState({ path, data, error: null });
    } catch (e) {
      // A failed refresh keeps what is on screen.
      if (mine === turn.current) setState((s) => ({ path, data: s.path === path ? s.data : null, error: e as ApiError }));
    }
  }, [path]);

  const set = useCallback(
    (data: T) => {
      turn.current++;
      setState({ path, data, error: null });
    },
    [path],
  );

  useEffect(() => void reload(), [reload]);

  const current = state.path === path ? state : { data: null, error: null };
  const polling = current.data !== null && Boolean(poll?.(current.data));
  useEffect(() => {
    if (!polling) return;
    const t = setInterval(() => document.visibilityState === "visible" && void reload(), 5000);
    return () => clearInterval(t);
  }, [polling, reload]);

  return { data: current.data, error: current.error, reload, set };
}

/** An action behind a button: busy while it runs, then its error, or "done" for a moment. */
export function useAction<A extends unknown[]>(fn: (...args: A) => Promise<unknown>) {
  const [state, setState] = useState<{ busy: boolean; error: string | null; done: boolean }>({ busy: false, error: null, done: false });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const run = async (...args: A) => {
    clearTimeout(timer.current);
    setState({ busy: true, error: null, done: false });
    try {
      await fn(...args);
      setState({ busy: false, error: null, done: true });
      timer.current = setTimeout(() => setState((s) => ({ ...s, done: false })), 2500);
    } catch (e) {
      setState({ busy: false, error: (e as Error).message, done: false });
    }
  };
  return { ...state, run };
}

/** A form over a server value: polling updates it until the creator starts to edit. */
export function useDraft<T extends object>(server: T) {
  const [draft, setDraft] = useState<T | null>(null);
  return {
    value: draft ?? server,
    dirty: draft !== null,
    edit: (change: Partial<T>) => setDraft((d) => ({ ...(d ?? server), ...change })),
    reset: () => setDraft(null),
  };
}
