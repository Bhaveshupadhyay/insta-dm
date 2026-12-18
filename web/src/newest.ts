/**
 * Overlapping loads of the same thing: only the newest may show its answer. An
 * older one is dropped, and ends as the newer one that replaced it does, so
 * nobody takes a dropped answer for a successful refresh.
 */
export function newestOnly<T>() {
  let newest: Promise<Error | null> | null = null;
  return {
    /** The error, if it failed. */
    load(get: () => Promise<T>, show: (got: { data: T; error: null } | { error: Error }) => void): Promise<Error | null> {
      const run = async (): Promise<Error | null> => {
        const got = await get().then((data) => ({ data, error: null }), (error: Error) => ({ error }));
        if (newest !== mine) return newest;
        show(got);
        return got.error;
      };
      const mine = run();
      newest = mine;
      return mine;
    },
    /** Newer data came another way: loads still running are dropped. */
    replace() {
      newest = Promise.resolve(null);
    },
  };
}
