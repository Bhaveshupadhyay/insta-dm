import { StrictMode, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ApiMe } from "../../src/api-types";
import { AdminPage } from "./admin";
import { api, useAction, useApi } from "./api";
import { ReelPage } from "./reel";
import { ReelsPage } from "./reels";
import { ReviewPage } from "./review";
import { Link, navigate, usePath } from "./router";
import { SettingsPage } from "./settings";
import "./style.css";
import { LoadState, Outcome } from "./ui";
import { WelcomePage } from "./welcome";

function App() {
  const me = useApi<ApiMe>("/me");
  const path = usePath();
  // First visit: choose a voice. The server's own account already has one (src/voice.ts).
  const firstVisit = Boolean(me.data && !me.data.settings.voice && !me.data.operator && !skippedWelcome(me.data.account.id));
  useEffect(() => {
    if (firstVisit && path === "/") navigate("/welcome");
  }, [firstVisit, path]);

  if (!me.data) return <main><LoadState error={me.error} retry={me.reload} /></main>;
  const data = me.data;
  return (
    <>
      <Header me={data} path={path} />
      <main>
        <Notices me={data} refresh={me.refresh} />
        <Page path={path} me={data} refresh={me.refresh} />
      </main>
    </>
  );
}

const welcomeKey = (id: string) => `welcome-skipped:${id}`;
const skippedWelcome = (id: string) => localStorage.getItem(welcomeKey(id)) !== null;

function Page({ path, me, refresh }: { path: string; me: ApiMe; refresh: () => Promise<void> }) {
  const reel = /^\/reels\/([\w-]+)$/.exec(path);
  if (reel) return <ReelPage key={reel[1]} id={reel[1]} me={me} />;
  if (path === "/") return <ReelsPage me={me} />;
  if (path === "/review") return <ReviewPage me={me} refresh={refresh} />;
  if (path === "/settings") return <SettingsPage me={me} refresh={refresh} />;
  if (path === "/admin" && me.operator) return <AdminPage />;
  if (path === "/welcome") {
    const leave = () => (localStorage.setItem(welcomeKey(me.account.id), "1"), navigate("/"));
    return <WelcomePage me={me} saved={async () => (await refresh(), leave())} skip={leave} />;
  }
  return (
    <div className="empty">
      <h1>Page not found</h1>
      <Link to="/">Back to your Reels</Link>
    </div>
  );
}

function Header({ me, path }: { me: ApiMe; path: string }) {
  const tab = (to: string, text: ReactNode, on: boolean) => <Link to={to} aria-current={on ? "page" : undefined}>{text}</Link>;
  const change = useAction(async (id: string) => {
    await api("POST", "/switch", { id });
    location.assign("/app");
  });
  return (
    <header>
      <div className="bar">
        <Link to="/" className="brand">makable <span>DM</span></Link>
        <nav aria-label="Main">
          {tab("/", "Reels", path === "/" || path.startsWith("/reels"))}
          {tab("/review", <>Review{me.review > 0 && <> <span className="count">{me.review}<span className="visually-hidden"> waiting</span></span></>}</>, path === "/review")}
          {tab("/settings", "Settings", path === "/settings")}
          {me.operator && tab("/admin", "Admin", path === "/admin")}
        </nav>
        {me.others.length ? (
          <select aria-label="Account" value={me.account.id} disabled={change.busy} onChange={(e) => change.run(e.target.value)}>
            {[me.account, ...me.others].map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
          </select>
        ) : (
          <span className="who">@{me.account.username}</span>
        )}
      </div>
      {change.error && <Outcome action={change} done="" />}
    </header>
  );
}

function Notices({ me, refresh }: { me: ApiMe; refresh: () => Promise<void> }) {
  const resume = useAction(async () => {
    await api("POST", "/resume");
    await refresh();
  });
  const by = me.settings.paused_by;
  return (
    <>
      {!me.live && (
        <p className="notice">
          <strong>Set-up mode.</strong> You can prepare your Reels and messages now. We aren't answering comments on your account yet; that starts once we switch it on.
        </p>
      )}
      {by === "creator" && (
        <p className="notice warn">
          <strong>Paused.</strong> No DMs or public replies go out. <button className="link" onClick={resume.run} disabled={resume.busy}>Resume</button> <Outcome action={resume} done="" />
        </p>
      )}
      {by === "token" && (
        <p className="notice warn">
          <strong>Instagram stopped accepting our access to your account</strong>, so no DMs or public replies go out. <a href="/auth/instagram">Connect again</a> to carry on. DMs that are waiting go out then, if the comment is less than a week old.
        </p>
      )}
      {by === "operator" && <p className="notice warn"><strong>Paused by Makable.</strong> Please write to <a href="mailto:support@makable.tech">support@makable.tech</a>.</p>}
      {me.live && me.server_paused && !by && <p className="notice warn"><strong>Sending is stopped</strong> for the whole server.</p>}
      {!me.account.webhooks && <p className="notice warn">Comment notifications aren't on for this account. <a href="/auth/instagram">Connect again</a> to turn them on.</p>}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
