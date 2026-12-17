// Create agent: 1) strategy in words + "how we understood it" / what cannot run and its
// replacement, 2) coin (name, ticker, image, description, mode), 3) starting bank, 4) launch.
// Hidden updates (only when visible): fork of an existing agent (?fork=<id>), private agent (no coin).
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, fmtSol, toLamports } from '../api';
import { useAuth } from '../auth';
import { Card, Err, usePoll } from '../ui';
import { useWallets, WalletSelect } from '../wallets';

type Mode = 'burn' | 'holders' | 'private';
const PRIVATE_RESERVE = 5_000_000;

export default function Create() {
  const { me, login } = useAuth();
  const nav = useNavigate();
  const [qs] = useSearchParams();
  const forkId = qs.get('fork');
  const meta = usePoll(() => api('/v1/meta'), 0);
  const platform = usePoll(() => api('/v1/platform'), 0);
  const features = platform.data?.features ?? {};
  const parent = usePoll(() => (forkId && features.forkRoyalties ? api(`/v1/agents/${forkId}`) : Promise.resolve(null)), 0, [forkId, !!features.forkRoyalties]);
  const wallets = useWallets(!!me);
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [coin, setCoin] = useState({ name: '', ticker: '', description: '', imageUrl: '', mode: 'burn' as Mode });
  const [walletId, setWalletId] = useState('');
  const [bank, setBank] = useState('0.1');
  const [confirm, setConfirm] = useState(false);
  // a failed launch is retried on the same draft (no second agent, the launch fee is not charged twice)
  const [draftId, setDraftId] = useState<string | null>(null);
  useEffect(() => { setDraftId(null); }, [text, coin, parent.data?.id]);
  const isPrivate = coin.mode === 'private';
  const launchFee: number = isPrivate ? 0 : (platform.data?.economics?.launchFeeLamports ?? 0);
  const limits = usePoll(() => (me && features.privateAgents ? api('/v1/private/limits') : Promise.resolve(null)), 0, [!!me, !!features.privateAgents]);
  const minBank = (platform.data?.economics?.minStartBankLamports ?? 100_000_000) / 1e9;
  const royaltyBps: number | null = parent.data ? (platform.data?.economics?.forkRoyaltyBps ?? null) : null;
  const wallet = wallets.data?.wallets.find(w => w.id === walletId);
  useEffect(() => { setPreview(null); }, [text]);
  useEffect(() => { if (parent.data?.strategy && !text) setText(parent.data.strategy); }, [parent.data]); // eslint-disable-line react-hooks/exhaustive-deps

  async function check() {
    setErr(null); setBusy('check');
    try { setPreview(await api('/v1/strategy/compile', { body: { text } })); } catch (e) { setErr((e as Error).message); }
    setBusy(null);
  }
  async function upload(f: File) {
    setErr(null);
    if (f.size > 1_048_576) { setErr('Image must be under 1 MB'); return; }
    const b64 = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(f); });
    try { const r = await api<{ url: string }>('/v1/uploads/image', { body: { dataBase64: b64 } }); setCoin(c => ({ ...c, imageUrl: r.url })); } catch (e) { setErr((e as Error).message); }
  }
  const bankL = toLamports(bank || 0);
  const limitReached = isPrivate && limits.data && limits.data.limit != null && limits.data.used >= limits.data.limit;
  const problems = useMemo(() => {
    const p: string[] = [];
    if (!preview) p.push('check the strategy first');
    if (!coin.name.trim()) p.push(isPrivate ? 'agent name' : 'coin name');
    if (!/^[A-Za-z0-9]{1,10}$/.test(coin.ticker)) p.push(isPrivate ? 'short tag (1-10 letters/digits)' : 'ticker (1-10 letters/digits)');
    if (!walletId) p.push(isPrivate ? 'the wallet the agent trades' : 'wallet for the starting bank');
    if (isPrivate) {
      if (wallet && wallet.solLamports != null && wallet.solLamports < minBank * 1e9 + PRIVATE_RESERVE) p.push(`the wallet needs at least ${(minBank + PRIVATE_RESERVE / 1e9).toFixed(3)} SOL`);
      if (limitReached) p.push(`your tier allows ${limits.data.limit} running private agent${limits.data.limit === 1 ? '' : 's'}: stop one first`);
    } else {
      if (bankL < minBank * 1e9) p.push(`starting bank at least ${minBank} SOL`);
      if (wallet && wallet.solLamports != null && wallet.solLamports < bankL + launchFee + 2_000_000) p.push(`wallet has ${fmtSol(wallet.solLamports, 3)}, needs ${fmtSol(bankL + launchFee + 2_000_000, 3)} (bank + launch fee + network fees): top it up`);
    }
    return p;
  }, [preview, coin, walletId, bankL, minBank, wallet, isPrivate, limitReached, limits.data, launchFee]);

  async function launch() {
    setErr(null); setBusy('launch');
    try {
      const fields = { strategy: text, name: coin.name.trim(), ticker: coin.ticker, description: coin.description || undefined, imageUrl: coin.imageUrl || undefined, mode: coin.mode };
      const draft = draftId ? { id: draftId } : parent.data
        ? await api(`/v1/agents/${parent.data.id}/fork`, { body: fields })
        : await api('/v1/agents', { body: isPrivate ? { ...fields, walletId } : fields });
      setDraftId(draft.id);
      const live = await api(`/v1/agents/${draft.id}/launch`, { body: isPrivate ? {} : { walletId, bankLamports: bankL } });
      nav(`/agent/${live.id}?launched=1${live.funding?.error ? '&fundErr=1' : ''}`);
    } catch (e) { setErr((e as Error).message); setConfirm(false); }
    setBusy(null);
  }

  if (!me) return <Card title="Create agent"><p>Sign in with your Solana wallet to create an agent. You fund its starting bank and pay a small launch fee for the coin and onchain accounts.</p><button onClick={() => void login()}>Sign in</button></Card>;
  if (forkId && platform.data && !features.forkRoyalties) return <div className="empty">Page not found. <Link to="/">Back to agents</Link></div>;

  return (
    <div className="stack">
      <h2>{parent.data ? <>Fork {parent.data.name} <span className="muted">${parent.data.ticker}</span></> : 'Create agent'}</h2>
      {parent.data && <div className="box">You start from the strategy of <Link to={`/agent/${parent.data.id}`}>{parent.data.name}</Link>. Edit it if you want. Your agent gets its own coin and bank; the author of the original receives {royaltyBps != null ? `${royaltyBps / 100}%` : 'a share'} of your coin's creator fees forever (out of the bank share). The link to the original is written onchain.</div>}
      <Card title="1. Strategy in plain words">
        <textarea rows={6} value={text} onChange={e => setText(e.target.value)} placeholder="What to look for, when to enter, when to exit, how much to bet, what risks are fine…" />
        {!parent.data && <div className="examples">{(meta.data?.examples ?? []).map((ex: string) => <button key={ex} className="chip" onClick={() => setText(ex)}>{ex}</button>)}</div>}
        <button disabled={text.trim().length < 3 || busy === 'check'} onClick={() => void check()}>{busy === 'check' ? 'Reading…' : 'Check strategy'}</button>
        {preview && (
          <div className="preview">
            <h4>How we understood it</h4>
            <ul>{preview.understood.map((l: string, i: number) => <li key={i}>{l}</li>)}</ul>
            {preview.notExecutable?.length > 0 && (<>
              <h4>Cannot run as written</h4>
              <ul className="warn">{preview.notExecutable.map((u: any, i: number) => <li key={i}><b>{u.text}</b>: {u.reason}{u.replacement ? <> {u.replacement}</> : null}</li>)}</ul>
            </>)}
            {preview.defaults?.length > 0 && (<><h4>Defaults we added</h4><ul className="muted">{preview.defaults.map((d: string, i: number) => <li key={i}>{d}</li>)}</ul></>)}
            <div className="muted small">These rules ({preview.onchain.rulesBytes} bytes, hash {preview.onchain.rulesHash.slice(0, 12)}…) are written onchain at launch and can never be changed. Edit the text above until you are happy.</div>
          </div>
        )}
      </Card>

      <Card title={isPrivate ? '2. Agent' : '2. Coin'}>
        <div className="form2">
          <label>{isPrivate ? 'Agent name' : 'Name'}<input value={coin.name} maxLength={32} onChange={e => setCoin({ ...coin, name: e.target.value })} /></label>
          <label>{isPrivate ? 'Short tag' : 'Ticker'}<input value={coin.ticker} maxLength={10} onChange={e => setCoin({ ...coin, ticker: e.target.value.toUpperCase() })} /></label>
          {!isPrivate && <>
            <label className="full">Description<textarea rows={2} maxLength={500} value={coin.description} onChange={e => setCoin({ ...coin, description: e.target.value })} /></label>
            <label>Image
              <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={e => e.target.files?.[0] && void upload(e.target.files[0])} />
            </label>
            <div>{coin.imageUrl ? <img className="thumb" src={coin.imageUrl} alt="coin" /> : <span className="muted small">PNG, JPEG, GIF or WEBP, up to 1 MB</span>}</div>
          </>}
        </div>
        <div className={`modes${features.privateAgents && !parent.data ? ' modes3' : ''}`}>
          <label className={coin.mode === 'burn' ? 'on' : ''}><input type="radio" checked={coin.mode === 'burn'} onChange={() => setCoin({ ...coin, mode: 'burn' })} /> <b>Burn</b><div className="muted small">40% of creator fees and 50% of new profit buy back the coin and burn it.</div></label>
          <label className={coin.mode === 'holders' ? 'on' : ''}><input type="radio" checked={coin.mode === 'holders'} onChange={() => setCoin({ ...coin, mode: 'holders' })} /> <b>Holders</b><div className="muted small">40% of creator fees and 50% of new profit are paid to holders in SOL every hour.</div></label>
          {features.privateAgents && !parent.data && <label className={isPrivate ? 'on' : ''}><input type="radio" checked={isPrivate} onChange={() => setCoin({ ...coin, mode: 'private' })} /> <b>Private (no coin)</b><div className="muted small">Trades your own portfolio wallet by these rules. Only you see it. Stop it any time; the rules never change.</div></label>}
        </div>
        <div className="muted small">The mode cannot be changed after launch.</div>
      </Card>

      {isPrivate ? (
        <Card title="3. Wallet">
          <div className="form2">
            <label>Wallet the agent trades<WalletSelect wallets={wallets.data?.wallets ?? []} value={walletId} onChange={setWalletId} /></label>
            <div className="muted small">
              {limits.data && <>Private agents: {limits.data.used} of {limits.data.limit ?? 'unlimited'} running ({limits.data.tier}). </>}
              {limits.data && <>Fee {limits.data.feeBps / 100}% per trade goes to the platform token buyback.</>}
            </div>
          </div>
          <div className="muted small">The agent trades the SOL in this wallet. Funds stay yours: stop the agent and everything remains in the wallet.</div>
        </Card>
      ) : (
        <Card title="3. Starting bank">
          <div className="form2">
            <label>From wallet<WalletSelect wallets={wallets.data?.wallets ?? []} value={walletId} onChange={setWalletId} /></label>
            <label>Amount (SOL, min {minBank})<input type="number" min={minBank} step="0.01" value={bank} onChange={e => setBank(e.target.value)} /></label>
          </div>
          <div className="muted small">The bank lives in a program account: nobody can withdraw it, not you and not us. It only trades by the rules, buys back or pays holders. Anyone can top it up.</div>
        </Card>
      )}

      <Err e={err} />
      {problems.length > 0 && <div className="muted">To launch: {problems.join(', ')}.</div>}
      {!confirm ? (
        <button className="big-btn" disabled={problems.length > 0} onClick={() => setConfirm(true)}>Launch agent</button>
      ) : (
        <Card title="Confirm launch">
          {isPrivate
            ? <p>The rules go onchain and can never be changed. <b>{coin.name}</b> starts trading the wallet you chose. You can stop it at any time.</p>
            : <>
              <p>The rules go onchain and can never be changed. The coin <b>${coin.ticker}</b> launches on pump.fun in <b>{coin.mode}</b> mode.{parent.data && royaltyBps != null && <> {royaltyBps / 100}% of its creator fees go to the author of {parent.data.name}.</>}</p>
              <div className="kv">
                <span>Starting bank (goes to the agent)</span><b>{fmtSol(bankL, 3)}</b>
                {launchFee > 0 && <><span>Launch fee (coin and onchain accounts)</span><b>{fmtSol(launchFee, 4)}</b></>}
                <span>Total from the wallet</span><b>{fmtSol(bankL + launchFee, 4)}</b>
              </div>
              <div className="muted small">Network fees of the agent trades are paid from its bank.</div>
            </>}
          <div className="row"><button disabled={busy === 'launch'} onClick={() => void launch()}>{busy === 'launch' ? 'Launching… (up to a minute)' : 'Confirm and launch'}</button><button className="ghost" onClick={() => setConfirm(false)}>Back</button></div>
        </Card>
      )}
      <div className="muted small">Need SOL in a trading wallet? <Link to="/portfolio">Portfolio</Link></div>
    </div>
  );
}
