// Admin panel: password login; token CA (beta / token mode); economics, periods, dust threshold,
// leaderboard thresholds, tiers, hidden features; agents (hide / pause); users (beta tier);
// monitoring (service wallets, API/AI spend, errors, alerts); treasury & jobs; action journal.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, session, fmtSol, fmtSolFine, ago, short } from '../api';
import { Addr, Card, Empty, Err, Ok, usePoll } from '../ui';

const A = <T = any,>(path: string, body?: unknown, method?: string) => api<T>(path, { admin: true, body, method });
type Tab = 'settings' | 'token' | 'tiers' | 'agents' | 'users' | 'monitor' | 'treasury' | 'audit' | 'launch from X';

export default function Admin() {
  const [authed, setAuthed] = useState(!!session.admin());
  const [tab, setTab] = useState<Tab>('settings');
  const xOn = usePoll(() => api('/v1/platform'), 0, [authed]).data?.features?.launchFromX;
  if (!authed) return <Login onOk={() => setAuthed(true)} />;
  return (
    <div className="stack">
      <div className="row"><h2>Admin</h2><button className="ghost right" onClick={() => { session.setAdmin(null); setAuthed(false); }}>Log out</button></div>
      <div className="tabs wrap-tabs">{(['settings', 'token', 'tiers', 'agents', 'users', 'monitor', 'treasury', 'audit', ...(xOn ? ['launch from X'] : [])] as Tab[]).map(t => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t}</button>)}</div>
      {tab === 'settings' && <SettingsTab />}
      {tab === 'token' && <TokenTab />}
      {tab === 'tiers' && <TiersTab />}
      {tab === 'agents' && <AgentsTab />}
      {tab === 'users' && <UsersTab />}
      {tab === 'monitor' && <MonitorTab />}
      {tab === 'treasury' && <TreasuryTab />}
      {tab === 'audit' && <AuditTab />}
      {tab === 'launch from X' && <XTab />}
    </div>
  );
}

function Login({ onOk }: { onOk: () => void }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  async function go(e: React.FormEvent) {
    e.preventDefault(); setErr(null);
    try { const r = await api<{ token: string }>('/v1/admin/login', { body: { password: pw }, admin: true }); session.setAdmin(r.token); onOk(); }
    catch (x) { setErr((x as Error).message); }
  }
  return <Card title="Admin login"><form onSubmit={go} className="stack narrow"><input type="password" autoComplete="current-password" value={pw} onChange={e => setPw(e.target.value)} placeholder="Password" /><Err e={err} /><button disabled={!pw}>Log in</button></form></Card>;
}

function useSettings() {
  const s = usePoll(() => A('/v1/admin/settings'), 0);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const save = async (patch: unknown) => {
    setMsg(null); setErr(null);
    try { await A('/v1/admin/settings', patch, 'PUT'); setMsg('Saved. Applied without redeploy.'); s.reload(); } catch (e) { setErr((e as Error).message); }
  };
  return { s, save, msg, err };
}

// numbers ending in Bps are shown as %, *Lamports as SOL
const toView = (k: string, v: number) => (k.endsWith('Bps') ? v / 100 : k.endsWith('Lamports') ? v / 1e9 : v);
const fromView = (k: string, v: string) => (k.endsWith('Bps') ? Math.round(Number(v) * 100) : k.endsWith('Lamports') ? Math.round(Number(v) * 1e9) : Number(v));
const unit = (k: string) => (k.endsWith('Bps') ? '%' : k.endsWith('Lamports') ? 'SOL' : k.endsWith('Minutes') ? 'min' : k.endsWith('Hours') ? 'h' : '');
const LABELS: Record<string, string> = {
  fees: 'Creator fees split for new agents', profitShareBps: 'Share of profit above the high-water mark (by coin mode)', platformSplit: 'Platform share split',
  periods: 'Periods', holders: 'Holders mode (dust filter)', leaderboard: 'Leaderboard thresholds', agents: 'Agents', hiddenFeatures: 'Hidden updates',
  forkRoyaltyBps: 'Fork & royalties: share of the fork creator fees to the original author (taken from the bank share)', privateAgentFeeBps: 'Private agents: fee on each trade (platform token buyback)', xLaunch: 'Launch from X', ai: 'AI (provider, models, limits)', network: 'Network priority fees (micro-lamports per compute unit)', x: 'X data (twitterapi.io)', copytrade: 'Copy trading', alerts: 'Alerts', apiCostUsd: 'API cost per call (USD, for the spend estimate)',
};

function Field({ k, v, onChange }: { k: string; v: any; onChange: (v: any) => void }) {
  if (k === 'launchFromX' || k === 'forkRoyalties' || k === 'privateAgents') {
    return <label>{k}<select value={v} onChange={e => onChange(e.target.value)}><option value="off">off</option><option value="admin">visible to admin only</option><option value="on">on</option></select></label>;
  }
  if (k === 'provider') {
    return <label>AI provider<select value={v} onChange={e => onChange(e.target.value)}><option value="env">server default (AI_PROVIDER)</option><option value="proxy">proxy (OpenAI-compatible)</option><option value="anthropic">Anthropic</option></select></label>;
  }
  if (v && typeof v === 'object') return <JsonField k={k} v={v} onChange={onChange} />;
  if (typeof v === 'boolean') return <label>{k}<select value={String(v)} onChange={e => onChange(e.target.value === 'true')}><option value="true">yes</option><option value="false">no</option></select></label>;
  if (typeof v === 'number') return <label>{k} {unit(k) && <span className="muted">({unit(k)})</span>}<input type="number" step="any" value={toView(k, v)} onChange={e => onChange(fromView(k, e.target.value))} /></label>;
  return <label>{k}<input value={v} onChange={e => onChange(e.target.value)} /></label>;
}

function JsonField({ k, v, onChange }: { k: string; v: any; onChange: (v: any) => void }) {
  const [txt, setTxt] = useState(JSON.stringify(v, null, 1));
  const [bad, setBad] = useState(false);
  return <label className="wide">{k} <span className="muted">(JSON{k === 'knownWallets' ? ': {"handle": ["wallet", ...]}' : ''})</span>
    <textarea className={`mono${bad ? ' bad' : ''}`} rows={3} value={txt} onChange={e => setTxt(e.target.value)}
      onBlur={() => { try { onChange(JSON.parse(txt || '{}')); setBad(false); } catch { setBad(true); } }} />
    {bad && <span className="err small">not valid JSON, not applied</span>}</label>;
}

function SettingsTab() {
  const { s, save, msg, err } = useSettings();
  const [draft, setDraft] = useState<any>(null);
  useEffect(() => { if (s.data) setDraft(structuredClone(s.data)); }, [s.data]);
  if (!draft) return <div className="muted">{s.error ?? 'Loading…'}</div>;
  const groups = Object.keys(draft).filter(k => k !== 'tiers' && k !== 'platformTokenCa');
  const { tiers: _t, platformTokenCa: _c, ...patch } = draft;
  return (
    <div className="stack">
      {groups.map(g => (
        <Card key={g} title={LABELS[g] ?? g}>
          {typeof draft[g] === 'object' ? (
            <div className="form3">{Object.entries(draft[g]).map(([k, v]) => <Field key={k} k={k} v={v} onChange={nv => setDraft({ ...draft, [g]: { ...draft[g], [k]: nv } })} />)}</div>
          ) : <div className="form3"><Field k={g} v={draft[g]} onChange={nv => setDraft({ ...draft, [g]: nv })} /></div>}
          {g === 'fees' && <div className="muted small">Applies to agents launched after the change (the split of a live coin is locked on pump.fun). The platform share here is the default; tiers override it.</div>}
          {g === 'hiddenFeatures' && <div className="muted small">off: not visible anywhere · admin: only for you · on: everyone.</div>}
        </Card>
      ))}
      <Err e={err} /><Ok m={msg} />
      <button className="big-btn" onClick={() => void save(patch)}>Save settings</button>
    </div>
  );
}

function TokenTab() {
  const { s, save, msg, err } = useSettings();
  const [ca, setCa] = useState('');
  const [probe, setProbe] = useState<any>(null);
  useEffect(() => { if (s.data) setCa(s.data.platformTokenCa); }, [s.data]);
  return (
    <Card title="$CHAINMIND contract address">
      <p className="muted">Empty = beta mode: tiers are set by you in Users, no price and no buying. Paste a CA (pump.fun or any SPL token) to turn on price, built-in buying, balance checks and tiers right away.</p>
      <div className="row"><input className="grow mono" value={ca} onChange={e => { setCa(e.target.value); setProbe(null); }} placeholder="Token mint address" /><button className="ghost" disabled={!ca.trim()} onClick={async () => setProbe(await A('/v1/admin/token/probe', { ca: ca.trim() }))}>Check</button></div>
      {probe && (probe.ok ? <Ok m={<>Token found ({probe.tokenProgram?.startsWith('Tokenz') ? 'Token-2022' : 'SPL'}). Price: {probe.price?.usd != null ? `$${probe.price.usd.toPrecision(4)} via ${probe.price.source}` : 'no price source yet'}.</>} /> : <Err e={probe.error} />)}
      <Err e={err} /><Ok m={msg} />
      <div className="row"><button onClick={() => void save({ platformTokenCa: ca.trim() })}>Save CA</button><button className="ghost" onClick={() => { setCa(''); void save({ platformTokenCa: '' }); }}>Clear (back to beta)</button></div>
      <div className="muted small">Current: {s.data?.platformTokenCa ? <span className="mono">{s.data.platformTokenCa}</span> : 'beta mode'}</div>
    </Card>
  );
}

function TiersTab() {
  const { s, save, msg, err } = useSettings();
  const [tiers, setTiers] = useState<any[] | null>(null);
  useEffect(() => { if (s.data) setTiers(structuredClone(s.data.tiers)); }, [s.data]);
  if (!tiers) return <div className="muted">Loading…</div>;
  const set = (i: number, k: string, v: any) => setTiers(tiers.map((t, j) => (j === i ? { ...t, [k]: v } : t)));
  const num = (v: string) => (v === '' ? null : Number(v));
  return (
    <Card title="Tiers">
      <table className="tbl"><thead><tr><th>id</th><th>Name</th><th>Min $</th><th>Copy agents (empty = unlimited)</th><th>Platform fee %</th><th>Copy fee %</th><th>Private agents</th><th></th></tr></thead>
        <tbody>{tiers.map((t, i) => (
          <tr key={i}>
            <td><input value={t.id} onChange={e => set(i, 'id', e.target.value)} /></td>
            <td><input value={t.name} onChange={e => set(i, 'name', e.target.value)} /></td>
            <td><input type="number" value={t.minUsd} onChange={e => set(i, 'minUsd', Number(e.target.value))} /></td>
            <td><input type="number" value={t.copyAgents ?? ''} onChange={e => set(i, 'copyAgents', num(e.target.value))} /></td>
            <td><input type="number" step="any" value={t.platformFeeBps / 100} onChange={e => set(i, 'platformFeeBps', Math.round(Number(e.target.value) * 100))} /></td>
            <td><input type="number" step="any" value={t.copyFeeBps / 100} onChange={e => set(i, 'copyFeeBps', Math.round(Number(e.target.value) * 100))} /></td>
            <td><input type="number" value={t.privateAgents ?? ''} onChange={e => set(i, 'privateAgents', num(e.target.value))} /></td>
            <td>{i > 0 && <button className="link" onClick={() => setTiers(tiers.filter((_, j) => j !== i))}>remove</button>}</td>
          </tr>))}
        </tbody></table>
      <div className="row"><button className="ghost" onClick={() => setTiers([...tiers, { id: `tier${tiers.length}`, name: 'New', minUsd: (tiers.at(-1)?.minUsd ?? 0) * 10 || 100, copyAgents: null, platformFeeBps: 200, copyFeeBps: 0, privateAgents: null }])}>Add tier</button>
        <button onClick={() => void save({ tiers })}>Save tiers</button></div>
      <Err e={err} /><Ok m={msg} />
    </Card>
  );
}

function AgentsTab() {
  const d = usePoll(() => A('/v1/admin/agents'), 0);
  const act = async (id: string, what: 'pause' | 'hide', v: boolean) => { await A(`/v1/admin/agents/${id}/${what}`, what === 'pause' ? { paused: v } : { hidden: v }); d.reload(); };
  return (
    <Card title="Agents">
      <div className="muted small">Pause stops trading only. Nobody, including admin, can move agent funds.</div>
      {d.data?.agents?.length ? <table className="tbl small"><thead><tr><th>Agent</th><th>Status</th><th>Mode</th><th>Platform fee</th><th>Created</th><th></th></tr></thead>
        <tbody>{d.data.agents.map((a: any) => (
          <tr key={a.id} className={a.hidden ? 'dim' : ''}><td><Link to={`/agent/${a.id}`}>{a.name}</Link> ${a.ticker}{a.error ? <div className="neg small">{a.error}</div> : null}</td><td>{a.status} / {a.run_state}</td><td>{a.mode}</td><td>{a.platform_fee_bps / 100}%</td><td>{ago(a.created_at)}</td>
            <td className="row"><button className="ghost" onClick={() => void act(a.id, 'pause', !a.admin_paused)}>{a.admin_paused ? 'Resume' : 'Pause'}</button><button className="ghost" onClick={() => void act(a.id, 'hide', !a.hidden)}>{a.hidden ? 'Show' : 'Hide'}</button></td></tr>))}
        </tbody></table> : <Empty>No agents.</Empty>}
    </Card>
  );
}

function UsersTab() {
  const d = usePoll(() => A('/v1/admin/users'), 0);
  const s = usePoll(() => A('/v1/admin/settings'), 0);
  const setTier = async (id: string, tier: string) => { await A(`/v1/admin/users/${id}/tier`, { tier: tier || null }); d.reload(); };
  return (
    <Card title="Users">
      <div className="muted small">{s.data?.platformTokenCa ? 'Token mode: tiers come from balances; the beta tier is ignored.' : 'Beta mode: set the tier of each user here.'}</div>
      {d.data?.users?.length ? <table className="tbl small"><thead><tr><th>Wallet</th><th>X</th><th>Wallets</th><th>Copies</th><th>Beta tier</th><th>Joined</th></tr></thead>
        <tbody>{d.data.users.map((u: any) => (
          <tr key={u.id}><td className="mono">{short(u.wallet, 6)}</td><td>{u.x_handle ? `@${u.x_handle}` : '-'}</td><td>{u.wallets}</td><td>{u.copies}</td>
            <td><select value={u.beta_tier ?? ''} onChange={e => void setTier(u.id, e.target.value)}><option value="">base</option>{s.data?.tiers.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></td><td>{ago(u.created_at)}</td></tr>))}
        </tbody></table> : <Empty>No users yet.</Empty>}
    </Card>
  );
}

function AiStatus({ ai, onChecked }: { ai: any; onChecked: () => void }) {
  const [busy, setBusy] = useState(false);
  const label: Record<string, string> = { ok: 'working', no_credits: 'no credits on the account', auth_error: 'key rejected', down: 'not responding', no_key: 'no key', disabled: 'switched off' };
  return (
    <div className={`small ${ai.up ? '' : 'warnrow'}`}>
      <div><b>AI: {ai.provider}</b> · {label[ai.state] ?? ai.state} · parse {ai.models?.parse} · checks {ai.models?.sensor}
        <button className="ghost" style={{ marginLeft: 8 }} disabled={busy} onClick={async () => { setBusy(true); try { await A('/v1/admin/ai/probe', {}); } finally { setBusy(false); onChecked(); } }}>{busy ? 'Checking…' : 'Check now'}</button></div>
      <div className="muted">Calls since restart {ai.calls} · ${Number(ai.costUsd ?? 0).toFixed(4)} · this hour {ai.limits?.callsThisHour}/{ai.limits?.maxCallsPerHour} · today ${ai.limits?.spentTodayUsd} of ${ai.limits?.dailyBudgetUsd || '∞'}
        {!ai.up && <> · strategies use the built-in parser, AI checks veto until it is back{ai.nextProbeAt ? `, next check ${new Date(ai.nextProbeAt).toLocaleTimeString()}` : ''}</>}</div>
      {ai.lastError && <div className="muted">Last error: {ai.lastError}</div>}
    </div>
  );
}

function MonitorTab() {
  const d = usePoll(() => A('/v1/admin/monitor'), 30_000);
  const [t, setT] = useState<any>(null);
  if (!d.data) return <div className="muted">{d.error ?? 'Loading…'}</div>;
  const m = d.data;
  return (
    <div className="stack">
      <Card title="Service wallets">
        <table className="tbl small"><thead><tr><th>Role</th><th>Address</th><th>Balance</th><th>Purpose</th></tr></thead>
          <tbody>{m.wallets.map((w: any) => <tr key={w.role} className={w.low ? 'warnrow' : ''}><td>{w.role}</td><td><Addr a={w.address} /></td><td>{fmtSol(w.lamports)}{w.low ? ' · LOW' : ''}</td><td className="muted">{w.purpose}</td></tr>)}</tbody></table>
        <div className="muted small">Cluster {m.cluster}, execution {m.execution}. Low-balance alert below the threshold in Settings.</div>
      </Card>
      <Card title={`API and AI spend (7 days, est. $${m.spend7dUsd.toFixed(2)})`}>
        <AiStatus ai={m.ai} onChecked={d.reload} />
        {m.x && <div className="muted small">X (twitterapi.io): {m.x.configured ? `${m.x.trackedHandles} tracked callers · ${m.x.requests} requests since restart · $${m.x.costUsd} · profile cache hits ${m.x.profileHits}/${m.x.profileHits + m.x.profileMisses}` : 'not configured'}</div>}
        {m.usage.length ? <table className="tbl small"><thead><tr><th>Day</th><th>Provider</th><th>Calls</th><th>Errors</th><th>Est. $</th></tr></thead>
          <tbody>{m.usage.map((u: any, i: number) => <tr key={i}><td>{u.day}</td><td>{u.provider}</td><td>{u.calls}</td><td>{u.errors}</td><td>{u.estUsd.toFixed(4)}</td></tr>)}</tbody></table> : <Empty>No usage yet.</Empty>}
      </Card>
      <Card title="Errors (24h)">
        <div className="muted small">Trades: {m.errors.trades.length} · copies: {m.errors.copies.length} · prizes: {m.errors.prizes.length} · economy: {m.errors.economy.length}</div>
        <ul className="list small">{[...m.errors.trades.slice(0, 15).map((e: any) => `${ago(e.ts)} · ${e.name}: ${e.reason}`), ...m.errors.copies.slice(0, 10).map((e: any) => `${ago(e.ts)} · copy ${e.side} ${short(e.mint)}: ${e.error}`), ...m.errors.prizes.map((e: any) => `prize ${e.day}: ${e.note}`)].map((x, i) => <li key={i}>{x}</li>)}</ul>
      </Card>
      <Card title="Alerts" right={<button className="ghost" onClick={async () => setT(await A('/v1/admin/jobs/test-alert', {}))}>Send test alert</button>}>
        <div className="muted small">Telegram: {m.telegram ? 'configured' : 'not configured (alerts are kept here)'}</div>
        {t && <Ok m={`Test alert: delivered=${t.delivered}`} />}
        {m.alerts.length ? <ul className="list small">{m.alerts.map((a: any, i: number) => <li key={i}><b>{a.level}</b> {a.message}<span className="right muted">{ago(a.ts)} {a.delivered ? '· sent' : ''}</span></li>)}</ul> : <Empty>No alerts.</Empty>}
      </Card>
    </div>
  );
}

function TreasuryTab() {
  const d = usePoll(() => A('/v1/admin/ledger'), 0);
  const [out, setOut] = useState<any>(null);
  const run = async (job: string) => { setOut({ running: job }); try { setOut(await A(`/v1/admin/jobs/${job}`, {})); } catch (e) { setOut({ error: (e as Error).message }); } d.reload(); };
  return (
    <div className="stack">
      <Card title="Treasury">
        <div className="kv"><span>Treasury wallet</span><b><Addr a={d.data?.treasury} /></b><span>Platform token burn bucket</span><b>{fmtSolFine(d.data?.buckets.platformBurn)}</b><span>Daily prize pool</span><b>{fmtSolFine(d.data?.buckets.prize)}</b></div>
        <div className="row">{['economy', 'snapshot', 'prize', 'platform-burn'].map(j => <button key={j} className="ghost" onClick={() => void run(j)}>Run {j}</button>)}</div>
        {out && <pre className="pre">{JSON.stringify(out, null, 2)}</pre>}
      </Card>
      <Card title="Ledger">
        {d.data?.entries?.length ? <table className="tbl small"><thead><tr><th>When</th><th>Kind</th><th>Bucket</th><th>SOL</th><th>Note</th></tr></thead>
          <tbody>{d.data.entries.map((e: any) => <tr key={e.id}><td>{ago(e.ts)}</td><td>{e.kind}</td><td>{e.bucket}</td><td className={e.lamports >= 0 ? 'pos' : 'neg'}>{fmtSolFine(e.lamports)}</td><td className="muted">{e.note}</td></tr>)}</tbody></table> : <Empty>No entries yet.</Empty>}
      </Card>
    </div>
  );
}

function AuditTab() {
  const d = usePoll(() => A('/v1/admin/audit'), 0);
  return (
    <Card title="Admin actions">
      {d.data?.entries?.length ? <table className="tbl small"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead>
        <tbody>{d.data.entries.map((e: any) => <tr key={e.id}><td>{new Date(e.ts).toISOString().replace('T', ' ').slice(0, 19)}</td><td>{e.actor}</td><td>{e.action}</td><td className="mono small">{JSON.stringify(e.details).slice(0, 200)}</td></tr>)}</tbody></table> : <Empty>No actions yet.</Empty>}
    </Card>
  );
}

// Launch from X (hidden update): adapter status, prices, mentions and replies; stub test tools.
function XTab() {
  const d = usePoll(() => A('/v1/admin/x'), 10_000);
  const [m, setM] = useState({ authorId: '1001', authorHandle: 'tester', text: '@chainmind $TEST snipe new pump.fun coins where top 10 hold less than 30%, 0.1 SOL per trade, take profit 2x' });
  const [l, setL] = useState({ wallet: '', xId: '1001', xHandle: 'tester' });
  const [out, setOut] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (p: string, b: unknown) => { setErr(null); setOut(null); try { setOut(await A(p, b)); d.reload(); } catch (e) { setErr((e as Error).message); } };
  if (d.error) return <Err e={d.error} />;
  if (!d.data) return <div className="muted">Loading…</div>;
  const x = d.data;
  return (
    <div className="stack">
      <Card title="Launch from X">
        <div className="kv">
          <span>Adapter</span><b>{x.adapter === 'official' ? 'official X API' : 'stub (no X keys yet: replies are stored, not posted)'}</b>
          <span>Keys</span><b>read mentions: {x.official.read ? 'yes' : 'no'} · reply: {x.official.reply ? 'yes' : 'no'}</b>
          <span>X API prices</span><b>read own mentions ${x.prices.ownedReadPerPost}/post · summoned reply ${x.prices.summonedReply} · post with a link ${x.prices.postWithUrl}</b>
          <span>Reply with link</span><b>{String(x.settings.replyWithLink)} (change in settings)</b>
        </div>
      </Card>
      {x.adapter === 'stub' && (
        <Card title="Test tools (stub only)">
          <div className="form3">
            <label>Author X id<input value={m.authorId} onChange={e => setM({ ...m, authorId: e.target.value })} /></label>
            <label>Author handle<input value={m.authorHandle} onChange={e => setM({ ...m, authorHandle: e.target.value })} /></label>
          </div>
          <label>Tweet text<textarea rows={2} value={m.text} onChange={e => setM({ ...m, text: e.target.value })} /></label>
          <button onClick={() => void run('/v1/admin/x/mention', m)}>Send test mention</button>
          <div className="form3" style={{ marginTop: 12 }}>
            <label>User login wallet<input value={l.wallet} onChange={e => setL({ ...l, wallet: e.target.value })} /></label>
            <label>X id<input value={l.xId} onChange={e => setL({ ...l, xId: e.target.value })} /></label>
            <label>X handle<input value={l.xHandle} onChange={e => setL({ ...l, xHandle: e.target.value })} /></label>
          </div>
          <button className="ghost" onClick={() => void run('/v1/admin/x/link', l)}>Link test X account to user</button>
          <Err e={err} />{out && <pre className="pre">{JSON.stringify(out, null, 2)}</pre>}
        </Card>
      )}
      <Card title={`Mentions (${x.mentions.length})`}>
        {x.mentions.length ? <table className="tbl"><thead><tr><th>Author</th><th>Tweet</th><th>Status</th><th>Reply</th><th>When</th></tr></thead>
          <tbody>{x.mentions.map((r: any) => <tr key={r.tweet_id}><td>@{r.author_handle}</td><td className="small">{r.text}</td><td>{r.status}{r.agent_id && <> · <Link to={`/agent/${r.agent_id}`}>agent</Link></>}{r.note && <div className="muted small">{r.note}</div>}</td>
            <td className="small">{r.reply_text ?? '-'}{r.reply_error && <div className="neg">{r.reply_error}</div>}{r.reply_cost_usd != null && <div className="muted">{r.reply_mode} · ${r.reply_cost_usd}</div>}</td><td>{ago(r.received_at)}</td></tr>)}</tbody></table>
          : <Empty>No mentions yet.</Empty>}
      </Card>
    </div>
  );
}
