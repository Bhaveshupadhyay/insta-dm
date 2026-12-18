import { useCallback, useEffect, useRef, useState } from "react";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** fetch options for a body: a file goes as it is, anything else as JSON. */
function payload(body: unknown): RequestInit {
  if (body === undefined) return {};
  if (body instanceof Blob) return { headers: { "content-type": body.type }, body };
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, { method, ...payload(body) }).catch(() => {
    throw new ApiError(0, "We couldn't reach the server. Check your connection and try again.");
  });
  if (res.status === 401) {
    location.assign("/connect");
    return new Promise(() => {}); // leaving the page
  }
  return answer<T>(res);
}

async function answer<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || data === null) throw new ApiError(res.status, data?.error ?? "Something went wrong. Please try again.");
  return data;
}

export interface Loaded<T> {
  data: T | null;
  error: ApiError | null;
  reload: () => Promise<void>;
  /** Like reload, after a change: throws when the page still shows what was there before it. */
  refresh: () => Promise<void>;
  set: (data: T) => void;
}

interface Shown<T> {
  path: string;
  data: T | null;
  error: ApiError | null;
}

/** What is loaded, if it is for this path. */
const shownFor = <T,>(s: Shown<T>, path: string): Shown<T> => (s.path === path ? s : { path, data: null, error: null });

/** GET, again every 5 s while `poll` says so. An answer that arrives after a newer one, or after set(), is dropped. */
export function useApi<T>(path: string, poll?: (data: T) => boolean): Loaded<T> {
  const [state, setState] = useState<Shown<T>>({ path, data: null, error: null });
  const turn = useRef(0);

  const latest = useRef<Promise<ApiError | null>>(Promise.resolve(null));

  /** The error, if it failed. A dropped answer gives the outcome of the newer one that replaced it. */
  const load = useCallback(() => {
    const mine = ++turn.current;
    const run = async (): Promise<ApiError | null> => {
      // A failed refresh keeps what is on screen.
      const got = await api<T>("GET", path).then((data) => ({ data, error: null }), (error: ApiError) => ({ error }));
      if (mine !== turn.current) return latest.current;
      setState((s) => ({ ...shownFor(s, path), ...got }));
      return got.error;
    };
    return (latest.current = run());
  }, [path]);

  const reload = useCallback(async () => void (await load()), [load]);
  const refresh = useCallback(async () => {
    if (await load()) throw new Error("That worked, but we couldn't refresh the page. Please reload it.");
  }, [load]);
  const set = useCallback(
    (data: T) => {
      turn.current++;
      latest.current = Promise.resolve(null);
      setState({ path, data, error: null });
    },
    [path],
  );

  useEffect(() => void reload(), [reload]);
  const current = shownFor(state, path);
  usePolling(current.data !== null && Boolean(poll?.(current.data)), reload);
  return { data: current.data, error: current.error, reload, refresh, set };
}

/** Every 5 s while `on` and the page is visible. A slow answer is waited for: asking again would drop it. */
function usePolling(on: boolean, load: () => Promise<void>) {
  useEffect(() => {
    if (!on) return;
    let waiting = false;
    const t = setInterval(() => {
      if (waiting || document.visibilityState !== "visible") return;
      waiting = true;
      void load().finally(() => (waiting = false));
    }, 5000);
    return () => clearInterval(t);
  }, [on, load]);
}

/**
 * Runs changes that answer with the whole new state. Two at once could show the
 * older answer last, so then the state is read again instead.
 */
export function useChanges<T>({ set, refresh }: Pick<Loaded<T>, "set" | "refresh">) {
  const running = useRef(0);
  const started = useRef(0);
  return async (method: string, path: string, body?: unknown) => {
    const alone = running.current++ === 0;
    const mine = ++started.current;
    let data: T;
    try {
      data = await api<T>(method, path, body);
    } finally {
      running.current--;
    }
    if (alone && mine === started.current) set(data);
    else await refresh();
  };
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
  const latest = useRef<T | null>(null);
  const put = (d: T | null) => {
    latest.current = d;
    setDraft(d);
  };
  return {
    value: draft ?? server,
    dirty: draft !== null,
    edit: (change: Partial<T>) => put({ ...(latest.current ?? server), ...change }),
    /** `sent` is saved. Edits made while it was saving stay (and false is returned). */
    saved: (sent: T): boolean => {
      if (latest.current !== null && latest.current !== sent) return false;
      put(null);
      return true;
    },
  };
}
