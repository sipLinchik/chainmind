// Copy trading: my copies (stop any time), copied trades history, pick an agent from the leaderboard.
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { RiFileCopyLine, RiExchangeLine, RiPercentLine, RiWallet3Line, RiAddLine, RiStopCircleLine, RiExternalLinkLine, RiPlayCircleLine } from "@remixicon/react";
import { Meter } from "@/components/base/meter/meter";
import { Modal, ModalHeader, ModalFooter } from "@/components/base/modal/modal";
import { Button } from "@/components/base/buttons/button";
import { toast } from "@/components/base/toast/toast";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { agoShort, fmt, short, solL, toSol, usePoll } from "../data";
import { AgentPic, Card, CardTitle, EmptyState, ErrorLine, Hint, SideChip, TokenIcon } from "../ui/brand";
import { KpiCard } from "../ui/charts";
import { PillTabs } from "../ui/controls";
import { PageHead, PillBtn, SignInCard } from "../ui/Shell";
import { Leaderboard } from "./Home";
import { cx } from "@/utils/cx";

const failed = (t: any) => t.status === "failed" || t.status === "error" || !!t.error;

export default function Copy() {
  const nav = useNavigate();
  const { me } = useAuth();
  const d = usePoll<any>(() => (me ? api("/v1/copies") : Promise.resolve(null)), 15_000, [!!me]);
  const [stop, setStop] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"all" | "done" | "failed">("all");
  if (!me) return <SignInCard title="Copy trading" text="Sign in to copy agents with your trading wallets." />;
  const tier = me.tier?.tier;
  const copies: any[] = d.data?.copies ?? [];
  const allTrades: any[] = d.data?.trades ?? [];
  const active = copies.filter((c) => c.status === "active");
  const trades = allTrades.filter((t) => tab === "all" || (tab === "failed" ? failed(t) : !failed(t)));
  const limitTxt = tier ? (tier.copyAgents == null ? "unlimited" : `${tier.copyAgents} agent${tier.copyAgents === 1 ? "" : "s"}`) : "–";

  async function doStop() {
    setBusy(true);
    try { await api(`/v1/copies/${stop.id}/stop`, { body: {} }); toast.info("Copy stopped", { description: `${stop.agent?.name ?? "Agent"}: new trades won't be repeated.` }); setStop(null); d.reload(); }
    catch (e) { toast.error("Could not stop", { description: (e as Error).message }); }
    setBusy(false);
  }

  return (
    <>
      <PageHead
        title="Copy trading"
        sub={<>Repeat an agent's trades on your wallet until you stop or the limit is used. Your tier ({tier?.name ?? "–"}): {tier?.copyAgents == null ? "unlimited agents" : `up to ${tier.copyAgents} agent${tier.copyAgents === 1 ? "" : "s"}`} at once, copy fee {(tier?.copyFeeBps ?? 0) / 100}%.</>}
        actions={<PillBtn icon={RiAddLine} variant="brand" onClick={() => document.getElementById("pick")?.scrollIntoView({ behavior: "smooth" })}>Copy an agent</PillBtn>}
      />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard featured label="Copying now" value={active.length} foot="Tier limit" footValue={limitTxt} icon={RiFileCopyLine} delay={0} />
        <KpiCard label="Spent of limits" value={toSol(copies.reduce((x, c) => x + Number(c.spentLamports), 0))} decimals={3} suffix="SOL" foot="Total limits" footValue={solL(copies.reduce((x, c) => x + Number(c.totalLimitLamports), 0), 2)} icon={RiWallet3Line} iconTone="ink" delay={60} />
        <KpiCard label="Copied trades" value={copies.reduce((x, c) => x + (c.trades ?? 0), 0)} foot="Failed" footValue={String(allTrades.filter(failed).length)} icon={RiExchangeLine} iconTone="violet" delay={120} />
        <KpiCard label="Copy fees paid" value={toSol(copies.reduce((x, c) => x + Number(c.feesLamports ?? 0), 0))} decimals={4} suffix="SOL" foot="Goes to" footValue="$CHAINMIND buyback" icon={RiPercentLine} iconTone="violet" delay={180} />
      </div>

      <Card className="mt-3 p-3 sm:p-5" delay={220}>
        <CardTitle>My copies</CardTitle>
        <ErrorLine className="mt-3" e={d.error} />
        {d.data && !copies.length ? (
          <EmptyState icon={RiFileCopyLine} title="You are not copying anyone yet">Pick an agent on the leaderboard below and press Copy. Its trades repeat on your wallet up to your limit.</EmptyState>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-2.5 lg:grid-cols-3">
            {copies.map((c, i) => {
              const used = toSol(c.spentLamports), lim = toSol(c.totalLimitLamports);
              const pctUsed = lim > 0 ? Math.min(100, (used / lim) * 100) : 0;
              const a = c.agent ?? { id: "", name: "Agent" };
              return (
                <div key={c.id} className="cm-row card-lift rounded-2xl bg-tile p-4" style={{ animationDelay: `${260 + i * 60}ms` }}>
                  <div className="flex items-center gap-2.5">
                    <AgentPic agent={a} size={35} />
                    <div className="min-w-0 flex-1">
                      <Link to={`/agent/${a.id}`} className="block truncate font-semibold hover:text-accent-600">{a.name} {a.ticker && <span className="text-text-tertiary">${a.ticker}</span>}</Link>
                      <div className="truncate text-[12px] text-text-tertiary">{c.wallet?.label} {short(c.wallet?.address)} · {fmt(toSol(c.perTradeLamports), 3)} SOL per trade</div>
                    </div>
                    <span className={cx("rounded-full px-2 py-1 text-[11px] font-semibold", c.status === "active" ? "bg-pos-bg text-pos" : c.status === "stopped" ? "bg-card text-text-tertiary" : "bg-[#f7b23b]/15 text-[#b37400]")}>{String(c.status).replace("_", " ")}</span>
                  </div>
                  <div className="mt-3"><Meter label="Used of limit" value={pctUsed} valueLabel={`${fmt(used, 3)} / ${fmt(lim, 2)} SOL`} tone={pctUsed >= 100 ? "warning" : "accent"} /></div>
                  <div className="mt-3 flex items-center justify-between text-[13px]">
                    <span className="text-text-tertiary">{c.trades ?? 0} trades · fees {solL(c.feesLamports ?? 0, 4)}</span>
                  </div>
                  <div className="mt-3 flex gap-1.5">
                    {c.status === "active"
                      ? <button onClick={() => setStop(c)} className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-xl bg-card text-[13px] font-semibold hover:bg-neg-bg hover:text-neg"><RiStopCircleLine className="size-3.5" />Stop</button>
                      : <button onClick={() => nav(`/agent/${a.id}?panel=copy`)} className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-xl bg-card text-[13px] font-semibold hover:bg-accent-50 hover:text-accent-700"><RiPlayCircleLine className="size-3.5" />Copy again</button>}
                    <button onClick={() => nav(`/agent/${a.id}`)} className="flex h-8 flex-1 items-center justify-center rounded-xl bg-card text-[13px] font-semibold hover:bg-tile-hover">Agent page</button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Card className="mt-3 p-3 sm:p-5" delay={300}>
        <CardTitle right={<PillTabs size="sm" ariaLabel="Trades filter" value={tab} onChange={setTab} options={[{ id: "all", label: "All" }, { id: "done", label: "Done" }, { id: "failed", label: "Failed" }]} />}>Copied trades</CardTitle>
        {d.data && !trades.length ? (
          <EmptyState icon={RiExchangeLine} title={allTrades.length ? "No trades of this type" : "No copied trades yet"}>Each trade of a copied agent shows up here with its transaction.</EmptyState>
        ) : (
          <div className="thin-scroll mt-3 overflow-x-auto">
            <table className="w-full min-w-[35.2rem] border-separate border-spacing-0 text-left text-[13px]">
              <thead><tr className="text-[12px] text-text-tertiary">{["When", "Agent", "Side", "Token", "SOL", "Fee", "Status", ""].map((h, i) => <th key={i} className="h-9 bg-tile px-2.5 font-medium first:rounded-l-xl last:rounded-r-xl">{h}</th>)}</tr></thead>
              <tbody>
                {trades.map((t) => (
                  <tr key={t.id} className="cm-row">
                    <td className="border-b border-line px-2.5 py-1.5 text-text-tertiary">{agoShort(t.ts)} ago</td>
                    <td className="border-b border-line px-2.5 py-1.5"><span className="flex items-center gap-1.5"><AgentPic agent={{ id: t.agent_id ?? t.agent_name, name: t.agent_name }} size={22} />{t.agent_name}</span></td>
                    <td className="border-b border-line px-2.5 py-1.5"><SideChip side={t.side} /></td>
                    <td className="border-b border-line px-2.5 py-1.5"><span className="flex items-center gap-1.5"><TokenIcon sym={t.symbol} mint={t.mint} size={21} />{t.symbol ? `$${t.symbol}` : short(t.mint)}</span></td>
                    <td className="border-b border-line px-2.5 py-1.5 tnum">{fmt(toSol(t.lamports), 4)}</td>
                    <td className="border-b border-line px-2.5 py-1.5 text-text-tertiary tnum">{solL(t.fee_lamports ?? 0, 4).replace(" SOL", "")}</td>
                    <td className="border-b border-line px-2.5 py-1.5">{!failed(t) ? <span className="rounded-full bg-pos-bg px-2 py-1 text-[11px] font-semibold text-pos">{t.status === "ok" ? "done" : t.status}</span> : <span className="rounded-full bg-neg-bg px-2 py-1 text-[11px] font-semibold text-neg" title={t.error}>failed{t.error ? ` · ${String(t.error).slice(0, 40)}` : ""}</span>}</td>
                    <td className="border-b border-line px-2.5 py-1.5 text-right">{t.explorer && <Hint label="View transaction"><a aria-label="View transaction" href={t.explorer} target="_blank" rel="noreferrer" className="inline-flex size-6.5 items-center justify-center rounded-full text-text-tertiary hover:bg-tile hover:text-accent-600"><RiExternalLinkLine className="size-3.5" /></a></Hint>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div id="pick" className="scroll-mt-28"><Leaderboard compact /></div>

      <Modal isOpen={!!stop} onOpenChange={(o) => !o && setStop(null)} role="alertdialog" size="sm">
        <ModalHeader tone="danger" title={`Stop copying ${stop?.agent?.name ?? ""}?`} description="New trades of this agent won't be repeated. Open copied positions stay in your wallet." />
        <ModalFooter>
          <Button variant="secondary" onClick={() => setStop(null)}>Keep copying</Button>
          <Button variant="danger" disabled={busy} onClick={() => void doStop()}>{busy ? "Stopping…" : "Stop"}</Button>
        </ModalFooter>
      </Modal>
    </>
  );
}
