import type { ApiAdmin } from "../../src/api-types";
import { api, useAction, useApi } from "./api";
import { date, LoadState, Outcome } from "./ui";

type Act = { busy: boolean; run: (path: string) => Promise<void> };
const sum = (o: Record<string, number>, ...keys: string[]) => keys.reduce((n, k) => n + (o[k] ?? 0), 0);

export function AdminPage() {
  const { data, error, reload, refresh } = useApi<ApiAdmin>("/admin");
  const act = useAction(async (path: string) => {
    await api("POST", `/admin${path}`);
    await refresh();
  });
  if (!data) return <LoadState error={error} retry={reload} />;
  const { stats: s } = data;
  const dead = sum(s.dead_letters, ...Object.keys(s.dead_letters));
  return (
    <>
      <div className="title"><h1>Admin</h1><Outcome action={act} done="Done" /></div>
      <dl className="stats">
        <div><dt>DMs, last hour</dt><dd>{s.dms_last_hour}</dd></div>
        <div><dt>DM budget left</dt><dd>{s.dm_budget_left}</dd></div>
        <div><dt>DMs, 24 h</dt><dd>{s.dms_sent}</dd></div>
        <div><dt>Replies, 24 h</dt><dd>{sum(s.reply_status, "sent", "dry_run")}</dd></div>
        <div><dt>DMs failed, 24 h</dt><dd>{sum(s.dm_status, "failed")}</dd></div>
        <div><dt>Dead letters</dt><dd>{dead}</dd></div>
      </dl>
      <ServerCard paused={data.server_paused} dead={dead} act={act} />
      <section className="card">
        <h2>Accounts</h2>
        <div className="scroll">
          <table>
            <thead><tr><th>Account</th><th>Connected</th><th>Reels</th><th>Need input</th><th>Failed</th><th>Analyses today</th><th>DM limit</th><th>State</th><th><span className="visually-hidden">Action</span></th></tr></thead>
            <tbody>{data.accounts.map((a) => <AccountRow key={a.id} account={a} act={act} />)}</tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function ServerCard({ paused, dead, act }: { paused: string | null; dead: number; act: Act }) {
  return (
    <section className="card">
      <h2>Server</h2>
      <p className="muted">{paused ? `Sending is stopped: ${paused}` : "Sending is on."}</p>
      <div className="row">
        <button className="secondary" disabled={act.busy} onClick={() => act.run(paused ? "/resume" : "/pause")}>{paused ? "Resume sending" : "Stop all sending"}</button>
        <button className="secondary" disabled={act.busy || !dead} onClick={() => act.run("/replay-dlq")}>Replay dead letters</button>
      </div>
    </section>
  );
}

type Account = ApiAdmin["accounts"][number];

function stateOf(a: Account): string {
  if (a.paused_by === "token") return "Paused: must connect again";
  if (a.paused_by) return `Paused by ${a.paused_by === "operator" ? "you" : "creator"}`;
  return a.webhooks ? "Active" : "No webhooks";
}

function AccountRow({ account: a, act }: { account: Account; act: Act }) {
  return (
    <tr>
      <td>@{a.username}{a.own && <span className="muted"> (yours)</span>}</td>
      <td>{date(a.connected_at)}</td>
      <td>{a.reels}</td><td>{a.needs_input}</td><td>{a.failed}</td><td>{a.analyses_today}</td><td>{a.dm_per_hour}/h</td>
      <td>{stateOf(a)}</td>
      <td><button className="secondary small" disabled={act.busy} onClick={() => act.run(`/accounts/${a.id}/${a.paused_by ? "resume" : "pause"}`)}>{a.paused_by ? "Resume" : "Pause"}</button></td>
    </tr>
  );
}
