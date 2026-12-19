// Agent page: rules (with the onchain record and verification), bank, PnL, positions, decision log,
// buybacks / payouts, buy the coin, copy trade, top up the bank, share link; hidden updates
// (fork tree, private agent, launch from X) only when visible; failed launch can be finished.
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  RiArrowLeftSLine, RiShareForwardLine, RiFileCopyLine, RiShoppingBag3Line, RiShieldCheckLine, RiWallet3Line, RiGitForkLine,
  RiLineChartLine, RiFireLine, RiStackLine, RiExternalLinkLine, RiCheckLine, RiSearchEyeLine, RiCloseCircleLine, RiPulseLine, RiStopCircleLine, RiCoinsLine, RiFingerprintLine,
} from "@remixicon/react";
import { AreaChartCard } from "@/components/application/charts/area-chart-card";
import { TaskList } from "@/components/application/task-list/task-list";
import { AgentProgress } from "@/components/application/agent-progress/agent-progress";
import { Modal, ModalHeader, ModalBody, ModalFooter } from "@/components/base/modal/modal";
import { Button } from "@/components/base/buttons/button";
import { NumberField } from "@/components/base/number-field/number-field";
import { toast } from "@/components/base/toast/toast";
import { api, addrUrl, txUrl, toLamports } from "../lib/api";
import { useAuth } from "../lib/auth";
import { usePlatform, useLinks } from "../lib/platform";
import { AgentAvatar } from "@/components/application/agent-avatar/agent-avatar";
import { SOL, avatarFor, agoShort, fmt, pct, short, solL, toSol, usePoll } from "../data";
import { Card, CardTitle, Delta, EmptyState, ErrorLine, Hint, LiveDot, SideChip, TokenIcon, VerifiedBadge } from "../ui/brand";
import { KpiCard } from "../ui/charts";
import { PillTabs } from "../ui/controls";
import { PillBtn } from "../ui/Shell";
import { WalletPick, useWallets } from "../ui/wallets";
import { cx } from "@/utils/cx";
import { ProofOfMindCard, DecisionProof } from "./ProofOfMind";
import { SelfLearningCard } from "./SelfLearning";

type Panel = "buy" | "copy" | "fund" | null;
const NOT_CLAIMED = "11111111111111111111111111111111";
const DAY = 86_400_000;
const dayKey = (ts: number) => Math.floor(ts / DAY) * DAY;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const compact = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toFixed(0));

export default function Agent({ agentId }: { agentId?: string } = {}) {
  const params = useParams();
  const id = agentId ?? params.id ?? "";
  const [qs, setQs] = useSearchParams();
  const { me, login } = useAuth();
  const links = useLinks();
  const a = usePoll<any>(() => api(`/v1/agents/${id}`), 15_000, [id]);
  const dec = usePoll<any>(() => api(`/v1/agents/${id}/decisions?limit=60`), 10_000, [id]);
  const pos = usePoll<any>(() => api(`/v1/agents/${id}/positions`), 15_000, [id]);
  const eco = usePoll<any>(() => api(`/v1/agents/${id}/economy`), 30_000, [id]);
  const day = usePoll<any>(() => api("/v1/leaderboard?tab=day"), 30_000);
  // live execution: the bank balance and high-water mark are read from the chain
  const liveOn = !!a.data && ["live", "paused", "stopped"].includes(a.data.status) && a.data.stats?.paperBankLamports == null && a.data.mode !== "private" && !!a.data.onchain?.agent;
  const live = usePoll<any>(() => (liveOn ? api(`/v1/agents/${id}/onchain`) : Promise.resolve(null)), 30_000, [id, liveOn]);
  // private agent: the bank is the SOL of the portfolio wallet it trades (owner only)
  const privOn = !!a.data?.private?.wallet?.id && !!me;
  const privWallets = usePoll<any>(() => (privOn ? api("/v1/portfolio") : Promise.resolve(null)), 30_000, [id, privOn]);
  const [panel, setPanel] = useState<Panel>((qs.get("panel") as Panel) ?? null);
  const [verify, setVerify] = useState(false);
  const [logTab, setLogTab] = useState<"all" | "buy" | "sell" | "skip">("all");
  const plat = usePlatform();
  const [proofId, setProofId] = useState<number | null>(null);

  const ag = a.data;
  const positions: any[] = pos.data?.positions ?? [];
  const open = positions.filter((p) => p.status === "open");
  const closed = positions.filter((p) => p.status === "closed");
  const events: any[] = eco.data?.events ?? [];
  // a filtered tab asks the server for that action (skips flood the latest 60, buys and sells would look empty)
  const decTab = usePoll<any>(() => (logTab === "all" ? Promise.resolve(null) : api(`/v1/agents/${id}/decisions?limit=60&action=${logTab}`)), 10_000, [id, logTab]);
  const decisions: any[] = logTab === "all" ? dec.data?.decisions ?? [] : (decTab.data?.decisions ?? []).filter((d: any) => d.action === logTab);
  const row = day.data?.rows?.find((r: any) => r.id === id);

  const series = useMemo(() => {
    const days = Array.from({ length: 14 }, (_, i) => dayKey(Date.now()) - (13 - i) * DAY);
    const pnl = new Map<number, number>(), bb = new Map<number, number>();
    for (const p of closed) if (p.closed_at && p.exit_lamports != null) pnl.set(dayKey(p.closed_at), (pnl.get(dayKey(p.closed_at)) ?? 0) + (p.exit_lamports - p.cost_lamports));
    for (const e of events) if (["buyback", "prize_buyback", "holders_payout"].includes(e.kind)) bb.set(dayKey(e.ts), (bb.get(dayKey(e.ts)) ?? 0) + Number(e.lamports));
    return days.map((d) => { const dt = new Date(d); return { label: `${MON[dt.getUTCMonth()]} ${dt.getUTCDate()}`, pnl: +(toSol(pnl.get(d) ?? 0)).toFixed(4), buyback: +(toSol(bb.get(d) ?? 0)).toFixed(4) }; });
  }, [closed.length, events.length]); // eslint-disable-line react-hooks/exhaustive-deps

  if (a.error && !ag) return <div className="py-24 text-center text-text-tertiary">{a.error === "agent not found" ? "Agent not found." : a.error} <Link className="font-semibold text-accent-600" to="/">Back to agents</Link></div>;
  if (!ag) return <div className="flex min-h-[40vh] items-center justify-center"><span className="size-6 animate-spin rounded-full border-2 border-accent-200 border-t-accent-600" aria-label="Loading" /></div>;

  const isPrivate = ag.mode === "private";
  const off = ag.official ?? null; // the official $CHAINMIND trader (hidden update)
  const share = off ? `${location.origin}/trader` : `${location.origin}/agent/${ag.id}`;
  const privWallet = isPrivate ? (privWallets.data?.wallets ?? []).find((w: any) => w.id === ag.private?.wallet?.id) : null;
  const bankL = ag.stats.paperBankLamports != null ? ag.stats.paperBankLamports : isPrivate ? privWallet?.solLamports ?? null : live.data?.balances?.bankTradable ?? null;
  const todayPnl = closed.filter((p) => p.closed_at && p.exit_lamports != null && dayKey(p.closed_at) === dayKey(Date.now())).reduce((s, p) => s + (p.exit_lamports - p.cost_lamports), 0);
  const hwm = ag.economics?.paper?.highWaterMarkLamports ?? live.data?.counters?.highWaterMark ?? null;
  const wins = closed.filter((p) => (p.exit_lamports ?? 0) > p.cost_lamports).length;
  const bought = events.filter((e) => e.kind === "buyback" || e.kind === "prize_buyback").reduce((s, e) => s + Number(e.lamports), 0);
  const paid = events.filter((e) => e.kind === "holders_payout").reduce((s, e) => s + Number(e.lamports), 0);
  const burned = events.filter((e) => e.kind === "burn").reduce((s, e) => s + Number(e.tokens ?? 0), 0) / 1e6;
  const chartEmpty = series.every((d) => d.pnl === 0 && d.buyback === 0);
  const split = ag.economics.feeSplit;
  const canAct = ag.status === "live" && !isPrivate;
  const pomOn = !!plat?.features?.proofOfMind && !!ag.onchain.agent; // hidden update "Proof of Mind"
  const copyLink = () => { void navigator.clipboard?.writeText(share); toast.success("Link copied", { description: share }); };

  return (
    <>
      <Link to="/" className="cm-in mb-3 inline-flex items-center gap-1 rounded-full py-1 pr-2.5 text-[13px] font-semibold text-text-secondary hover:text-text-primary"><RiArrowLeftSLine className="size-4" />All agents</Link>

      {qs.get("launched") && (
        <div className="cm-in mb-3 flex flex-wrap items-center gap-2 rounded-2xl bg-pos-bg px-4 py-3 text-[13px] text-pos">
          <RiCheckLine className="size-4" /><b>Agent launched. Rules are onchain.</b>
          {isPrivate ? <span>It trades your wallet now.</span> : <><span>Share it:</span><button onClick={copyLink} className="font-mono underline">{share}</button></>}
          <button className="ml-auto text-[12px] font-semibold underline" onClick={() => { qs.delete("launched"); qs.delete("fundErr"); setQs(qs, { replace: true }); }}>Dismiss</button>
        </div>
      )}
      {qs.get("fundErr") && <ErrorLine className="mb-3" e="The starting bank transfer did not go through. Top up the bank below." />}

      {/* header */}
      <Card className="relative overflow-hidden p-4 sm:p-5" delay={0}>
        <span aria-hidden className="pointer-events-none absolute -top-24 right-[-4.8rem] size-[17.6rem] rounded-full bg-accent-200/50 blur-3xl dark:bg-accent-900/40" />
        <div className="relative flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex items-center gap-3 sm:gap-4">
            <span className="flex size-13 shrink-0 items-center justify-center overflow-hidden rounded-[1rem] bg-accent-100 sm:size-[4.4rem] sm:rounded-[1.4rem] dark:bg-accent-950">
              {ag.imageUrl ? <img src={ag.imageUrl} alt="" className="size-full object-cover" /> : <AgentAvatar config={avatarFor(ag.id)} size={83} label={ag.name} />}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.015em] sm:text-[22px]">{ag.name}</h1>
                <span className="text-[16px] font-semibold text-text-tertiary">${ag.ticker}</span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <StatusChip ag={ag} />
                {off && <span className="bg-brand-btn inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[12px] font-semibold text-white"><RiFireLine className="size-3.5" />Official · $CHAINMIND trader</span>}
                {!isPrivate && !off && <span className={cx("inline-flex h-6 items-center rounded-full px-2.5 text-[12px] font-semibold", ag.mode === "burn" ? "bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-300" : "bg-ink text-ink-text")}>{ag.mode === "burn" ? "Profit buys back & burns $" + ag.ticker : "Profit pays holders hourly"}</span>}
                {isPrivate && <span className="inline-flex h-6 items-center rounded-full bg-ink px-2.5 text-[12px] font-semibold text-ink-text">Private agent</span>}
                {ag.onchain.links?.agent
                  ? <a href={ag.onchain.links.agent} target="_blank" rel="noreferrer" title="Agent account with the rules, in the explorer" className="inline-flex h-6 items-center gap-1.5 rounded-full border border-line px-2.5 text-[12px] font-semibold hover:border-accent-300 hover:text-accent-700"><RiShieldCheckLine className="size-3.5 text-accent-600" />Rules onchain<RiExternalLinkLine className="size-3" /></a>
                  : <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-line px-2.5 text-[12px] font-semibold text-text-tertiary"><RiShieldCheckLine className="size-3.5" />Rules go onchain at launch</span>}
                <VerifiedBadge href={links.verified} />
              </div>
              <div className="mt-1.5 text-[13px] text-text-tertiary">
                {off ? <>by Chainmind · funded by $CHAINMIND creator fees</> : ag.creatorWallet === NOT_CLAIMED ? "not claimed yet" : <>by <a href={addrUrl(ag.creatorWallet)} target="_blank" rel="noreferrer" className="font-semibold text-text-secondary tnum hover:text-accent-600">{short(ag.creatorWallet)}</a></>}
                {ag.launchedAt && <> · launched {agoShort(ag.launchedAt)} ago</>}
                {!isPrivate && <> · {eco.data?.copiers ?? 0} copiers</>}
                {ag.fork?.parentId && <> · fork of <ParentLink id={ag.fork.parentId} /></>}
                {ag.x && <> · from <a className="text-accent-600 hover:underline" href={ag.x.tweetUrl ?? undefined} target="_blank" rel="noreferrer">@{ag.x.authorHandle}'s post</a></>}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!isPrivate && (
              <Hint label="Copy share link">
                <button aria-label="Share" onClick={copyLink} className="flex size-9 items-center justify-center rounded-full border border-line bg-card hover:bg-tile-hover"><RiShareForwardLine className="size-4" /></button>
              </Hint>
            )}
            {canAct && (me ? <>
              <PillBtn icon={RiWallet3Line} onClick={() => setPanel("fund")}>Top up bank</PillBtn>
              {ag.fork && ag.onchain.mint && <PillBtn icon={RiGitForkLine} to={`/create?fork=${ag.id}`}>Fork</PillBtn>}
              <PillBtn icon={RiFileCopyLine} variant="ink" onClick={() => setPanel("copy")}>Copy trades</PillBtn>
              {ag.onchain.mint && <PillBtn icon={RiShoppingBag3Line} variant="brand" onClick={() => setPanel("buy")}>Buy ${ag.ticker}</PillBtn>}
            </> : <PillBtn icon={RiShoppingBag3Line} variant="brand" onClick={() => void login()}>Sign in to buy or copy</PillBtn>)}
            {ag.status === "live" && ag.private && <StopButton agent={ag} onDone={() => { a.reload(); pos.reload(); dec.reload(); privWallets.reload(); }} />}
          </div>
        </div>
      </Card>

      {ag.private && (
        <div className="cm-in mt-3 rounded-2xl bg-card px-4 py-3 text-[13px] shadow-card">
          Trades your wallet <a className="font-mono text-accent-600" href={addrUrl(ag.private.wallet?.address)} target="_blank" rel="noreferrer">{short(ag.private.wallet?.address)}</a> ({ag.private.wallet?.label}). Only you see this agent.{" "}
          {ag.status === "stopped" ? <b>Stopped {agoShort(ag.private.stoppedAt)} ago. The rules stay onchain unchanged; create a new agent to trade differently.</b> : "Stop it any time: funds stay in the wallet."}
        </div>
      )}
      {off && <OfficialStrip off={off} bankL={bankL} runState={ag.runState} />}
      {ag.x && ag.status === "draft" && <XDraft agent={ag} onDone={a.reload} />}
      {ag.status === "failed" && !isPrivate && <FailedLaunch agent={ag} onDone={a.reload} />}

      {/* kpis */}
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard featured label="Bank" value={toSol(bankL)} decimals={toSol(bankL) < 1 ? 4 : 2} suffix="SOL" foot={isPrivate ? "Trades" : "High-water mark"} footValue={isPrivate ? "your wallet" : hwm != null ? solL(hwm, 3) : "–"} icon={RiWallet3Line} delay={60}
          onClick={() => { const u = isPrivate ? (ag.private?.wallet?.address ? addrUrl(ag.private.wallet.address) : null) : ag.onchain.links?.bank; if (u) window.open(u, "_blank"); }} />
        {isPrivate
          ? <KpiCard label="PnL today" value={toSol(todayPnl)} decimals={4} suffix="SOL" foot="Leaderboard" footValue="private, not listed" icon={RiLineChartLine} iconTone="ink" delay={110} />
          : <KpiCard label="PnL today" value={row ? toSol(row.pnlLamports) : off ? toSol(todayPnl) : 0} decimals={off && !row ? 4 : 3} suffix="SOL" delta={row ? row.pnlPct : undefined} foot={off ? "Daily prize" : "Rank today"} footValue={off ? "official, not in the race" : row?.rank ? `#${row.rank}` : row?.reason ?? "not ranked"} icon={RiLineChartLine} iconTone="ink" delay={110} />}
        <KpiCard label="Trades closed" value={ag.stats.closedTrades ?? 0} foot="Win rate" footValue={closed.length ? `${Math.round((wins / closed.length) * 100)}%` : "–"} icon={RiStackLine} iconTone="violet" delay={160} />
        {isPrivate
          ? <KpiCard label="Realized PnL" value={toSol(ag.stats.realizedPnlLamports ?? 0)} decimals={4} suffix="SOL" foot="Open positions" footValue={String(open.length)} icon={RiCoinsLine} iconTone="violet" delay={210} />
          : ag.mode === "holders"
          ? <KpiCard label="Paid to holders" value={toSol(paid)} decimals={3} suffix="SOL" foot="Realized PnL" footValue={solL(ag.stats.realizedPnlLamports, 3)} icon={RiCoinsLine} iconTone="violet" delay={210} />
          : <KpiCard label="Bought back" value={toSol(bought)} decimals={3} suffix="SOL" foot="Coins burned" footValue={burned ? `${compact(burned)} $${ag.ticker}` : "0"} icon={RiFireLine} iconTone="violet" delay={210} />}
      </div>

      {/* bank chart + rules */}
      <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,2.25fr)_minmax(0,1fr)]">
        <div className="cm-in [&>*]:h-full [&>*]:min-h-[22.4rem]" style={{ animationDelay: "240ms" }}>
          {chartEmpty ? (
            <Card className="flex flex-col p-5">
              <CardTitle>Realized PnL, SOL</CardTitle>
              <div className="mt-4 flex flex-1 items-center justify-center rounded-2xl border border-dashed border-line"><EmptyState icon={RiLineChartLine} title="No closed trades yet">Daily realized PnL and {ag.mode === "holders" ? "payouts" : "buybacks"} for the last 14 days show up here once the agent closes trades.</EmptyState></div>
            </Card>
          ) : (
            <AreaChartCard
              className="rounded-[1rem] bg-card p-5 shadow-card"
              title="Realized PnL, SOL"
              variant="overlap"
              shape="curved"
              series={[{ key: "pnl", label: "PnL", color: "#8526e9", activeColor: "#6902bf" }, { key: "buyback", label: ag.mode === "holders" ? "Paid out" : "Bought back", color: "#ceb8ff", activeColor: "#a965f2" }]}
              data={series as any}
              headline={+series.reduce((s, d) => s + d.pnl, 0).toFixed(3)}
              delta={row ? row.pnlPct / 100 : 0}
              range="Last 14 days"
              format={(n) => `${n.toFixed(3)} SOL`}
            />
          )}
        </div>
        <Card className="flex flex-col p-5" delay={280}>
          <CardTitle right={ag.onchain.agent && <button onClick={() => setVerify(true)} className="inline-flex h-8 items-center gap-1.5 rounded-full bg-tile px-3 text-[13px] font-semibold hover:bg-tile-hover"><RiShieldCheckLine className="size-3.5 text-accent-600" />Verify</button>}>Rules</CardTitle>
          <p className="mt-1 text-[13px] text-text-tertiary">{ag.learning
            ? ag.learning.version > 1 ? <>Version {ag.learning.version}, tuned by the trader itself inside the ranges written onchain at launch. <a className="font-semibold text-accent-600 hover:underline" href="#self-learning">See every version</a></> : "Written onchain at launch with self-learning ranges. Only the trader itself tunes them, inside those ranges."
            : ag.onchain.agent ? "Written onchain at launch. Nobody can change them." : "Go onchain at launch and never change after that."}</p>
          <ol className="mt-3 flex flex-col gap-1.5">
            {(ag.learning?.understood ?? ag.understood).map((r: string, i: number) => (
              <li key={i} className="cm-row flex items-start gap-2.5 rounded-xl bg-tile px-2.5 py-2 text-[13px]" style={{ animationDelay: `${320 + i * 50}ms` }}>
                <span className="mt-px flex size-4 shrink-0 items-center justify-center rounded-full bg-card text-[11px] font-bold text-accent-700 tnum">{i + 1}</span>{r}
              </li>
            ))}
          </ol>
          <blockquote className="mt-3 rounded-xl border border-dashed border-accent-300 px-2.5 py-2 text-[13px] text-text-secondary italic">“{ag.strategy}”</blockquote>
          <div className="mt-auto grid grid-cols-2 gap-1.5 pt-3 text-[12px]">
            <span className="text-text-tertiary">Rules hash</span><span className="text-right font-mono tnum" title={ag.onchain.rulesHash}>{ag.onchain.rulesHash.slice(0, 12)}…</span>
            <span className="text-text-tertiary">Agent account</span>
            {ag.onchain.agent ? <a className="inline-flex items-center justify-end gap-1 font-mono text-accent-600 hover:underline" href={ag.onchain.links?.agent} target="_blank" rel="noreferrer">{short(ag.onchain.agent)}<RiExternalLinkLine className="size-3" /></a> : <span className="text-right text-text-tertiary">at launch</span>}
            {ag.onchain.links && <>
              <span className="text-text-tertiary">Launch</span>
              <span className="flex justify-end gap-2">
                {ag.onchain.links.createTx && <a className="text-accent-600 hover:underline" href={ag.onchain.links.createTx} target="_blank" rel="noreferrer">rules tx</a>}
                {ag.onchain.links.coinTx && <a className="text-accent-600 hover:underline" href={ag.onchain.links.coinTx} target="_blank" rel="noreferrer">coin tx</a>}
                {ag.onchain.links.feeSharingTx && <a className="text-accent-600 hover:underline" href={ag.onchain.links.feeSharingTx} target="_blank" rel="noreferrer">fee split tx</a>}
              </span>
            </>}
            <span className="text-text-tertiary">Program</span><a className="inline-flex items-center justify-end gap-1 font-mono text-accent-600 hover:underline" href={links.programUrl} target="_blank" rel="noreferrer">{short(links.programId)}<RiExternalLinkLine className="size-3" /></a>
          </div>
        </Card>
      </div>

      {/* live reasoning + decisions */}
      <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
        <Card className="p-5" delay={320}>
          <CardTitle right={ag.status === "live" && <span className="flex items-center gap-1.5 text-[13px] text-text-tertiary"><LiveDot />{ag.runState === "waiting_funds" ? "Waiting for funds" : "Thinking"}</span>}>Latest decision</CardTitle>
          <div className="mt-3"><LiveReasoning d={dec.data?.decisions?.[0]} /></div>
        </Card>
        <Card className="p-5" delay={360}>
          <div id="decisions" className="scroll-mt-28" />
          <CardTitle right={<PillTabs size="sm" ariaLabel="Decision filter" value={logTab} onChange={setLogTab} options={[{ id: "all", label: "All" }, { id: "buy", label: "Buys" }, { id: "sell", label: "Sells" }, { id: "skip", label: "Skips" }]} />}>Decision log</CardTitle>
          <ul className="thin-scroll mt-2.5 max-h-[17.6rem] overflow-y-auto pr-1">
            {decisions.map((d, i) => (
              <li key={d.id} className="cm-row flex items-center gap-2.5 border-b border-line py-2.5 last:border-0" style={{ animationDelay: `${Math.min(i, 10) * 40}ms` }}>
                <TokenIcon sym={d.symbol} mint={d.mint} size={29} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[13px]"><SideChip side={["buy", "sell", "skip"].includes(d.action) ? d.action : "skip"} /><b>{d.symbol ? `$${d.symbol}` : d.mint ? short(d.mint) : d.action}</b>
                    {d.details?.lamports && <span className="text-text-tertiary tnum">{fmt(toSol(d.details.lamports), 3)} SOL</span>}</div>
                  <div className="mt-0.5 truncate text-[12px] text-text-tertiary" title={d.reason}>{d.reason}</div>
                </div>
                <div className="text-right">
                  {d.details?.out && d.details?.cost && <div className={cx("text-[13px] font-semibold tnum", Number(d.details.out) >= Number(d.details.cost) ? "text-pos" : "text-neg")}>{pct((Number(d.details.out) / Number(d.details.cost) - 1) * 100)}</div>}
                  <div className="text-[11px] text-text-tertiary">{agoShort(d.ts)} ago</div>
                </div>
                {pomOn && <Hint label="Proof of this decision"><button aria-label="Proof of this decision" onClick={() => setProofId(d.id)} className="flex size-6.5 items-center justify-center rounded-full text-text-tertiary hover:bg-tile hover:text-accent-600"><RiFingerprintLine className="size-3.5" /></button></Hint>}
                {d.tx && <Hint label="View transaction"><a aria-label="View transaction" href={txUrl(d.tx)} target="_blank" rel="noreferrer" className="flex size-6.5 items-center justify-center rounded-full text-text-tertiary hover:bg-tile hover:text-accent-600"><RiExternalLinkLine className="size-3.5" /></a></Hint>}
              </li>
            ))}
            {(logTab === "all" ? dec.data : decTab.data) && decisions.length === 0 && <li className="py-8 text-center text-[13px] text-text-tertiary">{logTab === "all" ? "No decisions yet. Every buy, sell and skip lands here with the reason." : "No decisions of this type yet."}</li>}
          </ul>
        </Card>
      </div>

      {ag.learning && ag.status !== "draft" && <SelfLearningCard id={ag.id} />}
      {pomOn && <ProofOfMindCard id={ag.id} cluster={plat?.cluster ?? "mainnet-beta"} />}
      <DecisionProof id={proofId} onClose={() => setProofId(null)} />
      {ag.fork && ag.status !== "draft" && !isPrivate && <ForkTree id={ag.id} />}

      {/* positions + economy */}
      <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <Card className="p-5" delay={400}>
          <CardTitle right={<span className="rounded-full bg-tile px-2.5 py-1.5 text-[12px] font-semibold">{open.length} open</span>}>Open positions</CardTitle>
          {open.length ? (
            <div className="thin-scroll mt-3 overflow-x-auto">
              <table className="w-full min-w-[25.6rem] border-separate border-spacing-0 text-left text-[13px]">
                <thead><tr className="text-[12px] text-text-tertiary">{["Token", "Cost", "Entry $", "Last $", "PnL", "Opened"].map((h, i) => <th key={h} className={cx("h-9 bg-tile px-2.5 font-medium first:rounded-l-xl last:rounded-r-xl", i > 0 && "text-right")}>{h}</th>)}</tr></thead>
                <tbody>
                  {open.map((p) => {
                    const ch = p.entry_price_usd && p.last_price_usd != null ? (p.last_price_usd / p.entry_price_usd - 1) * 100 : null;
                    return (
                      <tr key={p.id}>
                        <td className="border-b border-line px-2.5 py-1.5"><span className="flex items-center gap-2"><TokenIcon sym={p.symbol} mint={p.mint} size={24} /><b>{p.symbol ? `$${p.symbol}` : short(p.mint)}</b>{p.open_tx && <a href={txUrl(p.open_tx)} target="_blank" rel="noreferrer" aria-label="Open transaction" className="text-text-tertiary hover:text-accent-600"><RiExternalLinkLine className="size-3" /></a>}</span></td>
                        <td className="border-b border-line px-2.5 py-1.5 text-right tnum">{solL(p.cost_lamports, 3)}</td>
                        <td className="border-b border-line px-2.5 py-1.5 text-right text-text-secondary tnum">{p.entry_price_usd?.toPrecision(4) ?? "–"}</td>
                        <td className="border-b border-line px-2.5 py-1.5 text-right tnum">{p.last_price_usd?.toPrecision(4) ?? "–"}</td>
                        <td className="border-b border-line px-2.5 py-1.5 text-right">{ch != null ? <Delta value={ch} /> : "–"}</td>
                        <td className="border-b border-line px-2.5 py-1.5 text-right text-text-tertiary">{agoShort(p.opened_at)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : <EmptyState icon={RiPulseLine} title="No open positions">Closed trades: {closed.length}. New entries appear here the moment the agent buys.</EmptyState>}
        </Card>
        <Card className="p-5" delay={440}>
          {off ? <OfficialEconomy off={off} events={events} loaded={!!eco.data} /> : isPrivate ? (<>
            <CardTitle>Fees</CardTitle>
            <p className="mt-1 text-[13px] text-text-tertiary">A private agent has no coin. A small fee on each trade goes to the platform token buyback; everything else stays in your wallet.</p>
          </>) : (<>
            <CardTitle>Where fees go</CardTitle>
            <p className="mt-1 text-[13px] text-text-tertiary">Creator fees of ${ag.ticker}, split onchain at launch.</p>
            <div className="mt-3 flex h-3.5 overflow-hidden rounded-full">
              <span className="h-full bg-accent-500" style={{ width: `${split.bankBps / 100}%` }} />
              <span className="h-full bg-accent-300" style={{ width: `${split.rewardBps / 100}%` }} />
              {split.royaltyBps ? <span className="h-full bg-accent-700" style={{ width: `${split.royaltyBps / 100}%` }} /> : null}
              <span className="h-full bg-ink" style={{ width: `${split.platformBps / 100}%` }} />
            </div>
            <ul className="mt-3 flex flex-col gap-1.5 text-[13px]">
              <li className="flex items-center justify-between"><span className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-accent-500" />Agent bank</span><b className="tnum">{split.bankBps / 100}%</b></li>
              <li className="flex items-center justify-between"><span className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-accent-300" />{ag.mode === "burn" ? "Buyback & burn" : "Holders, hourly"}</span><b className="tnum">{split.rewardBps / 100}%</b></li>
              {split.royaltyBps ? <li className="flex items-center justify-between"><span className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-accent-700" />Original author (fork)</span><b className="tnum">{split.royaltyBps / 100}%</b></li> : null}
              <li className="flex items-center justify-between"><span className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-ink" />Platform: prize + $CHAINMIND burn</span><b className="tnum">{split.platformBps / 100}%</b></li>
            </ul>
            <div className="mt-3 rounded-2xl bg-tile p-3 text-[13px] text-text-secondary">{ag.economics.profitShareBps / 100}% of profit above the bank's high-water mark goes the same way as the {split.rewardBps / 100}%. The rest stays in the bank.</div>
            <div className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
              <span className="text-text-tertiary">Bank</span>{ag.onchain.bank ? <a className="font-mono text-accent-600 hover:underline" href={ag.onchain.links?.bank} target="_blank" rel="noreferrer">{short(ag.onchain.bank)}</a> : <span>–</span>}
              <span className="text-text-tertiary">Deposit address</span>{ag.onchain.depositAddress ? <button className="text-left font-mono text-accent-600 hover:underline" onClick={() => { void navigator.clipboard?.writeText(ag.onchain.depositAddress); toast.success("Deposit address copied"); }}>{short(ag.onchain.depositAddress)} · copy</button> : <span>–</span>}
              {ag.onchain.pumpFun && <><span className="text-text-tertiary">Coin</span><a className="text-accent-600 hover:underline" href={ag.onchain.pumpFun} target="_blank" rel="noreferrer">pump.fun</a></>}
            </div>
            <div className="mt-3 flex flex-col gap-1.5">
              {events.filter((e) => e.kind !== "fees_distributed").slice(0, 6).map((e, i) => (
                <div key={i} className="flex items-center gap-2.5 text-[13px]">
                  <span className="flex size-6.5 items-center justify-center rounded-full bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-300">{e.kind === "burn" ? <RiFireLine className="size-3.5" /> : e.kind === "holders_payout" ? <RiCoinsLine className="size-3.5" /> : <RiShoppingBag3Line className="size-3.5" />}</span>
                  <span className="flex-1 truncate" title={e.note ?? ""}>{e.kind.replace(/_/g, " ")} {e.kind === "burn" ? `${compact(Number(e.tokens ?? 0) / 1e6)} $${ag.ticker}` : e.lamports ? solL(e.lamports, 4) : ""}</span>
                  <span className="text-text-tertiary">{agoShort(e.ts)} ago</span>
                  {e.tx && <a href={txUrl(e.tx)} target="_blank" rel="noreferrer" className="text-accent-600 hover:underline">tx</a>}
                </div>
              ))}
              {eco.data && events.filter((e) => e.kind !== "fees_distributed").length === 0 && <div className="rounded-2xl border border-dashed border-line p-3 text-[13px] text-text-tertiary">No {ag.mode === "holders" ? "payouts" : "buybacks"} yet. They run every hour once there is profit or fees.</div>}
            </div>
          </>)}
        </Card>
      </div>

      {panel && (me ? <ActionModal kind={panel} agent={ag} onClose={() => { setPanel(null); if (qs.get("panel")) { qs.delete("panel"); setQs(qs, { replace: true }); } }} /> : <SignInModal onClose={() => setPanel(null)} />)}
      <VerifyOnchain open={verify} agent={ag} onClose={() => setVerify(false)} />
    </>
  );
}

// ------------------------------------------------------------ official $CHAINMIND trader (hidden update)
function CopyAddr({ addr, label }: { addr: string; label: string }) {
  return (
    <button onClick={() => { void navigator.clipboard?.writeText(addr); toast.success(`${label} copied`, { description: addr }); }}
      className="group inline-flex max-w-full items-center gap-1.5 text-left font-mono text-[13px] break-all text-text-primary hover:text-accent-700">
      {addr}<RiFileCopyLine className="size-3.5 shrink-0 text-text-tertiary group-hover:text-accent-600" />
    </button>
  );
}

/** Bank deposit address, threshold and the two 80/20 splits, right under the header. */
function OfficialStrip({ off, bankL, runState }: { off: any; bankL: number | null; runState: string }) {
  const min = Number(off.minBankLamports ?? 0);
  const fill = bankL != null && min > 0 ? Math.min(100, (bankL / min) * 100) : 0;
  return (
    <div className="cm-in mt-3 grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)]">
      <Card className="p-4">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-text-tertiary"><RiWallet3Line className="size-3.5 text-accent-600" />Bank deposit address</div>
        <div className="mt-1.5"><CopyAddr addr={off.depositAddress} label="Deposit address" /></div>
        <p className="mt-1.5 text-[12px] text-text-tertiary">A program account with no private key and no withdraw. SOL sent here becomes trading capital.</p>
        {runState === "waiting_funds" && min > 0 && (
          <div className="mt-2.5">
            <div className="flex justify-between text-[12px]"><span className="text-text-secondary">Starts trading at {solL(min, 2)}</span><span className="font-semibold tnum">{solL(bankL ?? 0, 3)}</span></div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-tile"><span className="block h-full rounded-full bg-accent-500 transition-[width] duration-700" style={{ width: `${fill}%` }} /></div>
          </div>
        )}
      </Card>
      <Card className="p-4">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-text-tertiary"><RiCoinsLine className="size-3.5 text-accent-600" />Funded by $CHAINMIND fees</div>
        <div className="mt-2 flex h-3 overflow-hidden rounded-full"><span className="h-full bg-accent-500" style={{ width: `${off.feesToBankBps / 100}%` }} /><span className="h-full bg-ink" style={{ width: `${100 - off.feesToBankBps / 100}%` }} /></div>
        <ul className="mt-2 flex flex-col gap-1 text-[13px]">
          <li className="flex justify-between"><span className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-accent-500" />Trader bank</span><b className="tnum">{off.feesToBankBps / 100}%</b></li>
          <li className="flex justify-between"><span className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-ink" />Team</span><b className="tnum">{100 - off.feesToBankBps / 100}%</b></li>
        </ul>
      </Card>
      <Card className="p-4">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-text-tertiary"><RiFireLine className="size-3.5 text-accent-600" />Profit</div>
        <div className="mt-2 flex h-3 overflow-hidden rounded-full"><span className="h-full bg-accent-600" style={{ width: `${off.profitBurnBps / 100}%` }} /><span className="h-full bg-accent-200" style={{ width: `${100 - off.profitBurnBps / 100}%` }} /></div>
        <ul className="mt-2 flex flex-col gap-1 text-[13px]">
          <li className="flex justify-between"><span className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-accent-600" />Buys back & burns $CHAINMIND</span><b className="tnum">{off.profitBurnBps / 100}%</b></li>
          <li className="flex justify-between"><span className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-accent-200" />Stays in the bank</span><b className="tnum">{100 - off.profitBurnBps / 100}%</b></li>
        </ul>
      </Card>
    </div>
  );
}

const ECO_LABEL: Record<string, string> = { profit_settled: "Profit locked: 80% to the buyback", buyback: "Bought back", burn: "Burned", paper_profit: "Profit share (paper)" };
/** Buyback & burn log of the official trader, every line with its transaction. */
function OfficialEconomy({ off, events, loaded }: { off: any; events: any[]; loaded: boolean }) {
  const list = events.filter((e) => ["profit_settled", "buyback", "burn", "paper_profit"].includes(e.kind)).slice(0, 10);
  return (<>
    <CardTitle>Buyback & burn</CardTitle>
    <p className="mt-1 text-[13px] text-text-tertiary">{off.profitBurnBps / 100}% of the profit above the bank's high-water mark buys $CHAINMIND on the market and burns it. Checked every hour.</p>
    <div className="mt-3 flex flex-col gap-1.5">
      {list.map((e, i) => (
        <div key={i} className="cm-row flex items-center gap-2.5 rounded-xl bg-tile px-2.5 py-2 text-[13px]" style={{ animationDelay: `${i * 40}ms` }}>
          <span className="flex size-6.5 shrink-0 items-center justify-center rounded-full bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-300">{e.kind === "burn" ? <RiFireLine className="size-3.5" /> : e.kind === "buyback" ? <RiShoppingBag3Line className="size-3.5" /> : <RiCoinsLine className="size-3.5" />}</span>
          <span className="min-w-0 flex-1 truncate" title={e.note ?? ""}>
            <b>{ECO_LABEL[e.kind] ?? e.kind.replace(/_/g, " ")}</b>{" "}
            {e.kind === "burn" ? `${compact(Number(e.tokens ?? 0) / 1e6)} $CHAINMIND` : e.kind === "buyback" ? `${compact(Number(e.tokens ?? 0) / 1e6)} $CHAINMIND for ${solL(e.lamports, 4)}` : e.lamports ? solL(e.lamports, 4) : ""}
          </span>
          <span className="shrink-0 text-[12px] text-text-tertiary">{agoShort(e.ts)} ago</span>
          {e.tx && <a href={txUrl(e.tx)} target="_blank" rel="noreferrer" className="shrink-0 font-semibold text-accent-600 hover:underline">tx</a>}
        </div>
      ))}
      {loaded && list.length === 0 && <div className="rounded-2xl border border-dashed border-line p-3 text-[13px] text-text-tertiary">No buybacks yet. The first one runs after the first profit above the high-water mark.</div>}
    </div>
    <div className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
      <span className="text-text-tertiary">Bank</span><a className="font-mono text-accent-600 hover:underline" href={addrUrl(off.bank)} target="_blank" rel="noreferrer">{short(off.bank)}</a>
      <span className="text-text-tertiary">Buyback pool</span><a className="font-mono text-accent-600 hover:underline" href={addrUrl(off.buybackPool)} target="_blank" rel="noreferrer">{short(off.buybackPool)}</a>
      <span className="text-text-tertiary">$CHAINMIND</span><a className="font-mono text-accent-600 hover:underline" href={`https://pump.fun/coin/${off.ca}`} target="_blank" rel="noreferrer">{short(off.ca)}</a>
    </div>
  </>);
}

function StatusChip({ ag }: { ag: any }) {
  if (ag.status === "live") return <span className="inline-flex h-6 items-center gap-1.5 rounded-full bg-pos-bg px-2.5 text-[12px] font-semibold text-pos"><LiveDot className="size-1.5" />{ag.runState === "waiting_funds" ? "Live · waiting for funds" : ag.runState === "paused" ? "Live · paused" : "Live"}</span>;
  const tone = ag.status === "failed" ? "bg-neg-bg text-neg" : "bg-tile text-text-secondary";
  return <span className={cx("inline-flex h-6 items-center rounded-full px-2.5 text-[12px] font-semibold capitalize", tone)}>{ag.status}</span>;
}

/* Latest decision of this agent as a BoardUI TaskList: the checks of the rules, then the decision. */
function LiveReasoning({ d }: { d: any }) {
  const meta = usePoll<any>(() => api("/v1/meta"), 0);
  if (!d) return <EmptyState icon={RiSearchEyeLine} title="Nothing read yet">When the agent checks a coin, each rule and the decision show up here.</EmptyState>;
  const label = (m: string) => meta.data?.metrics?.find((x: any) => x.id === m)?.label ?? m.replace(/_/g, " ");
  const unit = (m: string) => meta.data?.metrics?.find((x: any) => x.id === m)?.unit;
  const show = (m: string, v: number | null) => (v == null ? "no data" : unit(m) === "%" ? `${+v.toFixed(1)}%` : unit(m) === "bool" ? (v ? "yes" : "no") : unit(m) === "usd" ? `$${compact(v)}` : `${+Number(v).toFixed(2)}`);
  const tok = d.symbol ? `$${d.symbol}` : short(d.mint);
  const checks: any[] = d.details?.checks ?? [];
  const tasks = [
    { title: `Checked ${tok}`, runningTitle: `Reading ${tok}`, icon: RiSearchEyeLine, steps: [
      { label: `Seen ${agoShort(d.ts)} ago`, chips: [{ label: tok, icon: <TokenIcon sym={d.symbol} mint={d.mint} size={11} /> }] },
      ...checks.slice(0, 5).map((c) => ({ label: `${label(c.metric)}: ${show(c.metric, c.value)} ${c.ok ? "· ok" : "· fails the rule"}` })),
    ] },
    { title: d.action === "buy" ? `Bought${d.details?.lamports ? ` ${fmt(toSol(d.details.lamports), 3)} SOL` : ""}` : d.action === "sell" ? "Sold" : "Skipped", runningTitle: "Deciding",
      icon: d.action === "skip" ? RiCloseCircleLine : RiCheckLine, steps: [{ label: d.reason, chips: d.tx ? [{ label: `tx ${short(d.tx)}` }] : [] }] },
  ];
  return <TaskList key={d.id} tasks={tasks as any} stepInterval={500} />;
}

function VerifyOnchain({ open, agent, onClose }: { open: boolean; agent: any; onClose: () => void }) {
  const [res, setRes] = useState<any>(null);
  const [anim, setAnim] = useState(false);
  useEffect(() => {
    if (!open) return;
    setRes(null); setAnim(false);
    api(`/v1/agents/${agent.id}/onchain`).then(setRes).catch((e) => setRes({ error: (e as Error).message }));
  }, [open, agent.id]);
  const done = anim && res;
  return (
    <Modal isOpen={open} onOpenChange={(o) => !o && onClose()} size="md">
      <ModalHeader title="Verify onchain" description="We read the agent account from Solana and compare it with the rules shown on this page." />
      <ModalBody>
        {open && <AgentProgress key={String(open)} stepDuration={450} steps={["Read agent account", "Hash the rules on this page", "Compare with the onchain hash", "Check fee split lock", "Read bank high-water mark"]} onFinished={() => setAnim(true)} />}
        {done && (res.error
          ? <ErrorLine className="cm-in mt-3" e={res.error} />
          : (
            <div className={cx("cm-in mt-3 rounded-2xl p-3 text-[13px]", res.rulesMatchCompiled ? "bg-pos-bg text-pos" : "bg-neg-bg text-neg")}>
              <b>{res.rulesMatchCompiled ? "Rules match." : "Rules do not match the page."}</b>{" "}
              Fee split {res.feeSharing?.adminRevoked ? "locked (admin revoked)" : res.feeSharing ? "not locked" : "n/a"}. High-water mark {solL(res.counters?.highWaterMark, 4)}. Decisions logged onchain: {res.counters?.decisionsLogged}.
              <div className="mt-1.5 font-mono text-[11px] break-all opacity-80">hash {res.rulesHashOnchain}</div>
            </div>
          ))}
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>Close</Button>
        <Button onClick={() => window.open(agent.onchain.links?.agent ?? addrUrl(agent.onchain.agent), "_blank")}>Open in explorer</Button>
      </ModalFooter>
    </Modal>
  );
}

function SignInModal({ onClose }: { onClose: () => void }) {
  const { login } = useAuth();
  return (
    <Modal isOpen onOpenChange={(o) => !o && onClose()} size="sm">
      <ModalHeader title="Sign in first" description="Sign in with Phantom, Solflare or Backpack to buy, copy or top up an agent." />
      <ModalFooter><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => { onClose(); void login(); }}>Sign in</Button></ModalFooter>
    </Modal>
  );
}

function ActionModal({ kind, agent, onClose }: { kind: Exclude<Panel, null>; agent: any; onClose: () => void }) {
  const { me } = useAuth();
  const wallets = useWallets(true);
  const [walletId, setWalletId] = useState("");
  const [amt, setAmt] = useState(kind === "copy" ? 0.05 : 0.1);
  const [limit, setLimit] = useState(0.5);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<any>(null);
  const list = wallets.data?.wallets ?? [];
  const w = list.find((x) => x.id === walletId);
  const need = toLamports(amt || 0);
  const low = !!w && w.solLamports != null && kind !== "copy" && w.solLamports < need + 3_000_000;
  const tier = me?.tier?.tier;
  const title = kind === "buy" ? `Buy $${agent.ticker}` : kind === "fund" ? "Top up the agent bank" : `Copy ${agent.name}`;
  const desc = kind === "buy" ? "Swap SOL for the agent's coin on pump.fun." : kind === "fund" ? "SOL goes to the public bank wallet. Nobody can withdraw it: it only trades, buys back and pays out." : "Every trade of this agent is repeated on your wallet until you stop it or the limit is used.";
  async function go() {
    setBusy(true); setErr(null);
    try {
      if (kind === "buy") setOk(await api(`/v1/agents/${agent.id}/buy`, { body: { walletId, lamports: need } }));
      if (kind === "fund") setOk(await api(`/v1/agents/${agent.id}/fund`, { body: { walletId, bankLamports: need } }));
      if (kind === "copy") setOk(await api("/v1/copies", { body: { agentId: agent.id, walletId, perTradeLamports: need, totalLimitLamports: toLamports(limit || 0) } }));
      wallets.reload();
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <Modal isOpen onOpenChange={(o) => !o && onClose()} size="sm">
      <ModalHeader title={ok ? (kind === "copy" ? "Copy trading is on" : "Done") : title} description={ok ? undefined : desc} />
      <ModalBody>
        {ok ? (
          <div className="cm-in rounded-2xl bg-pos-bg p-3 text-[13px] text-pos">
            {ok.explorer ? <>Transaction confirmed. <a className="font-semibold underline" href={ok.explorer} target="_blank" rel="noreferrer">View transaction</a></> : <>Following {agent.name}. Manage it in <Link className="font-semibold underline" to="/copy" onClick={onClose}>Copy</Link>.</>}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <WalletPick wallets={list} value={walletId} onChange={setWalletId} loading={!wallets.data} />
            <NumberField label={kind === "copy" ? "SOL per trade" : "Amount, SOL"} value={amt} onChange={setAmt} minValue={0} step={0.01} formatOptions={{ maximumFractionDigits: 3 }} />
            {kind === "copy" && <NumberField label="Total limit, SOL" value={limit} onChange={setLimit} minValue={0} step={0.01} formatOptions={{ maximumFractionDigits: 2 }}
              hint={tier ? `Copy fee for your tier (${tier.name}): ${(tier.copyFeeBps ?? 0) / 100}% of each trade, to the $CHAINMIND buyback.` : undefined} />}
            {low && <ErrorLine e={`Not enough SOL: the wallet has ${solL(w!.solLamports, 4)}.`} />}
            <ErrorLine e={err} />
          </div>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>{ok ? "Close" : "Cancel"}</Button>
        {!ok && <Button disabled={busy || !walletId || need <= 0 || low} onClick={() => void go()}>{busy ? "Sending…" : "Confirm"}</Button>}
      </ModalFooter>
    </Modal>
  );
}

function ParentLink({ id }: { id: string }) {
  const p = usePoll<any>(() => api(`/v1/agents/${id}`), 0, [id]);
  return <Link className="text-accent-600 hover:underline" to={`/agent/${id}`}>{p.data?.name ?? "original"}</Link>;
}

// Fork tree (hidden update "Fork & royalties"): originals above, forks below; each node links its onchain account.
function ForkTree({ id }: { id: string }) {
  const t = usePoll<any>(() => api(`/v1/agents/${id}/tree`), 30_000, [id]);
  if (!t.data) return null;
  const { ancestors, agent } = t.data;
  const Node = ({ n, me }: { n: any; me?: boolean }) => (
    <span className={cx("inline-flex items-center gap-1.5", me && "font-semibold")}>{me ? n.name : <Link className="text-accent-600 hover:underline" to={`/agent/${n.id}`}>{n.name}</Link>} <span className="text-text-tertiary">${n.ticker}</span>
      {n.agentAccount && <a className="text-[12px] text-accent-600 hover:underline" href={addrUrl(n.agentAccount)} target="_blank" rel="noreferrer">onchain</a>}
      {n.royaltyBps ? <span className="text-[12px] text-text-tertiary">· {n.royaltyBps / 100}% to parent author</span> : null}</span>
  );
  const Kids = ({ list }: { list: any[] }) => (list.length ? <ul className="ml-4 border-l border-line pl-3">{list.map((k) => <li key={k.id} className="py-0.5"><Node n={k} /><Kids list={k.children} /></li>)}</ul> : null);
  let inner = <ul><li className="py-0.5"><Node n={agent} me /><Kids list={agent.children} /></li></ul>;
  for (const a of [...ancestors].reverse()) inner = <ul><li className="py-0.5"><Node n={a} /><div className="ml-4 border-l border-line pl-3">{inner}</div></li></ul>;
  return (
    <Card className="mt-3 p-5">
      <CardTitle>Fork tree <span className="text-[13px] font-medium text-text-tertiary">onchain parent links</span></CardTitle>
      {!ancestors.length && !agent.children.length
        ? <EmptyState icon={RiGitForkLine} title="No forks yet">Fork this agent to build on its strategy: its author gets a share of your coin's creator fees.</EmptyState>
        : <div className="mt-3 text-[13px]">{inner}</div>}
    </Card>
  );
}

function StopButton({ agent, onDone }: { agent: any; onDone: () => void }) {
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <PillBtn icon={RiStopCircleLine} onClick={() => setAsk(true)}>Stop agent</PillBtn>
      <Modal isOpen={ask} onOpenChange={setAsk} role="alertdialog" size="sm">
        <ModalHeader tone="danger" title="Stop this agent for good?" description="Open positions are sold to SOL. The rules cannot be changed: only a new agent can trade differently." />
        <ModalBody><ErrorLine e={err} /></ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setAsk(false)}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={async () => { setBusy(true); setErr(null); try { await api(`/v1/agents/${agent.id}/stop`, { body: { closePositions: true } }); setAsk(false); onDone(); } catch (e) { setErr((e as Error).message); } setBusy(false); }}>{busy ? "Stopping…" : "Yes, stop"}</Button>
        </ModalFooter>
      </Modal>
    </>
  );
}

// A launch that stopped half way (network or pump.fun error): the creator finishes it on the same agent.
// Nothing is created twice and the launch fee is not charged again.
function FailedLaunch({ agent, onDone }: { agent: any; onDone: () => void }) {
  const { me } = useAuth();
  const p = usePlatform();
  const wallets = useWallets(!!me);
  const [walletId, setWalletId] = useState("");
  const [bank, setBank] = useState(0.1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const minL = p?.economics.minStartBankLamports ?? 100_000_000;
  if (!me || agent.creatorWallet !== me.wallet) return null;
  async function retry() {
    setBusy(true); setErr(null);
    try { const r = await api(`/v1/agents/${agent.id}/launch`, { body: { walletId, bankLamports: toLamports(bank) } }); onDone(); if (r.status === "live") window.scrollTo(0, 0); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <Card className="mt-3 p-5">
      <CardTitle>The launch did not finish</CardTitle>
      <p className="mt-1 text-[13px] text-text-tertiary">Last error: {String(agent.error ?? "unknown").split("\n")[0].slice(0, 200)}</p>
      <p className="mt-2 text-[13px]">Finish the launch: already created parts are reused, the launch fee is not charged again.</p>
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <WalletPick label="Starting bank from" wallets={wallets.data?.wallets ?? []} value={walletId} onChange={setWalletId} loading={!wallets.data} />
        <NumberField label={`Amount, SOL (min ${minL / SOL})`} value={bank} onChange={setBank} minValue={0} step={0.01} formatOptions={{ maximumFractionDigits: 3 }} />
      </div>
      <div className="mt-3 flex items-center gap-2.5"><PillBtn variant="brand" icon={RiCheckLine} disabled={busy || !walletId || toLamports(bank) < minL} onClick={() => void retry()}>{busy ? "Launching… (up to a minute)" : "Finish the launch"}</PillBtn></div>
      <ErrorLine className="mt-3" e={err} />
    </Card>
  );
}

// Launch from X: the tweet author claims the draft (same X account linked) and launches it.
function XDraft({ agent, onDone }: { agent: any; onDone: () => void }) {
  const { me, login, linkX } = useAuth();
  const p = usePlatform();
  const wallets = useWallets(!!me);
  const nav = useNavigate();
  const [walletId, setWalletId] = useState("");
  const [bank, setBank] = useState(0.1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const mine = me && agent.creatorWallet === me.wallet;
  const minL = p?.economics.minStartBankLamports ?? 100_000_000;
  async function claim() { setBusy(true); setErr(null); try { await api(`/v1/agents/${agent.id}/claim`, { body: {} }); onDone(); } catch (e) { setErr((e as Error).message); } setBusy(false); }
  async function launch() {
    setBusy(true); setErr(null);
    try { const r = await api(`/v1/agents/${agent.id}/launch`, { body: { walletId, bankLamports: toLamports(bank) } }); nav(`/agent/${r.id}?launched=1${r.funding?.error ? "&fundErr=1" : ""}`); onDone(); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <Card className="mt-3 p-5">
      <CardTitle>Agent draft from @{agent.x.authorHandle}'s post</CardTitle>
      <p className="mt-1 text-[13px] text-text-secondary">This agent was described in <a className="text-accent-600 hover:underline" href={agent.x.tweetUrl} target="_blank" rel="noreferrer">a post on X</a>. Only <b>@{agent.x.authorHandle}</b> can launch it. Check the rules below: they go onchain at launch and never change.</p>
      <div className="mt-3">
        {!me ? <PillBtn variant="brand" onClick={() => void login()}>Sign in</PillBtn>
          : !mine ? <div className="flex flex-wrap items-center gap-2">{me.xHandle ? <span className="text-[13px] text-text-tertiary">Signed in with X @{me.xHandle}.</span> : linkX ? <PillBtn onClick={linkX}>Link X</PillBtn> : null}<PillBtn variant="brand" disabled={busy} onClick={() => void claim()}>I am @{agent.x.authorHandle}: take this draft</PillBtn></div>
            : <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <WalletPick label="Starting bank from" wallets={wallets.data?.wallets ?? []} value={walletId} onChange={setWalletId} loading={!wallets.data} />
                <NumberField label={`Amount, SOL (min ${minL / SOL})`} value={bank} onChange={setBank} minValue={0} step={0.01} formatOptions={{ maximumFractionDigits: 3 }} />
              </div>
              <div className="mt-3"><PillBtn variant="brand" disabled={busy || !walletId || toLamports(bank) < minL} onClick={() => void launch()}>{busy ? "Launching… (up to a minute)" : `Launch $${agent.ticker}`}</PillBtn></div>
            </>}
      </div>
      <ErrorLine className="mt-3" e={err} />
    </Card>
  );
}
