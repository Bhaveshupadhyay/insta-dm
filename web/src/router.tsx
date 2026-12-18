import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());
addEventListener("popstate", changed);

/** The path under /app, e.g. "/reels/123"; "/" for the start page. */
export const usePath = () =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => location.pathname.replace(/^\/app/, "").replace(/\/+$/, "") || "/",
  );

export function navigate(path: string) {
  history.pushState(null, "", path === "/" ? "/app" : `/app${path}`);
  scrollTo(0, 0);
  changed();
}

export function Link({ to, ...rest }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const onClick = (e: MouseEvent) => {
    const newTab = [e.metaKey, e.ctrlKey, e.shiftKey, e.button !== 0].includes(true);
    if (newTab) return;
    e.preventDefault();
    navigate(to);
  };
  return <a {...rest} href={to === "/" ? "/app" : `/app${to}`} onClick={onClick} />;
}
