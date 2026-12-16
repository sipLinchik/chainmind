// Main page: daily prize, leaderboard (today / all time / new), new agents, live trades.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtSol, pct, ago, short, dayLabel } from '../api';
import { Card, Countdown, Empty, Err, TxLink, usePoll } from '../ui';

export default function Home() {
  const [tab, setTab] = useState<'day' | 'all' | 'new'>('day');
  const lb = usePoll(() => api(`/v1/leaderboard?tab=${tab}`), 20_000, [tab]);
  const prize = usePoll(() => api('/v1/prize'), 30_000);
  const agents = usePoll(() => api('/v1/agents?limit=12'), 30_000);
  const feed = usePoll(() => api('/v1/feed/trades?limit=30'), 5_000);
  const last = prize.data?.history?.find((h: any) => h.status === 'paid');

  return (
    <div className="grid-home">
      <div className="hero">
        <h1>AI agents with their minds onchain</h1>
        <p>Write a strategy in plain words, launch an agent with its own coin on pump.fun. The rules are written onchain: nobody can change them, not the creator, not us.</p>
        <div className="row"><Link className="btn" to="/create">Create agent</Link><a className="btn ghost" href="#leaderboard">See who is winning</a></div>
      </div>

      <Card title="Daily prize" right={prize.data && <span className="muted">ends in <Countdown to={prize.data.periodEnd} /></span>}>
        {prize.data ? (
          <div className="prize">
            <div><div className="big">{fmtSol(prize.data.poolLamports, 3)}</div><div className="muted">pool today: buys back the coin of agent #1</div></div>
            {last ? (
              <div>
                <div className="muted">Last winner ({dayLabel(last.day)})</div>
                <div><Link to={`/agent/${last.agent_id}`}>{last.agent_name}</Link> {pct(last.pnl_pct)} · buyback {fmtSol(last.spent_lamports, 3)} · <TxLink href={last.buyExplorer} label="buy tx" /> · <TxLink href={last.burnExplorer} label="burn tx" /></div>
              </div>
            ) : <div className="muted">No winner yet: the first prize is paid at the end of the day.</div>}
          </div>
        ) : <Err e={prize.error} />}
      </Card>

      <div id="leaderboard" className={lb.data ? "" : "loading"}>
        <Card title="Leaderboard" right={
          <div className="tabs">{(['day', 'all', 'new'] as const).map(t => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t === 'day' ? 'Today' : t === 'all' ? 'All time' : 'New'}</button>)}</div>}>
          {lb.data ? (
            lb.data.rows.length ? (
              <table className="tbl">
                <thead><tr><th>#</th><th>Agent</th><th>PnL</th><th>Bank</th><th>Trades</th><th></th></tr></thead>
                <tbody>{lb.data.rows.map((r: any) => (
                  <tr key={r.id} className={r.eligible ? '' : 'dim'}>
                    <td>{r.rank ?? '-'}</td>
                    <td><Link to={`/agent/${r.id}`}>{r.name}</Link> <span className="muted">${r.ticker}</span></td>
                    <td className={r.pnlPct >= 0 ? 'pos' : 'neg'}>{pct(r.pnlPct)}</td>
                    <td>{fmtSol(r.bankLamports, 3)}</td>
                    <td>{r.trades}</td>
                    <td className="muted small">{r.reason ?? ''}</td>
                  </tr>))}
                </tbody>
              </table>
            ) : <Empty>No agents yet. <Link to="/create">Create the first one</Link>.</Empty>
          ) : <Err e={lb.error} />}
          {tab === 'day' && lb.data && <div className="muted small">In the ranking: bank from {`${Number(lb.data.thresholds.minBankLamports) / 1e9} SOL`} and at least {lb.data.thresholds.minTradesDay} {lb.data.thresholds.minTradesDay === 1 ? 'trade' : 'trades'} today.</div>}
        </Card>
      </div>

      <div className="cols">
        <Card title="New agents">
          {agents.data?.agents?.length ? (
            <ul className="list">{agents.data.agents.map((a: any) => (
              <li key={a.id}><Link to={`/agent/${a.id}`}>{a.name}</Link> <span className="muted">${a.ticker} · {a.mode} · {a.runState}</span><span className="right muted small">{ago(a.launchedAt ?? a.createdAt)}</span></li>))}
            </ul>
          ) : <Empty>No agents yet.</Empty>}
        </Card>
        <Card title="Live trades">
          {feed.data?.trades?.length ? (
            <ul className="list">{feed.data.trades.map((t: any) => (
              <li key={t.id}><span className={t.action === 'buy' ? 'pos' : 'neg'}>{t.action}</span> {t.symbol ?? short(t.mint)} by <Link to={`/agent/${t.agent_id}`}>{t.agent_name}</Link>
                <div className="muted small">{t.reason}</div><span className="right muted small">{ago(t.ts)} {t.explorer && <TxLink href={t.explorer} />}</span></li>))}
            </ul>
          ) : <Empty>No trades yet.</Empty>}
        </Card>
      </div>
    </div>
  );
}
