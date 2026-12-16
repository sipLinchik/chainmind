// Agent page: rules (with the onchain record), bank, PnL, positions, decision log, buybacks /
// payouts, buy the coin, copy trade, top up the bank, share link.
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, fmtSol, toLamports, ago, short, txUrl, addrUrl } from '../api';
import { useAuth } from '../auth';
import { Addr, Card, Copy, Empty, Err, Ok, TxLink, usePoll } from '../ui';
import { useWallets, WalletSelect } from '../wallets';

export default function Agent() {
  const { id = '' } = useParams();
  const [qs] = useSearchParams();
  const { me, login } = useAuth();
  const a = usePoll(() => api(`/v1/agents/${id}`), 15_000, [id]);
  const dec = usePoll(() => api(`/v1/agents/${id}/decisions?limit=60`), 10_000, [id]);
  const pos = usePoll(() => api(`/v1/agents/${id}/positions`), 15_000, [id]);
  const eco = usePoll(() => api(`/v1/agents/${id}/economy`), 30_000, [id]);
  const [onchain, setOnchain] = useState<any>(null);
  const [panel, setPanel] = useState<'buy' | 'copy' | 'fund' | null>(null);
  if (a.error) return <Err e={a.error} />;
  if (!a.data) return <div className="muted">Loading…</div>;
  const ag = a.data;
  const open = (pos.data?.positions ?? []).filter((p: any) => p.status === 'open');
  const closed = (pos.data?.positions ?? []).filter((p: any) => p.status === 'closed');
  const share = `${location.origin}/agent/${ag.id}`;
  const verify = async () => { try { setOnchain(await api(`/v1/agents/${id}/onchain`)); } catch (e) { setOnchain({ error: (e as Error).message }); } };

  return (
    <div className="stack">
      {qs.get('launched') && <Ok m={ag.mode === 'private' ? <>Agent launched. Rules are onchain; it trades your wallet now.</> : <>Agent launched. Rules are onchain. Share it: <span className="mono">{share}</span> <Copy text={share} /></>} />}
      {qs.get('fundErr') && <Err e="The starting bank transfer did not go through. Top up the bank below." />}
      <div className="agent-h">
        {ag.imageUrl && <img className="thumb" src={ag.imageUrl} alt="" />}
        <div>
          <h2>{ag.name} <span className="muted">${ag.ticker}</span></h2>
          <div className="muted">{ag.mode === 'private' ? 'private agent' : `${ag.mode} mode`} · {ag.status} · {ag.runState} · {ag.creatorWallet === '11111111111111111111111111111111' ? 'not claimed yet' : <>created by <Addr a={ag.creatorWallet} /></>}
            {ag.fork?.parentId && <> · fork of <ParentLink id={ag.fork.parentId} /></>}
            {ag.x && <> · from <a href={ag.x.tweetUrl ?? undefined} target="_blank" rel="noreferrer">@{ag.x.authorHandle}'s post</a></>}</div>
        </div>
        <div className="row right">
          {ag.mode !== 'private' && <Copy text={share} label="Share link" />}
          {ag.status === 'live' && ag.mode !== 'private' && (me
            ? <>{ag.onchain.mint && <button onClick={() => setPanel('buy')}>Buy ${ag.ticker}</button>}<button onClick={() => setPanel('copy')}>Copy</button><button className="ghost" onClick={() => setPanel('fund')}>Top up bank</button>
              {ag.fork && ag.onchain.mint && <Link className="btn ghost" to={`/create?fork=${ag.id}`}>Fork</Link>}</>
            : <button onClick={() => void login()}>Sign in to buy or copy</button>)}
          {ag.status === 'live' && ag.private && <StopButton agent={ag} onDone={a.reload} />}
        </div>
      </div>
      {panel && me && <ActionPanel kind={panel} agent={ag} onClose={() => setPanel(null)} />}
      {ag.private && <div className="box">Trades your wallet <Addr a={ag.private.wallet?.address} /> ({ag.private.wallet?.label}). Only you see this agent. {ag.status === 'stopped' ? <b>Stopped {ago(ag.private.stoppedAt)}. The rules stay onchain unchanged; create a new agent to trade differently.</b> : 'Stop it any time: funds stay in the wallet.'}</div>}
      {ag.x && ag.status === 'draft' && <XDraft agent={ag} onDone={a.reload} />}

      <div className="cols">
        <Card title="Bank & PnL">
          <div className="kv">
            <span>Bank</span><b>{ag.stats.paperBankLamports != null ? fmtSol(ag.stats.paperBankLamports) : <Addr a={ag.onchain.bank} href={ag.onchain.links?.bank} />}</b>
            <span>Realized PnL</span><b className={ag.stats.realizedPnlLamports >= 0 ? 'pos' : 'neg'}>{fmtSol(ag.stats.realizedPnlLamports)}</b>
            <span>Trades closed</span><b>{ag.stats.closedTrades}</b>
            <span>Open positions</span><b>{open.length}</b>
            {ag.mode !== 'private' && <><span>Deposit address</span><b><Addr a={ag.onchain.depositAddress} /></b></>}
            {ag.mode !== 'private' && <><span>Creator fees</span><b>{ag.economics.feeSplit.bankBps / 100}% bank · {ag.economics.feeSplit.rewardBps / 100}% {ag.mode} · {ag.economics.feeSplit.platformBps / 100}% platform{ag.economics.feeSplit.royaltyBps ? <> · {ag.economics.feeSplit.royaltyBps / 100}% original author</> : null}</b></>}
            {ag.mode !== 'private' && <><span>Profit above the high-water mark</span><b>{ag.economics.profitShareBps / 100}% by the coin mode</b></>}
            {ag.onchain.pumpFun && <><span>Coin</span><b><a href={ag.onchain.pumpFun} target="_blank" rel="noreferrer">pump.fun</a></b></>}
          </div>
        </Card>
        <Card title="Rules (onchain, cannot be changed)" right={ag.onchain.agent && <button className="link" onClick={() => void verify()}>Verify onchain</button>}>
          <ul>{ag.understood.map((l: string, i: number) => <li key={i}>{l}</li>)}</ul>
          <div className="muted small">Strategy: “{ag.strategy}”</div>
          <div className="kv small">
            <span>Agent account</span><b><Addr a={ag.onchain.agent} href={ag.onchain.links?.agent} /></b>
            <span>Rules hash</span><b className="mono">{ag.onchain.rulesHash.slice(0, 16)}…</b>
            <span>Launch</span><b><TxLink href={ag.onchain.links?.createTx} label="rules tx" /> · <TxLink href={ag.onchain.links?.coinTx} label="coin tx" /> · <TxLink href={ag.onchain.links?.feeSharingTx} label="fee split tx" /></b>
          </div>
          {onchain && (onchain.error ? <Err e={onchain.error} /> : <div className="ok small">Onchain rules match: {String(onchain.rulesMatchCompiled)} · fee split locked: {String(onchain.feeSharing?.adminRevoked ?? 'n/a')} · high-water mark {fmtSol(onchain.counters.highWaterMark)}</div>)}
        </Card>
      </div>

      {ag.fork && ag.status !== 'draft' && ag.mode !== 'private' && <ForkTree id={ag.id} />}

      <Card title={`Open positions (${open.length})`}>
        {open.length ? <table className="tbl"><thead><tr><th>Token</th><th>Cost</th><th>Entry $</th><th>Last $</th><th>Opened</th><th></th></tr></thead>
          <tbody>{open.map((p: any) => <tr key={p.id}><td>{p.symbol ?? short(p.mint)}</td><td>{fmtSol(p.cost_lamports)}</td><td>{p.entry_price_usd?.toPrecision(4)}</td><td>{p.last_price_usd?.toPrecision(4) ?? '-'}</td><td>{ago(p.opened_at)}</td><td>{p.open_tx && <TxLink href={txUrl(p.open_tx)} />}</td></tr>)}</tbody></table>
          : <Empty>No open positions.</Empty>}
      </Card>

      <div className="cols">
        <Card title="Decision log">
          {dec.data?.decisions?.length ? <ul className="list">{dec.data.decisions.map((d: any) => (
            <li key={d.id}><span className={`act ${d.action}`}>{d.action}</span> {d.symbol ?? (d.mint ? short(d.mint) : '')} <span className="right muted small">{ago(d.ts)}</span><div className="small">{d.reason}</div></li>))}</ul>
            : <Empty>No decisions yet.</Empty>}
        </Card>
        <Card title={ag.mode === 'holders' ? 'Payouts to holders' : 'Buybacks & burns'}>
          {eco.data?.events?.length ? <ul className="list">{eco.data.events.map((e: any, i: number) => (
            <li key={i}><b>{e.kind.replace(/_/g, ' ')}</b> {e.lamports ? fmtSol(e.lamports) : ''} {e.tokens ? `· ${e.tokens} tokens` : ''}<span className="right muted small">{ago(e.ts)} {e.tx && <TxLink href={txUrl(e.tx)} />}</span><div className="muted small">{e.note}</div></li>))}</ul>
            : <Empty>Nothing yet. Runs every hour.</Empty>}
          <div className="muted small">{eco.data?.copiers ?? 0} wallets copy this agent. Closed trades: {closed.length}.</div>
        </Card>
      </div>
      <div><Link to="/">Back to agents</Link></div>
    </div>
  );
}

function ActionPanel({ kind, agent, onClose }: { kind: 'buy' | 'copy' | 'fund'; agent: any; onClose: () => void }) {
  const wallets = useWallets(true);
  const [walletId, setWalletId] = useState('');
  const [amt, setAmt] = useState(kind === 'copy' ? '0.05' : '0.1');
  const [limit, setLimit] = useState('0.5');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<any>(null);
  const w = wallets.data?.wallets.find(x => x.id === walletId);
  const need = toLamports(amt || 0);
  const low = w && w.solLamports != null && kind !== 'copy' && w.solLamports < need + 3_000_000;
  async function go() {
    setBusy(true); setErr(null);
    try {
      if (kind === 'buy') setOk(await api(`/v1/agents/${agent.id}/buy`, { body: { walletId, lamports: need } }));
      if (kind === 'fund') setOk(await api(`/v1/agents/${agent.id}/fund`, { body: { walletId, bankLamports: need } }));
      if (kind === 'copy') setOk(await api('/v1/copies', { body: { agentId: agent.id, walletId, perTradeLamports: need, totalLimitLamports: toLamports(limit || 0) } }));
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <Card title={kind === 'buy' ? `Buy $${agent.ticker}` : kind === 'fund' ? 'Top up the agent bank' : `Copy ${agent.name}`} right={<button className="link" onClick={onClose}>close</button>}>
      <div className="form2">
        <label>Wallet<WalletSelect wallets={wallets.data?.wallets ?? []} value={walletId} onChange={setWalletId} /></label>
        <label>{kind === 'copy' ? 'SOL per trade' : 'Amount (SOL)'}<input type="number" step="0.01" min="0.001" value={amt} onChange={e => setAmt(e.target.value)} /></label>
        {kind === 'copy' && <label>Total limit (SOL)<input type="number" step="0.1" min="0.001" value={limit} onChange={e => setLimit(e.target.value)} /></label>}
      </div>
      {kind === 'copy' && <div className="muted small">Every trade of this agent is repeated on the chosen wallet until you stop it or the limit is used. A copy fee by your tier goes to the platform token buyback.</div>}
      {low && <Err e={`Not enough SOL: the wallet has ${fmtSol(w!.solLamports, 4)}.`} />}
      <Err e={err} />
      {ok ? <Ok m={ok.explorer ? <>Done. <TxLink href={ok.explorer} label="View transaction" /></> : <>Copy trading is on. Manage it in <Link to="/copy">Copy</Link>.</>} />
        : <button disabled={busy || !walletId || need <= 0 || !!low} onClick={() => void go()}>{busy ? 'Sending…' : 'Confirm'}</button>}
    </Card>
  );
}

function ParentLink({ id }: { id: string }) {
  const p = usePoll(() => api(`/v1/agents/${id}`), 0, [id]);
  return <Link to={`/agent/${id}`}>{p.data?.name ?? 'original'}</Link>;
}

// Fork tree (hidden update "Fork & royalties"): originals above, forks below; each node links its onchain account.
function ForkTree({ id }: { id: string }) {
  const t = usePoll(() => api(`/v1/agents/${id}/tree`), 30_000, [id]);
  if (!t.data) return null;
  const { ancestors, agent } = t.data;
  if (!ancestors.length && !agent.children.length) return <Card title="Forks"><Empty>No forks yet. Fork this agent to build on its strategy: its author gets a share of your coin's creator fees.</Empty></Card>;
  const Node = ({ n, me }: { n: any; me?: boolean }) => (
    <span className={me ? 'me' : ''}>{me ? n.name : <Link to={`/agent/${n.id}`}>{n.name}</Link>} <span className="muted">${n.ticker}</span>
      {n.agentAccount && <> · <a className="small" href={addrUrl(n.agentAccount)} target="_blank" rel="noreferrer">onchain</a></>}
      {n.royaltyBps ? <span className="muted small"> · {n.royaltyBps / 100}% to parent author</span> : null}</span>
  );
  const Kids = ({ list }: { list: any[] }) => list.length ? <ul className="tree">{list.map(k => <li key={k.id}><Node n={k} /><Kids list={k.children} /></li>)}</ul> : null;
  let inner = <ul className="tree"><li><Node n={agent} me /><Kids list={agent.children} /></li></ul>;
  for (const a of [...ancestors].reverse()) inner = <ul className="tree"><li><Node n={a} />{inner}</li></ul>;
  return <Card title="Fork tree (onchain parent links)"><div className="tree root">{inner}</div></Card>;
}

function StopButton({ agent, onDone }: { agent: any; onDone: () => void }) {
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!ask) return <button className="ghost" onClick={() => setAsk(true)}>Stop agent</button>;
  return (
    <span className="row">
      <span className="small">Stop for good? Open positions are sold to SOL; the rules cannot be changed, only a new agent can trade differently.</span>
      <button disabled={busy} onClick={async () => { setBusy(true); setErr(null); try { await api(`/v1/agents/${agent.id}/stop`, { body: { closePositions: true } }); onDone(); } catch (e) { setErr((e as Error).message); } setBusy(false); }}>{busy ? 'Stopping…' : 'Yes, stop'}</button>
      <button className="ghost" onClick={() => setAsk(false)}>Cancel</button><Err e={err} />
    </span>
  );
}

// Launch from X: the tweet author claims the draft (same X account linked) and launches it.
function XDraft({ agent, onDone }: { agent: any; onDone: () => void }) {
  const { me, login, linkX } = useAuth();
  const wallets = useWallets(!!me);
  const nav = useNavigate();
  const [walletId, setWalletId] = useState('');
  const [bank, setBank] = useState('0.1');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const mine = me && agent.creatorWallet === me.wallet;
  const minL: number = usePoll(() => api('/v1/platform'), 0).data?.economics?.minStartBankLamports ?? 100_000_000;
  async function claim() { setBusy(true); setErr(null); try { await api(`/v1/agents/${agent.id}/claim`, { body: {} }); onDone(); } catch (e) { setErr((e as Error).message); } setBusy(false); }
  async function launch() {
    setBusy(true); setErr(null);
    try { const r = await api(`/v1/agents/${agent.id}/launch`, { body: { walletId, bankLamports: toLamports(bank) } }); nav(`/agent/${r.id}?launched=1${r.funding?.error ? '&fundErr=1' : ''}`); onDone(); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <Card title={`Agent draft from @${agent.x.authorHandle}'s post`}>
      <p>This agent was described in <a href={agent.x.tweetUrl} target="_blank" rel="noreferrer">a post on X</a>. Only <b>@{agent.x.authorHandle}</b> can launch it. Check the rules below: they go onchain at launch and never change.</p>
      {!me ? <button onClick={() => void login()}>Sign in</button>
        : !mine ? <div className="row">{me.xHandle ? <span className="muted">Signed in with X @{me.xHandle}.</span> : linkX ? <button className="ghost" onClick={linkX}>Link X</button> : null}<button disabled={busy} onClick={() => void claim()}>I am @{agent.x.authorHandle}: take this draft</button></div>
        : <>
          <div className="form2">
            <label>Starting bank from<WalletSelect wallets={wallets.data?.wallets ?? []} value={walletId} onChange={setWalletId} /></label>
            <label>Amount (SOL, min {minL / 1e9})<input type="number" min={minL / 1e9} step="0.01" value={bank} onChange={e => setBank(e.target.value)} /></label>
          </div>
          <button disabled={busy || !walletId || toLamports(bank) < minL} onClick={() => void launch()}>{busy ? 'Launching… (up to a minute)' : `Launch $${agent.ticker}`}</button>
        </>}
      <Err e={err} />
    </Card>
  );
}
