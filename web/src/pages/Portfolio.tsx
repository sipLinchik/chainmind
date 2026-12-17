// Portfolio: tier (USD of the platform token on all wallets), built-in SOL -> token swap,
// trading wallets: generate / import / deposit / withdraw / export (confirmed) / history.
import { useState } from 'react';
import { api, fmtSol, toLamports, ago, short } from '../api';
import { useAuth } from '../auth';
import { Addr, Card, Copy, Empty, Err, Ok, TxLink, usePoll } from '../ui';
import { useWallets, WalletSelect } from '../wallets';
import type { WalletV } from '../wallets';

export default function Portfolio() {
  const { me, login, refresh } = useAuth();
  const wallets = useWallets(!!me);
  const [err, setErr] = useState<string | null>(null);
  const [importKey, setImportKey] = useState('');
  const [showImport, setShowImport] = useState(false);
  if (!me) return <Card title="Portfolio"><p>Sign in to create trading wallets. Your login wallet is only for signing in: trading runs from platform wallets you control and can export any time.</p><button onClick={() => void login()}>Sign in</button></Card>;
  const list = wallets.data?.wallets ?? [];

  async function gen() { setErr(null); try { await api('/v1/portfolio/wallets', { body: {} }); wallets.reload(); } catch (e) { setErr((e as Error).message); } }
  async function imp() {
    setErr(null);
    try { await api('/v1/portfolio/wallets/import', { body: { privateKey: importKey.trim() } }); setImportKey(''); setShowImport(false); wallets.reload(); }
    catch (e) { setErr((e as Error).message); }
  }

  return (
    <div className="stack">
      <h2>Portfolio</h2>
      <TierCard wallets={list} onChange={() => { wallets.reload(); void refresh(); }} />
      <Card title="Trading wallets" right={<div className="row"><button onClick={() => void gen()}>New wallet</button><button className="ghost" onClick={() => setShowImport(x => !x)}>Import</button></div>}>
        {showImport && (
          <div className="box">
            <label>Private key (base58 or [..] byte array)<textarea rows={2} value={importKey} onChange={e => setImportKey(e.target.value)} autoComplete="off" spellCheck={false} /></label>
            <div className="muted small">The key is encrypted on our server. You can export it again at any time.</div>
            <button disabled={importKey.trim().length < 40} onClick={() => void imp()}>Import wallet</button>
          </div>
        )}
        <Err e={err ?? wallets.error} />
        {list.length ? list.map(w => <WalletRow key={w.id} w={w} onChange={wallets.reload} />) : <Empty>No wallets yet. Create one, then send SOL to its address.</Empty>}
      </Card>
    </div>
  );
}

function TierCard({ wallets, onChange }: { wallets: WalletV[]; onChange: () => void }) {
  const me = usePoll(() => api('/v1/me'), 0, [wallets.length]);
  const token = usePoll(() => api('/v1/token'), 60_000);
  const [walletId, setWalletId] = useState('');
  const [sol, setSol] = useState('0.1');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const t = me.data?.tier;
  async function buy() {
    setBusy(true); setErr(null); setMsg(null);
    try { const r = await api('/v1/token/buy', { body: { walletId, lamports: toLamports(sol) } }); setMsg(r); me.reload(); onChange(); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  if (!t) return <Card title="Tier"><div className="muted">Loading…</div></Card>;
  return (
    <Card title={<>Tier: {t.tier.name}</>} right={t.betaMode ? <span className="tag">beta</span> : null}>
      <table className="tbl small">
        <thead><tr><th>Tier</th><th>Holds</th><th>Copy agents</th><th>Platform fee on your agents</th><th>Copy fee</th></tr></thead>
        <tbody>{t.tiers.map((x: any) => <tr key={x.id} className={x.id === t.tier.id ? 'on' : ''}><td>{x.name}</td><td>{x.minUsd ? `$${x.minUsd}+` : 'everyone'}</td><td>{x.copyAgents ?? 'unlimited'}</td><td>{x.platformFeeBps / 100}%</td><td>{x.copyFeeBps / 100}%</td></tr>)}</tbody>
      </table>
      {t.betaMode ? <div className="muted small">The $CHAINMIND token is not live yet. During the beta your tier is set by the team.</div> : (
        <>
          <div className="kv">
            <span>Your $CHAINMIND</span><b>{t.holdingsUsd != null ? `$${t.holdingsUsd.toFixed(2)}` : '-'} {t.price?.usd ? <span className="muted">at ${t.price.usd.toPrecision(4)}</span> : null}</b>
            {t.next && <><span>Next tier</span><b>{t.next.name} from ${t.next.minUsd}</b></>}
            <span>Token</span><b><Addr a={token.data?.ca} /></b>
          </div>
          <div className="box">
            <b>Buy $CHAINMIND</b>
            <div className="form2">
              <label>From wallet<WalletSelect wallets={wallets} value={walletId} onChange={setWalletId} /></label>
              <label>SOL<input type="number" step="0.01" min="0.001" value={sol} onChange={e => setSol(e.target.value)} /></label>
            </div>
            <Err e={err} />
            {msg && <Ok m={<>Bought. Tier now: {msg.tier?.tier?.name}. <TxLink href={msg.explorer} label="View transaction" /></>} />}
            <button disabled={busy || !walletId || Number(sol) <= 0} onClick={() => void buy()}>{busy ? 'Swapping…' : 'Buy'}</button>
          </div>
        </>
      )}
    </Card>
  );
}

function WalletRow({ w, onChange }: { w: WalletV; onChange: () => void }) {
  const [open, setOpen] = useState<'deposit' | 'withdraw' | 'export' | 'history' | null>(null);
  return (
    <div className="wallet">
      <div className="wallet-h">
        <div><b>{w.label}</b> <Addr a={w.address} /></div>
        <div className="big">{fmtSol(w.solLamports)}</div>
        <div className="row">
          {(['deposit', 'withdraw', 'history', 'export'] as const).map(k => <button key={k} className={open === k ? '' : 'ghost'} onClick={() => setOpen(open === k ? null : k)}>{k[0].toUpperCase() + k.slice(1)}</button>)}
        </div>
      </div>
      {w.tokens && w.tokens.length > 0 && <div className="tokens small">{w.tokens.map(t => <span key={t.mint} className="chip" title={t.mint}>{t.uiAmount.toLocaleString()} · {t.symbol ? `$${t.symbol}` : short(t.mint)}</span>)}</div>}
      {open === 'deposit' && <div className="box">Send SOL or tokens to this address:<div className="mono big-addr">{w.address} <Copy text={w.address} /></div><div className="muted small">Balances update in a few seconds after the transfer.</div></div>}
      {open === 'withdraw' && <Withdraw w={w} onDone={onChange} />}
      {open === 'export' && <Export w={w} />}
      {open === 'history' && <History w={w} />}
    </div>
  );
}

function Withdraw({ w, onDone }: { w: WalletV; onDone: () => void }) {
  const [to, setTo] = useState('');
  const [mint, setMint] = useState('');
  const [amt, setAmt] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<any>(null);
  const tok = w.tokens?.find(t => t.mint === mint);
  async function go(max = false) {
    setBusy(true); setErr(null);
    try {
      const amount = max ? 'max' : mint ? String(BigInt(Math.round(Number(amt) * 10 ** (tok?.decimals ?? 0)))) : String(toLamports(amt));
      setOk(await api(`/v1/portfolio/wallets/${w.id}/withdraw`, { body: { to: to.trim(), mint: mint || null, amount } }));
      onDone();
      setTimeout(onDone, 4000);   // the RPC may still return the pre-transfer balance for a moment
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <div className="box">
      <div className="form2">
        <label>To address<input value={to} onChange={e => setTo(e.target.value)} spellCheck={false} /></label>
        <label>Asset<select value={mint} onChange={e => setMint(e.target.value)}><option value="">SOL</option>{w.tokens?.map(t => <option key={t.mint} value={t.mint}>{t.symbol ? `$${t.symbol}` : short(t.mint)} ({t.uiAmount.toLocaleString()})</option>)}</select></label>
        <label>Amount<input type="number" min="0" step="any" value={amt} onChange={e => setAmt(e.target.value)} /></label>
      </div>
      <Err e={err} />
      {ok && <Ok m={<>Sent. <TxLink href={ok.explorer} label="View transaction" /></>} />}
      <div className="row"><button disabled={busy || to.length < 32 || !(Number(amt) > 0)} onClick={() => void go()}>Withdraw</button><button className="ghost" disabled={busy || to.length < 32} onClick={() => void go(true)}>Withdraw all</button></div>
    </div>
  );
}

function Export({ w }: { w: WalletV }) {
  const [confirm, setConfirm] = useState('');
  const [key, setKey] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function go() { setErr(null); try { setKey((await api(`/v1/portfolio/wallets/${w.id}/export`, { body: { confirmAddress: confirm.trim() } })).privateKey); } catch (e) { setErr((e as Error).message); } }
  return (
    <div className="box warnbox">
      <b>Export private key</b>
      <div className="small">Anyone with this key controls the wallet. Never share it. To confirm, type the wallet address:</div>
      {!key ? (<>
        <input value={confirm} onChange={e => setConfirm(e.target.value)} placeholder={w.address} spellCheck={false} autoComplete="off" />
        <Err e={err} />
        <button disabled={confirm.trim() !== w.address} onClick={() => void go()}>Show private key</button>
      </>) : <div className="mono big-addr">{key} <Copy text={key} /></div>}
    </div>
  );
}

function History({ w }: { w: WalletV }) {
  const h = usePoll(() => api(`/v1/portfolio/wallets/${w.id}/history`), 0, [w.id]);
  if (!h.data) return <div className="box muted">{h.error ?? 'Loading…'}</div>;
  const rows = [...h.data.events.map((e: any) => ({ ...e, src: 'platform' })), ...h.data.onchain.map((e: any) => ({ ...e, src: 'chain' }))].sort((a, b) => b.ts - a.ts);
  return (
    <div className="box">
      {rows.length ? <table className="tbl small"><thead><tr><th>When</th><th>What</th><th>Amount</th><th>Status</th><th></th></tr></thead>
        <tbody>{rows.map((e: any, i: number) => <tr key={i}><td>{e.ts ? ago(e.ts) : '-'}</td><td>{e.kind.replace(/_/g, ' ')}{e.note ? <span className="muted"> · {e.note}</span> : null}</td><td>{e.amount_lamports ? fmtSol(e.amount_lamports) : e.token_amount ?? ''}</td><td>{e.status}</td><td><TxLink href={e.explorer} /></td></tr>)}</tbody></table>
        : <Empty>No activity yet.</Empty>}
    </div>
  );
}
