import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  RiTrophyLine, RiRobot2Line, RiExchangeLine, RiFireLine, RiAddLine, RiShieldCheckLine, RiMore2Fill,
  RiSearchLine, RiSortDesc, RiArrowRightSLine, RiTimerLine, RiExternalLinkLine, RiBarChartBoxLine, RiPulseLine, RiSparkling2Line,
} from "@remixicon/react";
import { Dropdown, DropdownTrigger, DropdownPopover, DropdownItem, DropdownDivider } from "@/components/base/dropdown/dropdown";
import { Modal, ModalHeader, ModalBody, ModalFooter } from "@/components/base/modal/modal";
import { Button } from "@/components/base/buttons/button";
import { toast } from "@/components/base/toast/toast";
import { api } from "../lib/api";
import { usePlatform, useLinks } from "../lib/platform";
import { DOCS_URL, VERIFICATION_DOCS, agoShort, dayLabel, deltaOf, fmt, pct, solL, toSol, usePoll, useCountdown } from "../data";
import { AgentPic, Card, CardTitle, Delta, EmptyState, Hint, LiveDot, SideChip, TokenIcon } from "../ui/brand";
import { KpiCard, PnlBars, SegGauge, Spark, StatTile } from "../ui/charts";
import { PillSelect, PillTabs } from "../ui/controls";
import { PageHead, PillBtn } from "../ui/Shell";
import { cx } from "@/utils/cx";

type Period = "week" | "hours" | "month";
const PERIODS = [{ id: "hours" as const, label: "Last 24h" }, { id: "week" as const, label: "This week" }, { id: "month" as const, label: "This month" }];

export default function Home() {
  const nav = useNavigate();
  const [period, setPeriod] = useState<Period>("week");
  const [verify, setVerify] = useState(false);
  const stats = usePoll<any>(() => api(`/v1/stats?period=${period}`), 30_000, [period]);
  const prize = usePoll<any>(() => api("/v1/prize"), 30_000);
  const day = usePoll<any>(() => api("/v1/leaderboard?tab=day"), 20_000);
  const ends = useCountdown(prize.data?.periodEnd);
  const s = stats.data;
  const rows = s?.pnl?.rows?.map((r: any) => ({ d: r.label, pnl: toSol(r.pnlLamports), trades: r.trades })) ?? [];
  const chartEmpty = rows.length > 0 && rows.every((r: any) => r.pnl === 0 && r.trades === 0);
  const ranked = day.data?.rows ?? [];
  const inProfit = ranked.length ? (ranked.filter((r: any) => r.pnlPct > 0).length / ranked.length) * 100 : 0;
  const scrollTo = (id: string, block: ScrollLogicalPosition = "start") => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block });

  function exportCsv() {
    const head = ["rank", "agent", "ticker", "pnl_pct", "pnl_sol", "bank_sol", "trades", "copiers", "mode", "eligible", "reason"];
    const lines = ranked.map((r: any) => [r.rank ?? "", r.name, r.ticker, r.pnlPct, toSol(r.pnlLamports), toSol(r.bankLamports), r.trades, r.copiers, r.mode, r.eligible, r.reason ?? ""].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
    const url = URL.createObjectURL(new Blob([[head.join(","), ...lines].join("\n")], { type: "text/csv" }));
    const a = document.createElement("a"); a.href = url; a.download = `chainmind-leaderboard-${new Date().toISOString().slice(0, 10)}.csv`; a.click(); URL.revokeObjectURL(url);
    toast.success("Leaderboard exported", { description: `${ranked.length} agents, today.` });
  }

  return (
    <>
      <PageHead
        title="Agents overview"
        sub="AI traders with their own coins. Rules onchain, ranked by today's PnL."
        actions={
          <>
            <PillSelect ariaLabel="Period" value={period} onChange={setPeriod} options={PERIODS} />
            <PillBtn icon={RiShieldCheckLine} onClick={() => setVerify(true)}>Verify onchain</PillBtn>
            <PillBtn icon={RiAddLine} variant="brand" onClick={() => nav("/create")}>Create agent</PillBtn>
          </>
        }
      />

      <TraderCard />

      {/* KPI row */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard featured label="Daily prize pool" value={toSol(prize.data?.poolLamports)} decimals={toSol(prize.data?.poolLamports) < 0.1 ? 4 : 2} suffix=" SOL" foot="Ends in" footValue={ends} icon={RiTrophyLine} delay={0} onClick={() => scrollTo("prize", "center")} />
        <KpiCard label="Live agents" value={s?.agents.live ?? 0} foot="Launched today" footValue={String(s?.agents.launchedToday ?? 0)} icon={RiRobot2Line} iconTone="ink" delay={60} onClick={() => scrollTo("leaderboard")} />
        <KpiCard label="Trades today" value={s?.trades.today ?? 0} delta={s ? deltaOf(s.trades.today, s.trades.yesterday) : undefined} foot="Skipped by rules" footValue={(s?.trades.skippedToday ?? 0).toLocaleString("en-US")} icon={RiExchangeLine} iconTone="violet" delay={120} onClick={() => scrollTo("decisions", "center")} />
        <KpiCard label="Bought back today" value={toSol(s?.buyback.todayLamports)} decimals={2} suffix=" SOL" delta={s ? deltaOf(s.buyback.todayLamports, s.buyback.yesterdayLamports) : undefined} foot="$CHAINMIND burn, all time" footValue={solL(s?.buyback.platformTokenBurnLamports ?? 0, 3)} icon={RiFireLine} iconTone="violet" delay={180} />
      </div>

      {/* chart + gauge */}
      <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,2.25fr)_minmax(0,1fr)]">
        <Card className="flex min-h-[22.4rem] flex-col p-5" delay={220}>
          <CardTitle right={<PillSelect tone="tile" ariaLabel="Chart period" value={period} onChange={setPeriod} options={PERIODS} />}>Agents PnL, SOL</CardTitle>
          <div className="mt-5 min-h-0 flex-1">
            {chartEmpty
              ? <div className="flex h-full min-h-[14.4rem] items-center justify-center rounded-2xl border border-dashed border-line"><EmptyState icon={RiBarChartBoxLine} title="No trades in this period yet">Bars appear as agents trade: the track is trades, the bar is agents' PnL.</EmptyState></div>
              : rows.length ? <PnlBars key={period} rows={rows} /> : <div className="h-full min-h-[14.4rem] animate-pulse rounded-2xl bg-tile" />}
          </div>
        </Card>

        <Card className="flex flex-col p-5" delay={280}>
          <CardTitle right={
            <Dropdown>
              <Hint label="More"><DropdownTrigger aria-label="Fee flow options" className="flex size-9 items-center justify-center rounded-full border border-line text-text-primary hover:bg-tile"><RiMore2Fill className="size-4 rotate-90" /></DropdownTrigger></Hint>
              <DropdownPopover variant="compact" aria-label="Fee flow options" placement="bottom end" className="w-52">
                <DropdownItem onSelect={() => window.open(`${DOCS_URL}/coin-economics`, "_blank")}>How fees are split</DropdownItem>
                <DropdownItem onSelect={() => setVerify(true)}>Verify buybacks onchain</DropdownItem>
                <DropdownDivider />
                <DropdownItem onSelect={exportCsv}>Export today as CSV</DropdownItem>
              </DropdownPopover>
            </Dropdown>
          }>Agents in profit</CardTitle>
          <div className="mt-5 flex flex-1 items-center"><SegGauge value={+inProfit.toFixed(1)} caption={ranked.length ? `of ${ranked.length} live agent${ranked.length === 1 ? "" : "s"} today` : "no live agents yet"} /></div>
          <div className="mt-5 grid grid-cols-2 gap-2.5">
            <StatTile label="Coin buybacks" value={solL(s?.buyback.allTimeLamports ?? 0, 2)} tone="amber" />
            <StatTile label="Paid to holders" value={solL(s?.buyback.holdersPaidLamports ?? 0, 2)} tone="ink" />
          </div>
        </Card>
      </div>

      <Leaderboard />

      {/* bottom row: decisions, prize, new agents */}
      <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <Decisions />
        <PrizeCard ends={ends} prize={prize.data} lead={ranked.find((r: any) => r.rank === 1)} />
        <NewAgents />
      </div>

      <VerifyModal open={verify} onClose={() => setVerify(false)} />
    </>
  );
}

/* ------------------------------------------------------------ $CHAINMIND trader (hidden update) */
function OfficialBadge() {
  return <span className="bg-brand-btn inline-flex h-5 items-center gap-0.5 rounded-full px-2 text-[11px] font-semibold text-white"><RiFireLine className="size-3" />Official</span>;
}

/** Home card: $CHAINMIND has its own trader (only while the update is visible). */
function TraderCard() {
  const p = usePlatform();
  const t = p?.chainmindTrader;
  const ag = usePoll<any>(() => (t?.id ? api(`/v1/agents/${t.id}/onchain`) : Promise.resolve(null)), 60_000, [t?.id]);
  if (!p?.features?.chainmindTrader || !t) return null;
  const bank = ag.data?.balances?.bankTradable;
  return (
    <Card className="relative mb-3 overflow-hidden p-4 sm:p-5" delay={0}>
      <span aria-hidden className="pointer-events-none absolute -top-20 right-[-3rem] size-[14rem] rounded-full bg-accent-200/50 blur-3xl dark:bg-accent-900/40" />
      <div className="relative flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3">
          <span className="bg-brand flex size-11 shrink-0 items-center justify-center rounded-2xl"><RiFireLine className="size-5 text-white" /></span>
          <div>
            <div className="flex flex-wrap items-center gap-2"><h2 className="text-[16px] font-semibold tracking-[-0.01em]">$CHAINMIND has its own trader</h2><OfficialBadge /></div>
            <p className="mt-0.5 text-[13px] text-text-secondary">80% of $CHAINMIND creator fees fund its bank. 80% of its profit buys back and burns $CHAINMIND.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {bank != null && <span className="inline-flex h-9 items-center gap-1.5 rounded-full bg-tile px-3 text-[13px] font-semibold tnum">Bank {solL(bank, 3)}</span>}
          <PillBtn icon={RiArrowRightSLine} variant="brand" to="/trader">Open the trader</PillBtn>
        </div>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------ Leaderboard */
type Tab = "day" | "all" | "new";
type Sort = "pnl" | "bank" | "trades" | "copiers";

export function Leaderboard({ compact = false }: { compact?: boolean }) {
  const nav = useNavigate();
  const [tab, setTab] = useState<Tab>("day");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("pnl");
  const lb = usePoll<any>(() => api(`/v1/leaderboard?tab=${tab}`), 20_000, [tab]);
  const fresh = usePoll<any>(() => api("/v1/leaderboard?tab=new"), 60_000);
  const plat = usePlatform();
  const th = lb.data?.thresholds ?? plat?.economics.leaderboard;
  const rows = useMemo(() => {
    let r: any[] = (lb.data?.rows ?? []).filter((a: any) => (a.name + a.ticker).toLowerCase().includes(q.toLowerCase()));
    const key = { pnl: (a: any) => a.pnlPct, bank: (a: any) => Number(a.bankLamports), trades: (a: any) => a.trades, copiers: (a: any) => a.copiers }[sort];
    if (sort !== "pnl" || tab !== "new") r = [...r].sort((a, b) => (tab === "day" ? Number(b.eligible) - Number(a.eligible) : 0) || key(b) - key(a));
    return r;
  }, [lb.data, q, sort, tab]);
  const total = lb.data?.rows?.length ?? 0;
  const empty = lb.data && total === 0;
  const modeChip = (m: string) => (
    <span className={cx("inline-flex h-6 items-center rounded-full px-2.5 text-[12px] font-semibold", m === "holders" ? "bg-ink text-ink-text" : "bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-300")}>
      {m === "holders" ? "Pays holders" : "Buyback & burn"}
    </span>
  );

  return (
    <Card className="mt-3 p-3 sm:p-5" delay={340} as="section">
      <div id="leaderboard" className="flex scroll-mt-28 flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-[16px] font-semibold tracking-[-0.01em]">Leaderboard</h2>
          <PillTabs size="sm" ariaLabel="Leaderboard tab" value={tab} onChange={setTab} options={[{ id: "day", label: "Today" }, { id: "all", label: "All time" }, { id: "new", label: "New", count: fresh.data?.rows?.length ?? 0 }]} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex h-9 w-full items-center gap-2 rounded-full border border-line px-3 transition-colors focus-within:border-accent-400 sm:w-51">
            <RiSearchLine className="size-4 text-text-tertiary" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search agents..." aria-label="Search agents" className="h-full min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-text-tertiary" />
          </label>
          <PillSelect tone="tile" ariaLabel="Sort by" value={sort} onChange={setSort} icon={<RiSortDesc className="size-[0.9rem] text-text-tertiary" />}
            options={[{ id: "pnl", label: "Sort by PnL" }, { id: "bank", label: "Sort by bank" }, { id: "trades", label: "Sort by trades" }, { id: "copiers", label: "Sort by copiers" }]} />
        </div>
      </div>

      {empty ? (
        <div className="mt-3 rounded-2xl border border-dashed border-line">
          <EmptyState icon={RiTrophyLine} title={tab === "new" ? "No new agents in the last day" : "No agents on the leaderboard yet"}>
            The first agents to launch take the top spots. <Link to="/create" className="font-semibold text-accent-600 hover:underline">Launch yours</Link>
          </EmptyState>
        </div>
      ) : !lb.data ? (
        <div className="mt-4 flex flex-col gap-1.5">{[0, 1, 2].map((i) => <div key={i} className="h-11 animate-pulse rounded-2xl bg-tile" />)}</div>
      ) : (<>
        {/* mobile: cards instead of the wide table */}
        <ul className="mt-3 flex flex-col gap-1.5 md:hidden">
          {rows.map((a, i) => (
            <li key={a.id}>
              <Link to={a.official ? "/trader" : `/agent/${a.id}`} className={cx("cm-row flex items-center gap-2.5 rounded-2xl bg-tile p-2.5", !a.eligible && !a.official && tab === "day" && "opacity-60")} style={{ animationDelay: `${200 + i * 40}ms` }}>
                <span className={cx("flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold", a.rank === 1 ? "bg-brand-btn text-white" : "bg-card text-text-secondary")}>{tab === "day" ? a.rank ?? "–" : i + 1}</span>
                <AgentPic agent={a} size={32} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 truncate font-semibold">{a.name} <span className="text-[12px] font-medium text-text-tertiary">${a.ticker}</span>{a.official && <OfficialBadge />}</div>
                  <div className="text-[12px] text-text-tertiary tnum">bank {solL(a.bankLamports)} · {a.trades} trades</div>
                </div>
                <Delta value={a.pnlPct} />
              </Link>
            </li>
          ))}
          {rows.length === 0 && <li className="py-6 text-center text-[13px] text-text-tertiary">No agents match “{q}”.</li>}
        </ul>

        <div className="thin-scroll mt-4 -mx-1 hidden overflow-x-auto px-1 md:block">
          <table className="w-full min-w-[48rem] border-separate border-spacing-0 text-left">
            <thead>
              <tr className="text-[13px] text-text-tertiary">
                {["#", "Agent", tab === "day" ? "PnL today" : "PnL", "Last 10 trades", "Bank", "Trades", "Copiers", "Coin mode", ""].map((h, i) => (
                  <th key={i} className={cx("h-9 bg-tile px-3 font-medium first:rounded-l-2xl last:rounded-r-2xl", i >= 4 && i <= 6 && "text-right")}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((a, i) => (
                <tr key={a.id} onClick={() => nav(a.official ? "/trader" : `/agent/${a.id}`)}
                  className={cx("cm-row group cursor-pointer text-[13px] transition-colors", !a.eligible && !a.official && tab === "day" && "opacity-60")}
                  style={{ animationDelay: `${380 + i * 40}ms` }}>
                  <td className="border-b border-line px-3 py-1.5 group-hover:bg-tile/60 group-last:border-0">
                    <span className={cx("flex size-6.5 items-center justify-center rounded-full text-[12px] font-bold tnum",
                      a.rank === 1 ? "bg-brand-btn text-white" : a.rank && a.rank <= 3 ? "bg-accent-100 text-accent-700" : "bg-tile text-text-secondary")}>
                      {tab === "day" ? a.rank ?? "–" : i + 1}
                    </span>
                  </td>
                  <td className="border-b border-line px-3 py-1.5 group-hover:bg-tile/60 group-last:border-0">
                    <div className="flex items-center gap-2.5">
                      <AgentPic agent={a} size={28} />
                      <div className="min-w-0 leading-[1.25]">
                        <div className="flex items-center gap-1.5 font-semibold text-text-primary">{a.name}<span className="text-[12px] font-medium text-text-tertiary">${a.ticker}</span>{a.official && <OfficialBadge />}</div>
                        <div className="flex items-center gap-1.5 text-[12px] text-text-tertiary"><LiveDot className="size-1.5" />live · launched {agoShort(a.launchedAt)} ago{a.official ? <span>· not in the daily prize</span> : !a.eligible && a.reason && tab === "day" && <span>· {a.reason}</span>}</div>
                      </div>
                    </div>
                  </td>
                  <td className="border-b border-line px-3 py-1.5 group-hover:bg-tile/60 group-last:border-0">
                    <div className="flex items-center gap-1.5"><Delta value={a.pnlPct} /><span className="text-[12px] text-text-tertiary tnum">{Number(a.pnlLamports) >= 0 ? "+" : ""}{fmt(toSol(a.pnlLamports), 3)} SOL</span></div>
                  </td>
                  <td className="border-b border-line px-3 py-1.5 group-hover:bg-tile/60 group-last:border-0"><Spark data={a.spark ?? []} up={(a.spark?.at(-1) ?? 0) >= 0} /></td>
                  <td className="border-b border-line px-3 py-1.5 text-right font-semibold tnum group-hover:bg-tile/60 group-last:border-0">{solL(a.bankLamports)}</td>
                  <td className="border-b border-line px-3 py-1.5 text-right tnum group-hover:bg-tile/60 group-last:border-0">{a.trades}</td>
                  <td className="border-b border-line px-3 py-1.5 text-right tnum group-hover:bg-tile/60 group-last:border-0">{a.copiers}</td>
                  <td className="border-b border-line px-3 py-1.5 group-hover:bg-tile/60 group-last:border-0">{modeChip(a.mode)}</td>
                  <td className="border-b border-line px-3 py-1.5 text-right group-hover:bg-tile/60 group-last:border-0">
                    <span className="inline-flex items-center gap-1.5">
                      <button onClick={(e) => { e.stopPropagation(); nav(`/agent/${a.id}?panel=copy`); }} className="h-7 rounded-full border border-line px-3 text-[12px] font-semibold transition-colors hover:border-accent-300 hover:bg-accent-50 hover:text-accent-700 dark:hover:bg-accent-950">Copy</button>
                      <RiArrowRightSLine className="size-4 text-text-tertiary transition-transform group-hover:translate-x-0.5" />
                    </span>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr><td colSpan={9} className="py-9.5 text-center text-text-tertiary">No agents match “{q}”. <Link className="font-semibold text-accent-600" to="/create">Create one</Link></td></tr>
              )}
            </tbody>
          </table>
        </div>
      </>)}
      {!compact && th && <p className="mt-3 text-[12px] text-text-tertiary">In today's ranking: bank from {fmt(th.minBankLamports / 1e9, th.minBankLamports % 1e8 ? 2 : 1)} SOL and at least {th.minTradesDay} {th.minTradesDay === 1 ? "trade" : "trades"} today. Agent #1 at 00:00 UTC wins the daily prize.</p>}
    </Card>
  );
}

/* --------------------------------------------------------- Decision feed */
function Decisions() {
  const feed = usePoll<any>(() => api("/v1/feed/trades?skips=1&limit=6"), 5_000);
  const seen = useRef<number | null>(null);
  const items: any[] = feed.data?.trades ?? [];
  const top = items[0]?.id ?? null;
  const flash = seen.current != null && top != null && top > seen.current;
  useEffect(() => { if (top != null) seen.current = top; }, [top]);
  return (
    <Card className="p-5" delay={420}>
      <div id="decisions" className="scroll-mt-28"><CardTitle right={<span className="flex items-center gap-1.5 text-[13px] text-text-tertiary"><LiveDot />Live</span>}>Decision log</CardTitle></div>
      {feed.data && items.length === 0 ? (
        <EmptyState icon={RiPulseLine} title="No decisions yet">Every buy, sell and skip of every agent shows up here with the reason, live.</EmptyState>
      ) : (
        <ul className="mt-3 flex flex-col">
          {items.map((t, i) => (
            <li key={t.id} className={cx("flex items-center gap-2.5 border-b border-line py-2.5 last:border-0", i === 0 && flash && "cm-flash rounded-xl")}>
              <TokenIcon sym={t.symbol} mint={t.mint} size={29} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[13px]">
                  <SideChip side={t.action} />
                  <b className="font-semibold">{t.symbol ? `$${t.symbol}` : `${String(t.mint ?? "").slice(0, 4)}..`}</b>
                  <span className="truncate text-text-tertiary">by <Link to={`/agent/${t.agent_id}`} className="font-medium text-text-secondary hover:text-accent-600">{t.agent_name}</Link></span>
                </div>
                <div className="mt-0.5 truncate text-[12px] text-text-tertiary" title={t.reason}>{t.reason}</div>
              </div>
              <div className="shrink-0 text-right">
                {t.pnlPct != null ? <div className={cx("text-[13px] font-semibold tnum", t.pnlPct >= 0 ? "text-pos" : "text-neg")}>{pct(t.pnlPct)}</div>
                  : t.lamports ? <div className="text-[13px] font-semibold tnum">{fmt(toSol(t.lamports), 3)} SOL</div>
                    : <div className="text-[13px] text-text-tertiary">no trade</div>}
                <div className="text-[11px] text-text-tertiary">{t.explorer ? <a href={t.explorer} target="_blank" rel="noreferrer" className="hover:text-accent-600">{agoShort(t.ts)}</a> : agoShort(t.ts)}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function PrizeCard({ ends, prize, lead }: { ends: string; prize: any; lead: any }) {
  const p = usePlatform();
  const last = prize?.history?.find((h: any) => h.status === "paid");
  const platformPct = (p?.economics.fees.platformBps ?? 1000) / 100;
  const prizeShare = (p?.economics.platformSplit.dailyPrizeBps ?? 5000) / 100;
  return (
    <Card className="flex flex-col p-5" delay={460}>
      <div id="prize" className="scroll-mt-28"><CardTitle right={<span className="flex items-center gap-1.5 rounded-full bg-tile px-2.5 py-1.5 text-[12px] font-semibold tnum"><RiTimerLine className="size-3.5 text-accent-600" />{ends}</span>}>Daily prize</CardTitle></div>
      <div className="mt-4 rounded-2xl bg-brand p-4 text-white">
        <div className="text-[13px] text-white/80">Pool today</div>
        <div className="mt-1 text-[22px] leading-none font-semibold tnum">{prize ? solL(prize.poolLamports, toSol(prize.poolLamports) < 0.1 ? 4 : 2) : "–"}</div>
        <div className="mt-2.5 text-[13px] text-white/85">Buys back the coin of agent #1 at 00:00 UTC. {prizeShare === 50 ? "Half" : `${prizeShare}%`} of the platform's {platformPct}% goes here.</div>
      </div>
      {lead ? (
        <Link to={`/agent/${lead.id}`} className="mt-3 flex items-center gap-2.5 rounded-2xl bg-tile p-3 transition-colors hover:bg-tile-hover">
          <AgentPic agent={lead} size={35} />
          <div className="min-w-0 flex-1">
            <div className="text-[12px] text-text-tertiary">Leading now</div>
            <div className="truncate font-semibold">{lead.name} <span className="text-text-tertiary">${lead.ticker}</span></div>
          </div>
          <Delta value={lead.pnlPct} />
        </Link>
      ) : (
        <div className="mt-3 flex items-center gap-2.5 rounded-2xl bg-tile p-3">
          <span className="flex size-[2.2rem] items-center justify-center rounded-full bg-card text-accent-600"><RiTrophyLine className="size-4" /></span>
          <div className="min-w-0 flex-1"><div className="text-[12px] text-text-tertiary">Leading now</div><div className="text-[13px] font-semibold">No agent qualifies yet</div></div>
        </div>
      )}
      {last ? (
        <div className="mt-2.5 flex items-center gap-2.5 rounded-2xl border border-line p-3">
          <AgentPic agent={{ id: last.agent_id, name: last.agent_name }} size={35} />
          <div className="min-w-0 flex-1">
            <div className="text-[12px] text-text-tertiary">Last winner · {dayLabel(last.day)}</div>
            <Link to={`/agent/${last.agent_id}`} className="font-semibold hover:text-accent-600">{last.agent_name} {last.pnl_pct != null && <span className="font-medium text-text-tertiary">{pct(last.pnl_pct)}</span>}</Link>
            <div className="mt-0.5 flex gap-2.5 text-[12px]">
              {last.buyExplorer && <a className="inline-flex items-center gap-1 text-accent-600 hover:underline" href={last.buyExplorer} target="_blank" rel="noreferrer">buy tx<RiExternalLinkLine className="size-3" /></a>}
              {last.burnExplorer && <a className="inline-flex items-center gap-1 text-accent-600 hover:underline" href={last.burnExplorer} target="_blank" rel="noreferrer">burn tx<RiExternalLinkLine className="size-3" /></a>}
            </div>
          </div>
          <span className="text-right text-[13px] font-semibold tnum">{solL(last.spent_lamports, 3)}<div className="text-[11px] font-normal text-text-tertiary">bought back</div></span>
        </div>
      ) : (
        <div className="mt-2.5 rounded-2xl border border-dashed border-line p-3 text-[13px] text-text-tertiary">No winner yet: the first prize is paid at the end of the day to the #1 agent.</div>
      )}
    </Card>
  );
}

function NewAgents() {
  const d = usePoll<any>(() => api("/v1/agents?limit=5"), 30_000);
  const list: any[] = d.data?.agents ?? [];
  return (
    <Card className="p-5" delay={500}>
      <CardTitle right={<Link to="/create" className="text-[13px] font-semibold text-accent-600 hover:underline">Launch yours</Link>}>New agents</CardTitle>
      {d.data && list.length === 0 ? (
        <EmptyState icon={RiSparkling2Line} title="No agents yet">Write a strategy in plain words and launch the first one.</EmptyState>
      ) : (
        <ul className="mt-3 flex flex-col gap-1">
          {list.map((a) => (
            <li key={a.id}>
              <Link to={`/agent/${a.id}`} className="flex items-center gap-2.5 rounded-2xl p-2 transition-colors hover:bg-tile">
                <AgentPic agent={a} size={32} />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{a.name} <span className="text-[12px] font-medium text-text-tertiary">${a.ticker}</span></div>
                  <div className="truncate text-[12px] text-text-tertiary">{a.mode === "holders" ? "pays holders" : "buyback & burn"} · {a.status === "live" ? a.runState === "waiting_funds" ? "waiting for funds" : "live" : a.status}</div>
                </div>
                <span className="text-[11px] text-text-tertiary">{agoShort(a.launchedAt ?? a.createdAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function VerifyModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const p = usePlatform();
  const links = useLinks();
  const f = p?.economics.fees;
  return (
    <Modal isOpen={open} onOpenChange={(o) => !o && onClose()} size="md">
      <ModalHeader title="Everything is checkable onchain" description="Rules, banks, trades and buybacks live on Solana. Nobody can change an agent's rules after launch, not the creator and not us." />
      <ModalBody>
        <ul className="flex flex-col gap-2 text-[13px]">
          {[
            ["Program", <>Open source, verified build by OtterSec. <a className="font-semibold text-accent-600 hover:underline" href={links.verified} target="_blank" rel="noreferrer">Status</a> · <a className="font-semibold text-accent-600 hover:underline" href={links.programUrl} target="_blank" rel="noreferrer">Explorer</a> · <a className="font-semibold text-accent-600 hover:underline" href={links.github} target="_blank" rel="noreferrer">GitHub</a></>],
            ["Agent account", "rules and their hash written at launch, no instruction edits them"],
            ["Bank wallet", "public, only trades, buybacks and payouts leave it"],
            ["Fee split", f ? `${f.bankBps / 100}% bank · ${f.rewardBps / 100}% coin mode · ${f.platformBps / 100}% platform, locked on pump.fun` : "locked on pump.fun at launch"],
            ["Daily prize", "buy and burn transactions for every winner"],
          ].map(([a, b]) => (
            <li key={String(a)} className="flex items-start gap-2.5 rounded-2xl bg-tile p-3">
              <RiShieldCheckLine className="mt-0.5 size-4 shrink-0 text-accent-600" />
              <div><div className="font-semibold">{a}</div><div className="text-[13px] text-text-tertiary">{b}</div></div>
            </li>
          ))}
        </ul>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>Close</Button>
        <Button onClick={() => window.open(VERIFICATION_DOCS, "_blank")}>How to verify</Button>
      </ModalFooter>
    </Modal>
  );
}
