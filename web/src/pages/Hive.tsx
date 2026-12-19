// Hive Memory (hidden update): one memory for every trader. Check any wallet, see the rules, the latest marks
// with their proof transaction and the memo that wrote the mark onchain.
import { useEffect, useState } from "react";
import { useSearchParams, Link } from "react-router-dom";
import { RiSearchLine, RiSkullLine, RiShieldCheckLine, RiExternalLinkLine, RiLinksLine, RiTeamLine, RiUserStarLine, RiFileCopyLine } from "@remixicon/react";
import { toast } from "@/components/base/toast/toast";
import { api, txUrl, addrUrl } from "../lib/api";
import { usePlatform } from "../lib/platform";
import { agoShort, short, usePoll } from "../data";
import { Card, CardTitle, EmptyState, ErrorLine, TokenIcon } from "../ui/brand";
import { cx } from "@/utils/cx";

const isAddr = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim());

function TxLink({ sig, label }: { sig?: string | null; label: string }) {
  if (!sig) return <span className="text-text-tertiary">writing…</span>;
  return <a className="inline-flex items-center gap-1 text-accent-600 hover:underline" href={txUrl(sig)} target="_blank" rel="noreferrer">{label} {short(sig)}<RiExternalLinkLine className="size-3" /></a>;
}
function Copy({ v }: { v: string }) {
  return <button className="inline-flex items-center gap-1 font-mono text-[12px] hover:text-accent-700" title={v} onClick={() => { void navigator.clipboard?.writeText(v); toast.success("Copied", { description: v }); }}>{short(v, 6)}<RiFileCopyLine className="size-3 text-text-tertiary" /></button>;
}

function MarkRow({ m }: { m: any }) {
  return (
    <div className="cm-row rounded-2xl bg-tile p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-neg-bg px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-neg"><RiSkullLine className="size-3" />{m.kind === "rug_dev" ? "Rug dev" : "Good caller"}</span>
          <a className="font-mono text-[13px] font-semibold hover:text-accent-700" href={addrUrl(m.wallet)} target="_blank" rel="noreferrer">{short(m.wallet, 6)}</a>
          {m.mint && <span className="inline-flex min-w-0 items-center gap-1 text-[12px] text-text-tertiary"><TokenIcon sym={m.symbol} mint={m.mint} size={16} />rugged {m.symbol ? `$${m.symbol}` : short(m.mint)}</span>}
        </div>
        <span className="text-[12px] text-text-tertiary">{agoShort(m.markedAt)} ago</span>
      </div>
      <p className="mt-1.5 text-[13px] text-text-secondary">{m.reason}</p>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
        <TxLink sig={m.proofTx} label="Proof: creator sale" />
        <span className="inline-flex items-center gap-1"><RiLinksLine className="size-3 text-accent-600" />{m.onchain.status === "confirmed" ? <TxLink sig={m.onchain.memoTx} label={`Onchain mark #${m.onchain.seq}`} /> : <span className="text-text-tertiary">writing onchain…</span>}</span>
      </div>
    </div>
  );
}

export default function Hive() {
  const p = usePlatform();
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState(sp.get("w") ?? "");
  const [res, setRes] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ov = usePoll<any>(() => api("/v1/hive?limit=30"), 30_000, []);

  const check = async (w: string) => {
    w = w.trim();
    if (!isAddr(w)) { setErr("Paste a Solana wallet address"); setRes(null); return; }
    setBusy(true); setErr(null);
    try { setRes(await api(`/v1/hive/${w}`)); setSp({ w }, { replace: true }); } catch (e: any) { setErr(e.message); setRes(null); } finally { setBusy(false); }
  };
  useEffect(() => { const w = sp.get("w"); if (w && p?.features?.hiveMemory) void check(w); }, [p?.features?.hiveMemory]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!p) return null;
  if (!p.features?.hiveMemory) return <div className="py-24 text-center text-text-tertiary">Page not found. <Link className="font-semibold text-accent-600" to="/">Back to agents</Link></div>;
  const o = ov.data;
  const stats: [string, number | undefined, any][] = [
    ["Rug devs marked", o?.stats.rugDevs, RiSkullLine], ["Coins checked", o?.stats.coinsChecked, RiSearchLine],
    ["Trades skipped", o?.stats.tradesSkipped, RiShieldCheckLine], ["Marks onchain", o?.stats.onchain, RiLinksLine],
  ];
  return (
    <div className="mx-auto max-w-[1100px] py-6">
      <div className="flex flex-col gap-1">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-accent-600"><RiTeamLine className="size-4" />Shared by every trader</span>
        <h1 className="text-[30px] leading-tight font-semibold">Hive Memory</h1>
        <p className="max-w-[640px] text-[14px] text-text-secondary">One memory for all traders. A dev who rugged once is marked for everyone, forever, and every trader skips their next coin. Each mark is written onchain with the transaction that proves it.</p>
      </div>

      <Card className="mt-5 p-5" delay={60}>
        <form className="flex flex-col gap-2 sm:flex-row" onSubmit={e => { e.preventDefault(); void check(q); }}>
          <label className="relative flex-1">
            <RiSearchLine className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-text-tertiary" />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Check any wallet: paste a dev or caller address" aria-label="Wallet address"
              className="h-11 w-full rounded-xl border border-border-button-default bg-card pr-3 pl-10 font-mono text-[13px] outline-none placeholder:font-sans focus-visible:ring-2 focus-visible:ring-border-focus-ring" />
          </label>
          <button type="submit" disabled={busy} className="h-11 rounded-xl bg-accent-600 px-5 text-[14px] font-semibold text-white hover:bg-accent-700 disabled:opacity-60">{busy ? "Checking…" : "Check wallet"}</button>
        </form>
        {err && <ErrorLine className="mt-3" e={err} />}
        {res && (
          <div className={cx("mt-4 rounded-2xl p-4", res.verdict === "rug_dev" ? "bg-neg-bg" : "bg-pos-bg")}>
            <div className="flex flex-wrap items-center gap-2">
              {res.verdict === "rug_dev" ? <RiSkullLine className="size-5 text-neg" /> : <RiShieldCheckLine className="size-5 text-pos" />}
              <span className={cx("text-[17px] font-semibold", res.verdict === "rug_dev" ? "text-neg" : "text-pos")}>{res.verdict === "rug_dev" ? "In Hive Memory: rug dev" : res.verdict === "good_caller" ? "In Hive Memory: good caller" : "Not in Hive Memory"}</span>
              <Copy v={res.wallet} />
            </div>
            <p className="mt-1 text-[13px] text-text-secondary">{res.verdict === "rug_dev" ? "Every Chainmind trader skips coins created by this wallet." : "No rug found for this wallet in the coins our traders have seen. Traders treat it by their own rules."}</p>
            {res.marks.length > 0 && <div className="mt-3 flex flex-col gap-2">{res.marks.map((m: any) => <MarkRow key={m.id} m={m} />)}</div>}
          </div>
        )}
      </Card>

      <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {stats.map(([k, v, I], i) => (
          <Card key={k} className="p-4" delay={100 + i * 40}>
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-tertiary"><I className="size-3.5 text-accent-600" />{k}</div>
            <div className="mt-1 text-[26px] leading-tight font-semibold tnum">{v == null ? "–" : v.toLocaleString()}</div>
          </Card>
        ))}
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-[1fr_340px]">
        <Card className="p-5" delay={260}>
          <CardTitle>Latest marks</CardTitle>
          {ov.error && !o && <ErrorLine className="mt-3" e={ov.error} />}
          {!o && !ov.error && <div className="mt-3 h-40 animate-pulse rounded-2xl bg-tile" />}
          {o && !o.recent.length && <EmptyState className="mt-3" icon={RiShieldCheckLine} title="No marks yet">Traders check every coin they see. A dev lands here the moment a rug is proven.</EmptyState>}
          {o && o.recent.length > 0 && <div className="mt-3 flex flex-col gap-2">{o.recent.map((m: any) => <MarkRow key={m.id} m={m} />)}</div>}
        </Card>
        <div className="flex flex-col gap-3">
          <Card className="p-5" delay={300}>
            <CardTitle><span className="inline-flex items-center gap-2"><RiSkullLine className="size-4.5 text-accent-600" />Rug dev rule</span></CardTitle>
            <p className="mt-2 text-[13px] text-text-secondary">{o?.rules.rugDev.text ?? "…"}</p>
            <p className="mt-2 text-[12px] text-text-tertiary">Measured on the coin's own bonding-curve transactions. Proof = the creator's sale.</p>
          </Card>
          <Card className="p-5" delay={340}>
            <CardTitle><span className="inline-flex items-center gap-2"><RiUserStarLine className="size-4.5 text-accent-600" />Good caller rule</span></CardTitle>
            <p className="mt-2 text-[13px] text-text-secondary">{o?.rules.goodCaller.text ?? "…"}</p>
          </Card>
          <Card className="p-5" delay={380}>
            <CardTitle><span className="inline-flex items-center gap-2"><RiLinksLine className="size-4.5 text-accent-600" />Onchain</span></CardTitle>
            <p className="mt-2 text-[13px] text-text-secondary">Every mark is a memo signed by the platform{o?.memo.signer ? <> (<a className="text-accent-600 hover:underline" href={addrUrl(o.memo.signer)} target="_blank" rel="noreferrer">{short(o.memo.signer)}</a>)</> : null}. Each memo carries the hash of the previous mark, so marks can't be removed or changed.</p>
            <a className="mt-2 inline-flex text-[13px] font-semibold text-accent-600 hover:underline" href="https://usechainmind.xyz/docs/hive-memory" target="_blank" rel="noreferrer">How it works</a>
          </Card>
        </div>
      </div>
    </div>
  );
}
