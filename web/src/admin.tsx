import type { ApiAdmin } from "../../src/api-types";
import { api, useAction, useApi } from "./api";
import { date, LoadState, Outcome } from "./ui";

export function AdminPage() {
  const { data, error, reload } = useApi<ApiAdmin>("/admin");
  const act = useAction(async (path: string) => {
    await api("POST", `/admin${path}`);
    await reload();
  });
  if (!data) return <LoadState error={error} retry={reload} />;
  const { stats: s } = data;
  const dead = Object.values(s.dead_letters).reduce((a, b) => a + b, 0);
  const sum = (o: Record<string, number>, ...keys: string[]) => keys.reduce((n, k) => n + (o[k] ?? 0), 0);
  return (
    <>
      <div className="title"><h1>Admin</h1><Outcome action={act} done="Done" /></div>
      <dl className="stats">
        <div><dt>DMs, last hour</dt><dd>{s.dms_last_hour}</dd></div>
        <div><dt>DM budget left</dt><dd>{s.dm_budget_left}</dd></div>
        <div><dt>DMs, 24 h</dt><dd>{sum(s.dm_status, "sent", "dry_run")}</dd></div>
        <div><dt>Replies, 24 h</dt><dd>{sum(s.reply_status, "sent", "dry_run")}</dd></div>
        <div><dt>DMs failed, 24 h</dt><dd>{sum(s.dm_status, "failed")}</dd></div>
        <div><dt>Dead letters</dt><dd>{dead}</dd></div>
      </dl>
      <section className="card">
        <h2>Server</h2>
        <p className="muted">{data.server_paused ? `Sending is stopped: ${data.server_paused}` : "Sending is on."}</p>
        <div className="row">
          <button className="secondary" disabled={act.busy} onClick={() => act.run(data.server_paused ? "/resume" : "/pause")}>{data.server_paused ? "Resume sending" : "Stop all sending"}</button>
          <button className="secondary" disabled={act.busy || !dead} onClick={() => act.run("/replay-dlq")}>Replay dead letters</button>
        </div>
      </section>
      <section className="card">
        <h2>Accounts</h2>
        <div className="scroll">
          <table>
            <thead><tr><th>Account</th><th>Connected</th><th>Reels</th><th>Need input</th><th>Failed</th><th>Analyses today</th><th>DM limit</th><th>State</th><th><span className="visually-hidden">Action</span></th></tr></thead>
            <tbody>
              {data.accounts.map((a) => (
                <tr key={a.id}>
                  <td>@{a.username}{a.own && <span className="muted"> (yours)</span>}</td>
                  <td>{date(a.connected_at)}</td>
                  <td>{a.reels}</td><td>{a.needs_input}</td><td>{a.failed}</td><td>{a.analyses_today}</td><td>{a.dm_per_hour}/h</td>
                  <td>{a.paused_by === "token" ? "Paused: must connect again" : a.paused_by ? `Paused by ${a.paused_by === "operator" ? "you" : "creator"}` : a.webhooks ? "Active" : "No webhooks"}</td>
                  <td><button className="secondary small" disabled={act.busy} onClick={() => act.run(`/accounts/${a.id}/${a.paused_by ? "resume" : "pause"}`)}>{a.paused_by ? "Resume" : "Pause"}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
