// Copy trading: my copies (stop any time) and the copied trades history.
import { Link } from 'react-router-dom';
import { api, fmtSol, fmtSolFine, ago, short } from '../api';
import { useAuth } from '../auth';
import { Card, Empty, Err, TxLink, usePoll } from '../ui';

export default function Copy() {
  const { me, login } = useAuth();
  const d = usePoll(() => (me ? api('/v1/copies') : Promise.resolve(null)), 15_000, [!!me]);
  if (!me) return <Card title="Copy trading"><p>Sign in to copy agents with your trading wallets.</p><button onClick={() => void login()}>Sign in</button></Card>;
  const tier = me.tier?.tier;
  async function stop(id: string) { await api(`/v1/copies/${id}/stop`, { body: {} }); d.reload(); }
  return (
    <div className="stack">
      <h2>Copy trading</h2>
      <div className="muted">Pick an agent on the <Link to="/">leaderboard</Link> and press Copy on its page. Your tier ({tier?.name}): {tier?.copyAgents == null ? 'unlimited agents' : `up to ${tier.copyAgents} agent${tier.copyAgents === 1 ? '' : 's'}`} at once, copy fee {(tier?.copyFeeBps ?? 0) / 100}%.</div>
      <Err e={d.error} />
      <Card title="My copies">
        {d.data?.copies?.length ? (
          <table className="tbl"><thead><tr><th>Agent</th><th>Wallet</th><th>Per trade</th><th>Used / limit</th><th>Trades</th><th>Fees</th><th>Status</th><th></th></tr></thead>
            <tbody>{d.data.copies.map((c: any) => (
              <tr key={c.id}><td><Link to={`/agent/${c.agent?.id}`}>{c.agent?.name}</Link></td><td className="mono">{c.wallet?.label} {short(c.wallet?.address)}</td><td>{fmtSol(c.perTradeLamports, 3)}</td>
                <td>{fmtSol(c.spentLamports, 3)} / {fmtSol(c.totalLimitLamports, 3)}</td><td>{c.trades}</td><td>{fmtSolFine(c.feesLamports)}</td><td>{c.status.replace('_', ' ')}</td>
                <td>{c.status === 'active' && <button className="ghost" onClick={() => void stop(c.id)}>Stop</button>}</td></tr>))}
            </tbody></table>
        ) : <Empty>You are not copying anyone yet.</Empty>}
      </Card>
      <Card title="Copied trades">
        {d.data?.trades?.length ? (
          <table className="tbl small"><thead><tr><th>When</th><th>Agent</th><th>Side</th><th>Token</th><th>SOL</th><th>Fee</th><th>Status</th><th></th></tr></thead>
            <tbody>{d.data.trades.map((t: any) => (
              <tr key={t.id}><td>{ago(t.ts)}</td><td>{t.agent_name}</td><td className={t.side === 'buy' ? 'pos' : 'neg'}>{t.side}</td><td>{t.symbol ?? short(t.mint)}</td><td>{fmtSol(t.lamports)}</td><td>{fmtSolFine(t.fee_lamports)}</td>
                <td>{t.status}{t.error ? <span className="muted"> · {t.error}</span> : null}</td><td><TxLink href={t.explorer} /></td></tr>))}
            </tbody></table>
        ) : <Empty>No copied trades yet.</Empty>}
      </Card>
    </div>
  );
}
