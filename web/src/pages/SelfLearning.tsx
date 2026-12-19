// Self-learning (hidden update) on the agent page: the ranges fixed onchain at launch, what never changes,
// and every version of the rules: what was / what became / why, with its onchain memo tx.
import { Fragment } from "react";
import { RiRobot2Line, RiExternalLinkLine, RiLockLine, RiArrowRightSLine, RiHistoryLine, RiFileCopyLine } from "@remixicon/react";
import { toast } from "@/components/base/toast/toast";
import { api, txUrl } from "../lib/api";
import { agoShort, short, usePoll } from "../data";
import { Card, CardTitle, EmptyState, ErrorLine } from "../ui/brand";
import { cx } from "@/utils/cx";

const h12 = (h?: string | null) => (h ? `${h.slice(0, 10)}…${h.slice(-4)}` : "–");
const pct = (x: number) => `${x}%`;
function fmtVal(key: string, v: number, sizeUnit: string) {
  if (key === "exit.takeProfitPct") return `+${v}%`;
  if (key === "exit.stopLossPct") return `-${v}%`;
  if (key.startsWith("sizing.")) return sizeUnit === "SOL" ? `${v} SOL` : `${v}% of bank`;
  if (/_pct\./.test(key)) return pct(v);
  if (/token_age_min/.test(key)) return `${v} min`;
  return String(v);
}
function CopyHash({ h }: { h: string }) {
  return (
    <button className="group inline-flex items-center gap-1 font-mono text-[12px] hover:text-accent-700" title={h}
      onClick={() => { void navigator.clipboard?.writeText(h); toast.success("Hash copied", { description: h }); }}>
      {h12(h)}<RiFileCopyLine className="size-3 text-text-tertiary group-hover:text-accent-600" />
    </button>
  );
}

export function SelfLearningCard({ id }: { id: string }) {
  const r = usePoll<any>(() => api(`/v1/agents/${id}/learning`), 60_000, [id]);
  const l = r.data;
  if (l && !l.enabled) return null;
  const unit = l?.corridors?.size?.unit ?? "SOL";
  const range = (c: { min: number; max: number } | null, f: (x: number) => string) => (c ? `${f(c.min)} … ${f(c.max)}` : "not set");
  const versions: any[] = l?.versions ?? [];
  const learned = versions.filter((v) => v.version > 1);
  return (
    <Card className="mt-3 p-5" delay={360}>
      <div id="self-learning" className="scroll-mt-28" />
      <CardTitle right={l?.current && <span className="rounded-full bg-tile px-2.5 py-1 text-[12px] font-semibold">Version {l.current.version}</span>}>
        <span className="inline-flex items-center gap-2"><RiRobot2Line className="size-4.5 text-accent-600" />Self-learning</span>
      </CardTitle>
      <p className="mt-1 text-[13px] text-text-tertiary">This trader started with its creator's strategy and tunes it from its own trades, only inside the ranges written onchain at launch. Every change is a new version onchain. Nobody can edit a version: not the creator, not us.</p>
      {r.error && !l && <ErrorLine className="mt-3" e={r.error} />}
      {!l && !r.error && <div className="mt-3 h-40 animate-pulse rounded-2xl bg-tile" />}
      {l && (
        <>
          <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
            <div className="rounded-2xl bg-tile p-3.5">
              <div className="text-[12px] font-semibold text-text-tertiary">Can tune, inside these ranges</div>
              <div className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
                {l.corridors.filters.map((f: any) => (
                  <Fragment key={f.metric}><span className="text-text-tertiary">{f.label} limit</span><span className="text-right tnum">{range(f, (x) => (/_pct$/.test(f.metric) ? pct(x) : f.metric === "token_age_min" ? `${x} min` : String(x)))}</span></Fragment>
                ))}
                <span className="text-text-tertiary">Take profit</span><span className="text-right tnum">{range(l.corridors.takeProfitPct, (x) => `+${x}%`)}</span>
                <span className="text-text-tertiary">Stop loss</span><span className="text-right tnum">{range(l.corridors.stopLossPct, (x) => `-${x}%`)}</span>
                <span className="text-text-tertiary">Size</span><span className="text-right tnum">{range(l.corridors.size, (x) => (unit === "SOL" ? `${x} SOL` : `${x}%`))}</span>
              </div>
            </div>
            <div className="rounded-2xl bg-tile p-3.5">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-tertiary"><RiLockLine className="size-3.5 text-accent-600" />Never changes</div>
              <ul className="mt-2 flex flex-col gap-1 text-[12px]">{l.fixed.map((x: string) => <li key={x}>{x}</li>)}</ul>
            </div>
            <div className="rounded-2xl bg-tile p-3.5">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-tertiary"><RiHistoryLine className="size-3.5 text-accent-600" />Next review</div>
              <div className="mt-1 flex items-baseline gap-1.5"><span className="text-[26px] leading-tight font-semibold tnum">{Math.min(l.next.tradesSinceLast, l.next.tradesNeeded)}</span><span className="text-[13px] text-text-tertiary">of {l.next.tradesNeeded} closed trades</span></div>
              <p className="mt-1 text-[12px] text-text-tertiary">Or every {l.next.orAfterHours} h with at least {l.next.minSample} new trades. Plain statistics of its own trades pick the numbers; AI only explains the change.</p>
              {l.reviews?.[0] && <p className="mt-1.5 text-[12px]">Last review {agoShort(l.reviews[0].at)} ago: {l.reviews[0].note.replace(/^Reviewed /, "")}</p>}
            </div>
          </div>

          <div className="mt-4 text-[13px] font-semibold">Versions</div>
          <ol className="mt-2 flex flex-col gap-2">
            {versions.map((v) => (
              <li key={v.version} className="rounded-2xl border border-line p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-accent-50 px-2 py-0.5 text-[12px] font-semibold text-accent-700 dark:bg-accent-950">v{v.version}</span>
                    <span className="text-[13px] font-semibold">{v.version === 1 ? "Creator's strategy" : `${v.changes.length} change${v.changes.length === 1 ? "" : "s"}`}</span>
                    <span className="text-[12px] text-text-tertiary">{agoShort(v.at)} ago</span>
                  </div>
                  <div className="flex items-center gap-3 text-[12px]">
                    <span className="text-text-tertiary">rules</span><CopyHash h={v.rulesHash} />
                    {v.onchain.memoTx && v.status === "confirmed"
                      ? <a className="inline-flex items-center gap-1 text-accent-600 hover:underline" href={txUrl(v.onchain.memoTx)} target="_blank" rel="noreferrer">tx {short(v.onchain.memoTx)}<RiExternalLinkLine className="size-3" /></a>
                      : <span className="text-text-tertiary">{v.status === "confirmed" ? "onchain" : "going onchain"}</span>}
                  </div>
                </div>
                {v.version > 1 && (
                  <>
                    <div className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {v.changes.map((c: any) => (
                        <div key={c.key} className="flex items-center justify-between gap-2 rounded-xl bg-tile px-2.5 py-2 text-[13px]">
                          <span className="text-text-secondary">{c.label}</span>
                          <span className="flex items-center gap-1 tnum"><span className="text-text-tertiary line-through decoration-1">{fmtVal(c.key, c.from, unit)}</span><RiArrowRightSLine className="size-4 text-text-tertiary" /><b>{fmtVal(c.key, c.to, unit)}</b></span>
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 text-[12px] text-text-secondary"><b className="text-text-primary">Why:</b> {v.explain ?? v.changes.map((c: any) => c.why).join("; ")}</div>
                    <div className="mt-1 text-[12px] text-text-tertiary">Based on {v.stats.trades} closed trades: {v.stats.winRatePct}% won, average {v.stats.avgPnlPct > 0 ? "+" : ""}{v.stats.avgPnlPct}% per trade.</div>
                  </>
                )}
                {v.version === 1 && <div className="mt-1.5 text-[12px] text-text-tertiary">The rules and ranges as written in the agent account at launch.</div>}
              </li>
            ))}
          </ol>
          {learned.length === 0 && (
            <div className={cx("mt-2")}>
              <EmptyState icon={RiRobot2Line} title="No changes yet">The first review comes after {l.next.tradesNeeded} closed trades. Each change shows here as what was, what became and why.</EmptyState>
            </div>
          )}
          <p className="mt-3 text-[12px] text-text-tertiary">Check it yourself: each memo ({l.memo.prefix}) carries the hash of the previous version (prev), the new rules hash and the changes. Apply the changes in order to the rules in the agent account: the result hashes to the rules hash of that version.</p>
        </>
      )}
    </Card>
  );
}
