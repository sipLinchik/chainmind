// Admin panel: password login; monitoring (service wallets, API/AI spend, RPC credits, errors, alerts);
// settings without redeploy (economics, periods, dust, leaderboard thresholds, hidden updates, AI, ...);
// token CA (beta / token mode); tiers; agents (hide / pause); users (beta tier); treasury & jobs; audit;
// launch from X (hidden update) when visible.
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { RiPulseLine, RiCpuLine, RiMoneyDollarCircleLine, RiErrorWarningLine, RiShieldKeyholeLine, RiSendPlaneLine, RiSaveLine, RiLogoutBoxRLine, RiPauseCircleLine, RiPlayCircleLine, RiEyeOffLine, RiEyeLine, RiAddLine } from "@remixicon/react";
import { Input } from "@/components/base/input/input";
import { Meter } from "@/components/base/meter/meter";
import { Button } from "@/components/base/buttons/button";
import { toast } from "@/components/base/toast/toast";
import { api, session } from "../lib/api";
import { usePlatform, useReloadPlatform } from "../lib/platform";
import { agoShort, short, solL, usePoll } from "../data";
import { AgentPic, Card, CardTitle, EmptyState, ErrorLine, Mark } from "../ui/brand";
import { KpiCard } from "../ui/charts";
import { PillTabs } from "../ui/controls";
import { PageHead, PillBtn } from "../ui/Shell";
import { cx } from "@/utils/cx";

const A = <T = any,>(path: string, body?: unknown, method?: string) => api<T>(path, { admin: true, body, method });
type Tab = "monitor" | "settings" | "token" | "tiers" | "agents" | "users" | "treasury" | "audit" | "x";
const field = "h-9 w-full rounded-xl border border-line bg-card px-3 text-[13px] outline-none transition-colors focus:border-accent-400";

export default function Admin() {
  const [authed, setAuthed] = useState(!!session.admin());
  const [tab, setTab] = useState<Tab>("monitor");
  const p = usePlatform();
  const reloadPlatform = useReloadPlatform();
  if (!authed) return <Login onOk={() => { setAuthed(true); reloadPlatform(); }} />;
  const tabs: Tab[] = ["monitor", "settings", "token", "tiers", "agents", "users", "treasury", "audit", ...(p?.features?.launchFromX ? ["x" as Tab] : [])];
  return (
    <>
      <PageHead title="Admin" sub="Platform settings, service wallets and health. Every change is written to the audit log."
        actions={<PillBtn icon={RiLogoutBoxRLine} onClick={() => { session.setAdmin(null); setAuthed(false); reloadPlatform(); }}>Log out</PillBtn>} />
      <div className="cm-in thin-scroll -mx-3 mb-3 overflow-x-auto px-2.5">
        <PillTabs ariaLabel="Admin sections" value={tab} onChange={setTab} options={tabs.map((t) => ({ id: t, label: t === "x" ? "Launch from X" : t[0].toUpperCase() + t.slice(1) }))} />
      </div>
      {tab === "monitor" && <Monitor />}
      {tab === "settings" && <Settings />}
      {tab === "token" && <TokenTab />}
      {tab === "tiers" && <TiersTab />}
      {tab === "agents" && <AgentsTab />}
      {tab === "users" && <UsersTab />}
      {tab === "treasury" && <Treasury />}
      {tab === "audit" && <AuditTab />}
      {tab === "x" && <XTab />}
    </>
  );
}

function Login({ onOk }: { onOk: () => void }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function go(e: React.FormEvent) {
    e.preventDefault(); setErr(null); setBusy(true);
    try { const r = await api<{ token: string }>("/v1/admin/login", { body: { password: pw }, admin: true }); session.setAdmin(r.token); onOk(); }
    catch (x) { setErr((x as Error).message); }
    setBusy(false);
  }
  return (
    <div className="flex min-h-[60vh] items-center justify-center">
      <Card className="w-full max-w-[20.8rem] p-6.5 text-center">
        <span className="bg-brand mx-auto flex size-13 items-center justify-center rounded-2xl"><Mark size={27} white /></span>
        <h1 className="mt-4 text-[18px] font-semibold">Admin</h1>
        <p className="mt-1 text-[13px] text-text-tertiary">Password only. The session lives in this tab.</p>
        <form className="mt-5 flex flex-col gap-2.5 text-left" onSubmit={go}>
          <Input aria-label="Password" type="password" autoComplete="current-password" placeholder="Password" leadingIcon={RiShieldKeyholeLine} value={pw} onChange={setPw} />
          <ErrorLine e={err} />
          <Button type="submit" className="h-9 w-full" disabled={!pw || busy}>{busy ? "Checking…" : "Log in"}</Button>
        </form>
      </Card>
    </div>
  );
}

function T({ head, rows, right = [], dim = [] }: { head: string[]; rows: ReactNode[][]; right?: number[]; dim?: boolean[] }) {
  return (
    <div className="thin-scroll overflow-x-auto">
      <table className="w-full min-w-[32rem] border-separate border-spacing-0 text-left text-[13px]">
        <thead><tr className="text-[12px] text-text-tertiary">{head.map((h, i) => <th key={i} className={cx("h-9 bg-tile px-2.5 font-medium first:rounded-l-xl last:rounded-r-xl", right.includes(i) && "text-right")}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className={cx("cm-row", dim[i] && "opacity-55")} style={{ animationDelay: `${Math.min(i, 12) * 35}ms` }}>{r.map((c, j) => <td key={j} className={cx("border-b border-line px-2.5 py-1.5 align-top", right.includes(j) && "text-right tnum")}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}
const Loading = ({ e }: { e?: string | null }) => (e ? <ErrorLine e={e} /> : <div className="h-40 animate-pulse rounded-[1rem] bg-card" />);
const Chip = ({ ok, children }: { ok: boolean; children: ReactNode }) => <span className={cx("rounded-full px-2 py-0.5 text-[11px] font-semibold", ok ? "bg-pos-bg text-pos" : "bg-[#f7b23b]/15 text-[#b37400]")}>{children}</span>;

/* ---------------------------------------------------------------- monitor */
function Monitor() {
  const d = usePoll<any>(() => A("/v1/admin/monitor"), 30_000);
  const [busy, setBusy] = useState<string | null>(null);
  if (!d.data) return <Loading e={d.error} />;
  const m = d.data;
  const errs = m.errors.trades.length + m.errors.copies.length + m.errors.prizes.length + m.errors.economy.length;
  const ai = m.ai;
  const aiLabel: Record<string, string> = { ok: "working", no_credits: "no credits on the account", auth_error: "key rejected", down: "not responding", no_key: "no key", disabled: "switched off" };
  const usageCalls = m.usage.reduce((s: number, u: any) => s + u.calls, 0);
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard featured label="Low wallets" value={m.wallets.filter((w: any) => w.low).length} foot="Cluster" footValue={`${m.cluster} · ${m.execution}`} icon={RiPulseLine} />
        <KpiCard label="Helius credits today" value={m.rpc?.budget.credits ?? 0} foot="Daily budget" footValue={(m.rpc?.budget.dailyCredits ?? 0).toLocaleString("en-US")} icon={RiCpuLine} iconTone="ink" delay={60} />
        <KpiCard label="AI and API spend, 7d" value={m.spend7dUsd} decimals={2} prefix="$" foot="Calls" footValue={usageCalls.toLocaleString("en-US")} icon={RiMoneyDollarCircleLine} iconTone="violet" delay={120} />
        <KpiCard label="Errors, 24h" value={errs} foot="Trades / copies" footValue={`${m.errors.trades.length} / ${m.errors.copies.length}`} icon={RiErrorWarningLine} iconTone="violet" delay={180} />
      </div>
      <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <Card className="p-3 sm:p-5" delay={220}>
          <CardTitle>Service wallets</CardTitle>
          <div className="mt-3"><T right={[2]} head={["Role", "Address", "Balance", "Purpose"]} rows={m.wallets.map((w: any) => [
            w.role, <button className="font-mono text-accent-600" onClick={() => { void navigator.clipboard?.writeText(w.address); toast.success("Copied"); }}>{short(w.address)}</button>,
            <span className={w.low ? "text-neg" : ""}>{solL(w.lamports, 4)}{w.low ? " · LOW" : ""}</span>, <span className="text-text-tertiary">{w.purpose}</span>])} /></div>
          <p className="mt-2 text-[12px] text-text-tertiary">Low-balance alert below the threshold in Settings.</p>
        </Card>
        <Card className="p-5" delay={260}>
          <CardTitle right={<Button variant="secondary" leadingIcon={RiSendPlaneLine} disabled={busy === "alert"} onClick={async () => { setBusy("alert"); try { const t = await A("/v1/admin/jobs/test-alert", {}); toast.success(`Test alert: delivered=${t.delivered}`); } catch (e) { toast.error((e as Error).message); } setBusy(null); d.reload(); }}>Test alert</Button>}>RPC and credits</CardTitle>
          {m.rpc && <div className="mt-4 flex flex-col gap-4">
            <Meter label="Helius today" value={Math.min(100, m.rpc.budget.usedPct)} valueLabel={`${m.rpc.budget.credits.toLocaleString("en-US")} of ${m.rpc.budget.dailyCredits.toLocaleString("en-US")}`} tone={m.rpc.budget.exhausted ? "warning" : "accent"}
              description={m.rpc.budget.exhausted ? "Budget used up: RPC runs on free endpoints until 00:00 UTC." : `Alert at ${m.rpc.budget.alertPct}%. Budget in Settings > helius.`} />
          </div>}
          <ul className="mt-4 flex flex-col gap-1.5 text-[13px]">
            {(m.rpc?.chains ?? []).flatMap((c: any) => c.endpoints.map((e: any) => (
              <li key={c.name + e.label} className="flex items-center justify-between gap-2 rounded-xl bg-tile px-2.5 py-2"><span className="font-semibold">{c.name} · {e.label} <span className="font-normal text-text-tertiary">ok {e.ok} / fail {e.fails}</span></span>
                <Chip ok={!e.coolingSec && !e.methodsCooling.length}>{e.coolingSec ? `cooling ${e.coolingSec}s (${e.reason})` : e.methodsCooling.length ? `limited: ${e.methodsCooling.join(", ")}` : "ok"}</Chip></li>)))}
          </ul>
          {m.rpc && <p className="mt-3 text-[12px] text-text-tertiary">Launch analyses {m.rpc.launch.analyses} (cache: DB {m.rpc.launch.dbHits}, memory {m.rpc.launch.memHits}) · stored launches {m.rpc.cached.launchFacts}, funders {m.rpc.cached.fundedBy} · settled by cheap rules {m.rpc.candidates.savedExpensive}, needed on-chain data {m.rpc.candidates.expensive}</p>}
        </Card>
      </div>
      <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-2">
        <Card className="p-5">
          <CardTitle right={<Button variant="secondary" disabled={busy === "ai"} onClick={async () => { setBusy("ai"); try { await A("/v1/admin/ai/probe", {}); } finally { setBusy(null); d.reload(); } }}>{busy === "ai" ? "Checking…" : "Check AI now"}</Button>}>AI and API spend</CardTitle>
          <div className={cx("mt-3 rounded-2xl p-3 text-[13px]", ai.up ? "bg-tile" : "bg-[#f7b23b]/12")}>
            <b>AI: {ai.provider}</b> · {aiLabel[ai.state] ?? ai.state} · parse {ai.models?.parse} · checks {ai.models?.sensor}
            <div className="mt-1 text-[12px] text-text-tertiary">Calls since restart {ai.calls} · ${Number(ai.costUsd ?? 0).toFixed(4)} · this hour {ai.limits?.callsThisHour}/{ai.limits?.maxCallsPerHour} · today ${ai.limits?.spentTodayUsd} of ${ai.limits?.dailyBudgetUsd || "∞"}
              {!ai.up && <> · strategies use the built-in parser, AI checks veto until it is back{ai.nextProbeAt ? `, next check ${new Date(ai.nextProbeAt).toLocaleTimeString()}` : ""}</>}</div>
            {ai.lastError && <div className="mt-1 text-[12px] text-text-tertiary">Last error: {ai.lastError}</div>}
          </div>
          {m.x && <p className="mt-2 text-[12px] text-text-tertiary">X (twitterapi.io): {m.x.configured ? `${m.x.trackedHandles} tracked callers · ${m.x.requests} requests since restart · $${m.x.costUsd} · profile cache hits ${m.x.profileHits}/${m.x.profileHits + m.x.profileMisses}` : "not configured"}</p>}
          <div className="mt-3">{m.usage.length ? <T right={[2, 3, 4]} head={["Day", "Provider", "Calls", "Errors", "Est. $"]} rows={m.usage.map((u: any) => [u.day, u.provider, u.calls, u.errors, u.estUsd.toFixed(4)])} /> : <EmptyState title="No usage yet" />}</div>
          {m.rpc?.budget.byMethod.length > 0 && <div className="mt-3"><T right={[1, 2, 3]} head={["Helius method (today)", "Calls", "Errors", "Credits"]} rows={m.rpc.budget.byMethod.map((r: any) => [r.method, r.calls, r.errors, r.credits])} /></div>}
        </Card>
        <Card className="p-5">
          <CardTitle>Errors (24h) and alerts</CardTitle>
          <p className="mt-1 text-[12px] text-text-tertiary">Trades: {m.errors.trades.length} · copies: {m.errors.copies.length} · prizes: {m.errors.prizes.length} · economy: {m.errors.economy.length} · Telegram: {m.telegram ? "configured" : "not configured (alerts are kept here)"}</p>
          <ul className="thin-scroll mt-3 flex max-h-[26rem] flex-col gap-1 overflow-y-auto text-[13px]">
            {[...m.errors.trades.slice(0, 15).map((e: any) => `${agoShort(e.ts)} ago · ${e.name}: ${e.reason}`), ...m.errors.copies.slice(0, 10).map((e: any) => `${agoShort(e.ts)} ago · copy ${e.side} ${short(e.mint)}: ${e.error}`), ...m.errors.prizes.map((e: any) => `prize ${e.day}: ${e.note}`)].map((x, i) => <li key={"e" + i} className="rounded-xl bg-neg-bg px-2.5 py-1.5 text-neg">{x}</li>)}
            {m.alerts.map((a: any, i: number) => <li key={"a" + i} className="flex items-start justify-between gap-2 rounded-xl bg-tile px-2.5 py-1.5"><span><b>{a.level}</b> {a.message}</span><span className="shrink-0 text-[12px] text-text-tertiary">{agoShort(a.ts)} {a.delivered ? "· sent" : ""}</span></li>)}
            {!errs && !m.alerts.length && <EmptyState title="No errors and no alerts" />}
          </ul>
        </Card>
      </div>
    </>
  );
}

/* --------------------------------------------------------------- settings */
function useSettings() {
  const s = usePoll<any>(() => A("/v1/admin/settings"), 0);
  const reloadPlatform = useReloadPlatform();
  const save = async (patch: unknown) => {
    try { await A("/v1/admin/settings", patch, "PUT"); toast.success("Saved", { description: "Applied without redeploy. Written to the audit log." }); s.reload(); reloadPlatform(); }
    catch (e) { toast.error("Not saved", { description: (e as Error).message }); }
  };
  return { s, save };
}
// numbers ending in Bps are shown as %, *Lamports as SOL
const toView = (k: string, v: number) => (k.endsWith("Bps") ? v / 100 : k.endsWith("Lamports") ? v / 1e9 : v);
const fromView = (k: string, v: string) => (k.endsWith("Bps") ? Math.round(Number(v) * 100) : k.endsWith("Lamports") ? Math.round(Number(v) * 1e9) : Number(v));
const unit = (k: string) => (k.endsWith("Bps") ? "%" : k.endsWith("Lamports") ? "SOL" : k.endsWith("Minutes") ? "min" : k.endsWith("Hours") ? "h" : "");
const LABELS: Record<string, string> = {
  fees: "Creator fees split for new agents", profitShareBps: "Share of profit above the high-water mark (by coin mode)", platformSplit: "Platform share split",
  periods: "Periods", holders: "Holders mode (dust filter)", leaderboard: "Leaderboard thresholds", agents: "Agents", hiddenFeatures: "Hidden updates",
  forkRoyaltyBps: "Fork & royalties: share of the fork creator fees to the original author (taken from the bank share)", privateAgentFeeBps: "Private agents: fee on each trade (platform token buyback)", xLaunch: "Launch from X", ai: "AI (provider, models, limits)", network: "Network priority fees (micro-lamports per compute unit)", x: "X data (twitterapi.io)", copytrade: "Copy trading", alerts: "Alerts", apiCostUsd: "API cost per call (USD, for the spend estimate)",
  chainmindTrader: "$CHAINMIND trader: starts trading once its bank holds at least",
  proofOfMind: "Proof of Mind: decisions go onchain as one Merkle root per agent every",
  helius: "Helius credits: daily budget (hard stop, 0 = Helius off; RPC uses free endpoints first) and alert at % of it",
};
const sel = (v: string, onChange: (v: string) => void, opts: [string, string][]) => <select className={field} value={v} onChange={(e) => onChange(e.target.value)}>{opts.map(([a, b]) => <option key={a} value={a}>{b}</option>)}</select>;
function Field({ k, v, onChange }: { k: string; v: any; onChange: (v: any) => void }) {
  const lab = (x: ReactNode) => <span className="mb-1 block text-[12px] font-semibold text-text-secondary">{x}</span>;
  if (typeof v === "string" && (k === "launchFromX" || k === "forkRoyalties" || k === "privateAgents" || k === "chainmindTrader" || k === "proofOfMind" || k === "hiveMemory" || k === "selfLearning")) return <label>{lab(k)}{sel(v, onChange, [["off", "off"], ["admin", "visible to admin only"], ["on", "on"]])}</label>;
  if (k === "provider") return <label>{lab("AI provider")}{sel(v, onChange, [["env", "server default (AI_PROVIDER)"], ["proxy", "proxy (OpenAI-compatible)"], ["anthropic", "Anthropic"]])}</label>;
  if (v && typeof v === "object") return <JsonField k={k} v={v} onChange={onChange} />;
  if (typeof v === "boolean") return <label>{lab(k)}{sel(String(v), (x) => onChange(x === "true"), [["true", "yes"], ["false", "no"]])}</label>;
  if (typeof v === "number") return <label>{lab(<>{k} {unit(k) && <span className="font-normal text-text-tertiary">({unit(k)})</span>}</>)}<input className={field} type="number" step="any" value={toView(k, v)} onChange={(e) => onChange(fromView(k, e.target.value))} /></label>;
  return <label>{lab(k)}<input className={field} value={v} onChange={(e) => onChange(e.target.value)} /></label>;
}
function JsonField({ k, v, onChange }: { k: string; v: any; onChange: (v: any) => void }) {
  const [txt, setTxt] = useState(JSON.stringify(v, null, 1));
  const [bad, setBad] = useState(false);
  return (
    <label className="sm:col-span-2">
      <span className="mb-1 block text-[12px] font-semibold text-text-secondary">{k} <span className="font-normal text-text-tertiary">(JSON{k === "knownWallets" ? ': {"handle": ["wallet", ...]}' : ""})</span></span>
      <textarea className={cx(field, "h-auto py-2 font-mono", bad && "border-neg")} rows={3} value={txt} onChange={(e) => setTxt(e.target.value)} onBlur={() => { try { onChange(JSON.parse(txt || "{}")); setBad(false); } catch { setBad(true); } }} />
      {bad && <span className="text-[12px] text-neg">not valid JSON, not applied</span>}
    </label>
  );
}
function Settings() {
  const { s, save } = useSettings();
  const [draft, setDraft] = useState<any>(null);
  useEffect(() => { if (s.data) setDraft(structuredClone(s.data)); }, [s.data]);
  if (!draft) return <Loading e={s.error} />;
  const groups = Object.keys(draft).filter((k) => k !== "tiers" && k !== "platformTokenCa");
  const { tiers: _t, platformTokenCa: _c, ...patch } = draft;
  return (
    <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
      {groups.map((g, i) => (
        <Card key={g} className="p-5" delay={Math.min(i, 8) * 40}>
          <CardTitle>{LABELS[g] ?? g}</CardTitle>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {typeof draft[g] === "object" ? Object.entries(draft[g]).map(([k, v]) => <Field key={k} k={k} v={v} onChange={(nv) => setDraft({ ...draft, [g]: { ...draft[g], [k]: nv } })} />)
              : <Field k={g} v={draft[g]} onChange={(nv) => setDraft({ ...draft, [g]: nv })} />}
          </div>
          {g === "fees" && <p className="mt-2 text-[12px] text-text-tertiary">Applies to agents launched after the change (the split of a live coin is locked on pump.fun). The platform share here is the default; tiers override it.</p>}
          {g === "hiddenFeatures" && <p className="mt-2 text-[12px] text-text-tertiary">off: not visible anywhere · admin: only for you · on: everyone.</p>}
        </Card>
      ))}
      <div className="sticky bottom-3 xl:col-span-2"><PillBtn icon={RiSaveLine} variant="brand" onClick={() => void save(patch)}>Save settings</PillBtn></div>
    </div>
  );
}

function TokenTab() {
  const { s, save } = useSettings();
  const [ca, setCa] = useState("");
  const [probe, setProbe] = useState<any>(null);
  useEffect(() => { if (s.data) setCa(s.data.platformTokenCa); }, [s.data]);
  return (
    <Card className="max-w-[40rem] p-5">
      <CardTitle>$CHAINMIND contract address</CardTitle>
      <p className="mt-1 text-[13px] text-text-tertiary">Empty = beta mode: tiers are set by you in Users, no price and no buying. Paste a CA (pump.fun or any SPL token) to turn on price, built-in buying, balance checks and tiers right away.</p>
      <div className="mt-3 flex flex-col gap-2.5 sm:flex-row sm:items-end">
        <div className="flex-1"><Input label="Mint address" placeholder="paste the CA" value={ca} onChange={(v) => { setCa(v); setProbe(null); }} /></div>
        <Button variant="secondary" disabled={!ca.trim()} onClick={async () => { try { setProbe(await A("/v1/admin/token/probe", { ca: ca.trim() })); } catch (e) { setProbe({ error: (e as Error).message }); } }}>Check</Button>
      </div>
      {probe && (probe.ok ? <div className="mt-3 rounded-xl bg-pos-bg px-2.5 py-1.5 text-[13px] text-pos">Token found ({probe.tokenProgram?.startsWith("Tokenz") ? "Token-2022" : "SPL"}). Price: {probe.price?.usd != null ? `$${probe.price.usd.toPrecision(4)} via ${probe.price.source}` : "no price source yet"}.</div> : <ErrorLine className="mt-3" e={probe.error} />)}
      <div className="mt-3 flex gap-2"><Button onClick={() => void save({ platformTokenCa: ca.trim() })}>Save CA</Button><Button variant="secondary" onClick={() => { setCa(""); void save({ platformTokenCa: "" }); }}>Clear (back to beta)</Button></div>
      <p className="mt-3 text-[12px] text-text-tertiary">Current: {s.data?.platformTokenCa ? <span className="font-mono">{s.data.platformTokenCa}</span> : "beta mode"}</p>
    </Card>
  );
}

function TiersTab() {
  const { s, save } = useSettings();
  const [tiers, setTiers] = useState<any[] | null>(null);
  useEffect(() => { if (s.data) setTiers(structuredClone(s.data.tiers)); }, [s.data]);
  if (!tiers) return <Loading e={s.error} />;
  const set = (i: number, k: string, v: any) => setTiers(tiers.map((t, j) => (j === i ? { ...t, [k]: v } : t)));
  const num = (v: string) => (v === "" ? null : Number(v));
  const inp = (v: any, on: (x: string) => void, type = "number") => <input className={cx(field, "h-8 min-w-[5rem]")} type={type} step="any" value={v ?? ""} onChange={(e) => on(e.target.value)} />;
  return (
    <Card className="p-3 sm:p-5">
      <CardTitle>Tiers</CardTitle>
      <div className="mt-3"><T head={["id", "Name", "Min $", "Copy agents (empty = unlimited)", "Platform fee %", "Copy fee %", "Private agents", ""]} rows={tiers.map((t, i) => [
        inp(t.id, (v) => set(i, "id", v), "text"), inp(t.name, (v) => set(i, "name", v), "text"), inp(t.minUsd, (v) => set(i, "minUsd", Number(v))),
        inp(t.copyAgents, (v) => set(i, "copyAgents", num(v))), inp(t.platformFeeBps / 100, (v) => set(i, "platformFeeBps", Math.round(Number(v) * 100))),
        inp(t.copyFeeBps / 100, (v) => set(i, "copyFeeBps", Math.round(Number(v) * 100))), inp(t.privateAgents, (v) => set(i, "privateAgents", num(v))),
        i > 0 ? <button className="text-[12px] font-semibold text-neg hover:underline" onClick={() => setTiers(tiers.filter((_, j) => j !== i))}>remove</button> : null,
      ])} /></div>
      <div className="mt-3 flex gap-2">
        <Button variant="secondary" leadingIcon={RiAddLine} onClick={() => setTiers([...tiers, { id: `tier${tiers.length}`, name: "New", minUsd: (tiers.at(-1)?.minUsd ?? 0) * 10 || 100, copyAgents: null, platformFeeBps: 200, copyFeeBps: 0, privateAgents: null }])}>Add tier</Button>
        <Button onClick={() => void save({ tiers })}>Save tiers</Button>
      </div>
    </Card>
  );
}

function AgentsTab() {
  const d = usePoll<any>(() => A("/v1/admin/agents"), 0);
  const act = async (id: string, what: "pause" | "hide", v: boolean) => { try { await A(`/v1/admin/agents/${id}/${what}`, what === "pause" ? { paused: v } : { hidden: v }); d.reload(); } catch (e) { toast.error((e as Error).message); } };
  if (!d.data) return <Loading e={d.error} />;
  const list: any[] = d.data.agents ?? [];
  return (
    <Card className="p-3 sm:p-5">
      <CardTitle>Agents</CardTitle>
      <p className="mt-1 text-[12px] text-text-tertiary">Pause stops trading only. Nobody, including admin, can move agent funds.</p>
      <div className="mt-3">{list.length ? <T right={[3]} dim={list.map((a) => !!a.hidden)} head={["Agent", "Status", "Mode", "Platform fee", "Created", ""]} rows={list.map((a) => [
        <span className="flex items-center gap-2"><AgentPic agent={{ id: a.id, name: a.name, imageUrl: a.image_url }} size={24} /><Link className="font-semibold hover:text-accent-600" to={`/agent/${a.id}`}>{a.name}</Link><span className="text-text-tertiary">${a.ticker}</span>{a.error && <span className="block max-w-[20rem] truncate text-[12px] text-neg" title={a.error}>{a.error}</span>}</span>,
        <Chip ok={a.status === "live" && !a.admin_paused}>{a.status} / {a.run_state}</Chip>, a.mode, `${a.platform_fee_bps / 100}%`, `${agoShort(a.created_at)} ago`,
        <span className="flex justify-end gap-1.5">
          <button onClick={() => void act(a.id, "pause", !a.admin_paused)} className="inline-flex h-7 items-center gap-1.5 rounded-full border border-line px-2.5 text-[12px] font-semibold hover:bg-tile">{a.admin_paused ? <><RiPlayCircleLine className="size-3.5" />Resume</> : <><RiPauseCircleLine className="size-3.5" />Pause</>}</button>
          <button onClick={() => void act(a.id, "hide", !a.hidden)} className="inline-flex h-7 items-center gap-1.5 rounded-full border border-line px-2.5 text-[12px] font-semibold hover:bg-tile">{a.hidden ? <><RiEyeLine className="size-3.5" />Show</> : <><RiEyeOffLine className="size-3.5" />Hide</>}</button>
        </span>])} /> : <EmptyState title="No agents" />}</div>
    </Card>
  );
}

function UsersTab() {
  const d = usePoll<any>(() => A("/v1/admin/users"), 0);
  const s = usePoll<any>(() => A("/v1/admin/settings"), 0);
  const setTier = async (id: string, tier: string) => { try { await A(`/v1/admin/users/${id}/tier`, { tier: tier || null }); d.reload(); toast.success("Tier set"); } catch (e) { toast.error((e as Error).message); } };
  if (!d.data) return <Loading e={d.error} />;
  const list: any[] = d.data.users ?? [];
  return (
    <Card className="p-3 sm:p-5">
      <CardTitle>Users</CardTitle>
      <p className="mt-1 text-[12px] text-text-tertiary">{s.data?.platformTokenCa ? "Token mode: tiers come from balances; the beta tier is ignored." : "Beta mode: set the tier of each user here."}</p>
      <div className="mt-3">{list.length ? <T head={["Wallet", "X", "Wallets", "Copies", "Beta tier", "Joined"]} rows={list.map((u) => [
        <span className="font-mono">{short(u.wallet, 6)}</span>, u.x_handle ? `@${u.x_handle}` : "–", u.wallets, u.copies,
        <select className={cx(field, "h-8 w-36")} value={u.beta_tier ?? ""} onChange={(e) => void setTier(u.id, e.target.value)}><option value="">base</option>{s.data?.tiers.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>,
        `${agoShort(u.created_at)} ago`])} /> : <EmptyState title="No users yet" />}</div>
    </Card>
  );
}

function Treasury() {
  const d = usePoll<any>(() => A("/v1/admin/ledger"), 0);
  const [out, setOut] = useState<any>(null);
  const run = async (job: string) => { setOut({ running: job }); try { setOut(await A(`/v1/admin/jobs/${job}`, {})); } catch (e) { setOut({ error: (e as Error).message }); } d.reload(); };
  if (!d.data) return <Loading e={d.error} />;
  const L = d.data;
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <KpiCard featured label="Prize bucket" value={Number(L.buckets.prize) / 1e9} decimals={4} suffix="SOL" foot="Pays at" footValue="00:00 UTC" icon={RiMoneyDollarCircleLine} />
        <KpiCard label="$CHAINMIND burn bucket" value={Number(L.buckets.platformBurn) / 1e9} decimals={4} suffix="SOL" foot="Treasury" footValue={short(L.treasury)} icon={RiMoneyDollarCircleLine} iconTone="ink" delay={60} />
        <Card className="flex flex-col justify-between p-4 sm:p-5" delay={120}>
          <div className="text-[14px] font-medium text-text-tertiary">Run a job now</div>
          <div className="mt-3 flex flex-wrap gap-1.5">{["economy", "snapshot", "prize", "platform-burn"].map((j) => <button key={j} onClick={() => void run(j)} className="h-8 rounded-full border border-line px-3 text-[12px] font-semibold hover:bg-tile">{j}</button>)}</div>
        </Card>
      </div>
      {out && <pre className="thin-scroll mt-3 max-h-64 overflow-auto rounded-2xl bg-card p-3 text-[12px] shadow-card">{JSON.stringify(out, null, 2)}</pre>}
      <Card className="mt-3 p-3 sm:p-5">
        <CardTitle>Ledger</CardTitle>
        <div className="mt-3">{L.entries?.length ? <T right={[3]} head={["When", "Kind", "Bucket", "SOL", "Note"]} rows={L.entries.map((e: any) => [`${agoShort(e.ts)} ago`, e.kind, e.bucket, <span className={e.lamports >= 0 ? "text-pos" : "text-neg"}>{solL(e.lamports, 6)}</span>, <span className="text-text-tertiary">{e.note}</span>])} /> : <EmptyState title="No entries yet" />}</div>
      </Card>
    </>
  );
}

function AuditTab() {
  const d = usePoll<any>(() => A("/v1/admin/audit"), 0);
  if (!d.data) return <Loading e={d.error} />;
  return (
    <Card className="p-3 sm:p-5">
      <CardTitle>Admin actions</CardTitle>
      <div className="mt-3">{d.data.entries?.length ? <T head={["When", "Who", "Action", "Details"]} rows={d.data.entries.map((e: any) => [new Date(e.ts).toISOString().replace("T", " ").slice(0, 19), e.actor, e.action, <span className="font-mono text-[12px] break-all">{JSON.stringify(e.details).slice(0, 200)}</span>])} /> : <EmptyState title="No actions yet" />}</div>
    </Card>
  );
}

// Launch from X (hidden update): adapter status, prices, mentions and replies; stub test tools.
function XTab() {
  const d = usePoll<any>(() => A("/v1/admin/x"), 10_000);
  const [m, setM] = useState({ authorId: "1001", authorHandle: "tester", text: "@chainmind $TEST snipe new pump.fun coins where top 10 hold less than 30%, 0.1 SOL per trade, take profit 2x" });
  const [l, setL] = useState({ wallet: "", xId: "1001", xHandle: "tester" });
  const [out, setOut] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (p: string, b: unknown) => { setErr(null); setOut(null); try { setOut(await A(p, b)); d.reload(); } catch (e) { setErr((e as Error).message); } };
  if (!d.data) return <Loading e={d.error} />;
  const x = d.data;
  const inp = (label: string, v: string, on: (s: string) => void) => <label><span className="mb-1 block text-[12px] font-semibold text-text-secondary">{label}</span><input className={field} value={v} onChange={(e) => on(e.target.value)} /></label>;
  return (
    <div className="flex flex-col gap-3">
      <Card className="p-5">
        <CardTitle>Launch from X</CardTitle>
        <div className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[13px]">
          <span className="text-text-tertiary">Adapter</span><b>{x.adapter === "official" ? "official X API" : "stub (no X keys yet: replies are stored, not posted)"}</b>
          <span className="text-text-tertiary">Keys</span><b>read mentions: {x.official.read ? "yes" : "no"} · reply: {x.official.reply ? "yes" : "no"}</b>
          <span className="text-text-tertiary">X API prices</span><b>read own mentions ${x.prices.ownedReadPerPost}/post · summoned reply ${x.prices.summonedReply} · post with a link ${x.prices.postWithUrl}</b>
          <span className="text-text-tertiary">Reply with link</span><b>{String(x.settings.replyWithLink)} (change in settings)</b>
        </div>
      </Card>
      {x.adapter === "stub" && (
        <Card className="p-5">
          <CardTitle>Test tools (stub only)</CardTitle>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">{inp("Author X id", m.authorId, (v) => setM({ ...m, authorId: v }))}{inp("Author handle", m.authorHandle, (v) => setM({ ...m, authorHandle: v }))}</div>
          <label className="mt-3 block"><span className="mb-1 block text-[12px] font-semibold text-text-secondary">Tweet text</span><textarea className={cx(field, "h-auto py-2")} rows={2} value={m.text} onChange={(e) => setM({ ...m, text: e.target.value })} /></label>
          <div className="mt-2"><Button onClick={() => void run("/v1/admin/x/mention", m)}>Send test mention</Button></div>
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">{inp("User login wallet", l.wallet, (v) => setL({ ...l, wallet: v }))}{inp("X id", l.xId, (v) => setL({ ...l, xId: v }))}{inp("X handle", l.xHandle, (v) => setL({ ...l, xHandle: v }))}</div>
          <div className="mt-2"><Button variant="secondary" onClick={() => void run("/v1/admin/x/link", l)}>Link test X account to user</Button></div>
          <ErrorLine className="mt-3" e={err} />{out && <pre className="mt-3 max-h-64 overflow-auto rounded-2xl bg-tile p-3 text-[12px]">{JSON.stringify(out, null, 2)}</pre>}
        </Card>
      )}
      <Card className="p-3 sm:p-5">
        <CardTitle>Mentions ({x.mentions.length})</CardTitle>
        <div className="mt-3">{x.mentions.length ? <T head={["Author", "Tweet", "Status", "Reply", "When"]} rows={x.mentions.map((r: any) => [`@${r.author_handle}`, <span className="text-[12px]">{r.text}</span>,
          <span>{r.status}{r.agent_id && <> · <Link className="text-accent-600" to={`/agent/${r.agent_id}`}>agent</Link></>}{r.note && <span className="block text-[12px] text-text-tertiary">{r.note}</span>}</span>,
          <span className="text-[12px]">{r.reply_text ?? "–"}{r.reply_error && <span className="block text-neg">{r.reply_error}</span>}{r.reply_cost_usd != null && <span className="block text-text-tertiary">{r.reply_mode} · ${r.reply_cost_usd}</span>}</span>, `${agoShort(r.received_at)} ago`])} /> : <EmptyState title="No mentions yet" />}</div>
      </Card>
    </div>
  );
}
