// Portfolio: tier (USD of the platform token on all wallets), built-in SOL -> token buy,
// trading wallets: generate / import / deposit / withdraw / export (confirmed) / history.
import { useState } from "react";
import {
  RiWallet3Line, RiVipCrownLine, RiCoinsLine, RiFileCopyLine, RiAddLine, RiDownloadLine, RiArrowDownLine, RiArrowUpLine, RiHistoryLine, RiKey2Line, RiCheckLine, RiExternalLinkLine,
} from "@remixicon/react";
import { BarListCard } from "@/components/application/charts/bar-list-card";
import { Meter } from "@/components/base/meter/meter";
import { Modal, ModalHeader, ModalBody, ModalFooter } from "@/components/base/modal/modal";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import { NumberField } from "@/components/base/number-field/number-field";
import { Select, SelectItem } from "@/components/base/select/select";
import { toast } from "@/components/base/toast/toast";
import { api, toLamports } from "../lib/api";
import { useAuth } from "../lib/auth";
import { agoShort, fmt, short, solL, toSol, usePoll } from "../data";
import { Card, CardTitle, EmptyState, ErrorLine, Hint, TokenIcon } from "../ui/brand";
import { KpiCard } from "../ui/charts";
import { PageHead, PillBtn, SignInCard } from "../ui/Shell";
import { WalletPick, useWallets, type WalletV } from "../ui/wallets";
import { cx } from "@/utils/cx";

type Act = { kind: "deposit" | "withdraw" | "history" | "export"; w: WalletV } | null;

export default function Portfolio() {
  const { me, refresh } = useAuth();
  const wallets = useWallets(!!me);
  const [act, setAct] = useState<Act>(null);
  const [imp, setImp] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!me) return <SignInCard title="Portfolio" text="Sign in to create trading wallets. Your login wallet is only for signing in: trading runs from platform wallets you control and can export any time." />;
  const list = wallets.data?.wallets ?? [];
  const totalL = list.reduce((s, w) => s + (w.solLamports ?? 0), 0);
  const tokenCount = new Set(list.flatMap((w) => (w.tokens ?? []).map((t) => t.mint))).size;
  const t = me.tier;
  const tier = t?.tier;

  async function gen() {
    setBusy(true);
    try { await api("/v1/portfolio/wallets", { body: {} }); wallets.reload(); toast.success("New wallet created", { description: "Send SOL to its address to start." }); }
    catch (e) { toast.error("Could not create a wallet", { description: (e as Error).message }); }
    setBusy(false);
  }
  const reloadAll = () => { wallets.reload(); void refresh(); };

  return (
    <>
      <PageHead
        title="Portfolio"
        sub="Your login wallet only signs in. Trading runs from wallets you control and can export any time."
        actions={<>
          <PillBtn icon={RiDownloadLine} onClick={() => setImp(true)}>Import wallet</PillBtn>
          <PillBtn icon={RiAddLine} variant="brand" disabled={busy} onClick={() => void gen()}>New wallet</PillBtn>
        </>}
      />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard featured label="Total balance" value={toSol(totalL)} decimals={3} suffix="SOL" foot="Trading wallets" footValue={String(list.length)} icon={RiWallet3Line} delay={0} />
        <KpiCard label="$CHAINMIND held" value={t?.holdingsUsd ?? 0} decimals={2} prefix="$" foot="Tier" footValue={tier?.name ?? "–"} icon={RiVipCrownLine} iconTone="ink" delay={60} />
        <KpiCard label="Trading wallets" value={list.length} foot="Tokens held" footValue={String(tokenCount)} icon={RiCoinsLine} iconTone="violet" delay={120} />
        <KpiCard label="Active copies" value={me.activeCopies ?? 0} foot="Limit for your tier" footValue={tier ? (tier.copyAgents == null ? "unlimited" : `${tier.copyAgents} agent${tier.copyAgents === 1 ? "" : "s"}`) : "–"} icon={RiFileCopyLine} iconTone="violet" delay={180} />
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <TierCard wallets={list} onChange={reloadAll} />
        <div className="cm-in" style={{ animationDelay: "260ms" }}>
          {list.length && totalL > 0 ? (
            <BarListCard className="h-full rounded-[1rem] bg-card p-5 shadow-card" title="SOL by wallet" metricLabel="SOL" metric="value"
              items={list.map((w) => ({ label: `${w.label || "Wallet"} · ${short(w.address)}`, value: +toSol(w.solLamports).toFixed(4), icon: <TokenIcon sym="SOL" size={13} /> }))}
              format={(n) => `${fmt(n, n < 1 ? 4 : 2)}`} color="#ceb8ff" limit={6} />
          ) : (
            <Card className="flex h-full flex-col p-5"><CardTitle>SOL by wallet</CardTitle><div className="flex flex-1 items-center justify-center"><EmptyState icon={RiCoinsLine} title="No SOL yet">Create a wallet and send SOL to its address. Balances show up here in a few seconds.</EmptyState></div></Card>
          )}
        </div>
      </div>

      {/* wallets */}
      <Card className="mt-3 p-3 sm:p-5" delay={300}>
        <CardTitle>Trading wallets</CardTitle>
        <ErrorLine className="mt-3" e={wallets.error} />
        {wallets.data && !list.length ? (
          <EmptyState icon={RiWallet3Line} title="No wallets yet">Create one, then send SOL to its address. <button className="font-semibold text-accent-600 hover:underline" onClick={() => void gen()}>New wallet</button></EmptyState>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
            {list.map((w) => (
              <div key={w.id} className="rounded-2xl bg-tile p-4">
                <div className="flex items-start justify-between gap-2.5">
                  <div className="flex items-center gap-2.5">
                    <span className="bg-brand flex size-9 items-center justify-center rounded-full text-white"><RiWallet3Line className="size-4" /></span>
                    <div>
                      <div className="font-semibold">{w.label || "Wallet"}</div>
                      <button className="flex items-center gap-1 font-mono text-[12px] text-text-tertiary hover:text-accent-600" onClick={() => { void navigator.clipboard?.writeText(w.address); toast.success("Address copied"); }}>{short(w.address)}<RiFileCopyLine className="size-3" /></button>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-[20px] leading-none font-semibold tnum">{w.solLamports == null ? "–" : fmt(toSol(w.solLamports), 4)} <span className="text-[14px] text-text-tertiary">SOL</span></div>
                  </div>
                </div>
                {w.tokens && w.tokens.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {w.tokens.map((tk) => (
                      <span key={tk.mint} title={tk.mint} className="inline-flex h-6.5 items-center gap-1.5 rounded-full bg-card pr-2.5 pl-1 text-[12px] font-semibold"><TokenIcon sym={tk.symbol} mint={tk.mint} size={19} />{tk.uiAmount.toLocaleString("en-US")} {tk.symbol ? `$${tk.symbol}` : short(tk.mint)}</span>
                    ))}
                  </div>
                )}
                <div className="mt-3 grid grid-cols-4 gap-1.5">
                  {([["deposit", "Deposit", RiArrowDownLine], ["withdraw", "Withdraw", RiArrowUpLine], ["history", "History", RiHistoryLine], ["export", "Export", RiKey2Line]] as const).map(([k, l, I]) => (
                    <button key={k} onClick={() => setAct({ kind: k, w })} aria-label={l} className="flex h-9 items-center justify-center gap-1.5 rounded-xl bg-card text-[13px] font-semibold transition-colors hover:bg-accent-50 hover:text-accent-700 dark:hover:bg-accent-950">
                      <I className="size-3.5" /><span className="hidden sm:inline">{l}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {act && <WalletModal act={act} onClose={() => setAct(null)} onChange={wallets.reload} />}
      <ImportModal open={imp} onClose={() => setImp(false)} onDone={wallets.reload} />
    </>
  );
}

function TierCard({ wallets, onChange }: { wallets: WalletV[]; onChange: () => void }) {
  const me = usePoll<any>(() => api("/v1/me"), 0, [wallets.length]);
  const token = usePoll<any>(() => api("/v1/token"), 60_000);
  const [walletId, setWalletId] = useState("");
  const [sol, setSol] = useState(0.1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const t = me.data?.tier;
  async function buy() {
    setBusy(true); setErr(null);
    try {
      const r = await api("/v1/token/buy", { body: { walletId, lamports: toLamports(sol) } });
      toast.success("Bought $CHAINMIND", { description: `Tier now: ${r.tier?.tier?.name ?? "–"}.` });
      if (r.explorer) window.open(r.explorer, "_blank");
      me.reload(); onChange();
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  if (!t) return <Card className="p-5" delay={220}><CardTitle>Your tier</CardTitle><div className="mt-3 h-40 animate-pulse rounded-2xl bg-tile" /></Card>;
  const next = t.next;
  const tierPct = next && t.holdingsUsd != null ? Math.min(100, (t.holdingsUsd / next.minUsd) * 100) : 100;
  return (
    <Card className="p-5" delay={220}>
      <CardTitle right={<span className="flex items-center gap-1.5">{t.betaMode && <span className="rounded-full bg-tile px-2.5 py-1.5 text-[12px] font-semibold">beta</span>}<span className="rounded-full bg-accent-100 px-2.5 py-1.5 text-[12px] font-semibold text-accent-700 dark:bg-accent-950 dark:text-accent-300">{t.tier.name}</span></span>}>Your tier</CardTitle>
      {!t.betaMode && next && <div className="mt-3"><Meter label={`$${(t.holdingsUsd ?? 0).toFixed(2)} of $${next.minUsd} for ${next.name}`} value={tierPct} valueLabel={`${tierPct.toFixed(0)}%`} /></div>}
      <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        {t.tiers.map((x: any) => {
          const on = x.id === t.tier.id;
          return (
            <div key={x.id} className={cx("relative rounded-2xl p-3 transition-shadow", on ? "bg-brand text-white shadow-violet" : "bg-tile")}>
              {on && <span className="absolute top-3 right-3 flex size-5 items-center justify-center rounded-full bg-white text-accent-600"><RiCheckLine className="size-3.5" /></span>}
              <div className="text-[15px] font-semibold">{x.name}</div>
              <div className={cx("text-[13px]", on ? "text-white/80" : "text-text-tertiary")}>{x.minUsd ? `hold $${Number(x.minUsd).toLocaleString("en-US")}+` : "everyone"}</div>
              <ul className={cx("mt-2.5 flex flex-col gap-1 text-[13px]", on ? "text-white/90" : "text-text-secondary")}>
                <li>Copy {x.copyAgents ?? "unlimited"} agent{x.copyAgents === 1 ? "" : "s"}</li>
                <li>Copy fee {x.copyFeeBps / 100}%</li>
                <li>Platform fee {x.platformFeeBps / 100}% on your agents</li>
              </ul>
            </div>
          );
        })}
      </div>
      {t.betaMode ? (
        <p className="mt-3 rounded-2xl bg-tile p-3 text-[13px] text-text-secondary">The $CHAINMIND token is not live yet. During the beta your tier is set by the team.</p>
      ) : (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-text-tertiary">
            {t.price?.usd ? <span>Price ${t.price.usd.toPrecision(4)}</span> : null}
            {token.data?.ca && <span>Token <button className="font-mono text-accent-600 hover:underline" onClick={() => { void navigator.clipboard?.writeText(token.data.ca); toast.success("Token address copied"); }}>{short(token.data.ca)}</button></span>}
          </div>
          <div className="mt-3 flex flex-col gap-2.5 rounded-2xl border border-line p-3 sm:flex-row sm:items-end">
            <div className="flex-1"><WalletPick label="From wallet" wallets={wallets} value={walletId} onChange={setWalletId} /></div>
            <div className="sm:w-40"><NumberField label="Buy $CHAINMIND, SOL" value={sol} onChange={setSol} minValue={0} step={0.01} formatOptions={{ maximumFractionDigits: 3 }} /></div>
            <PillBtn icon={RiVipCrownLine} variant="brand" disabled={busy || !walletId || !(sol > 0)} onClick={() => void buy()}>{busy ? "Swapping…" : "Buy"}</PillBtn>
          </div>
          <ErrorLine className="mt-2" e={err} />
        </>
      )}
    </Card>
  );
}

function ImportModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [key, setKey] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true); setErr(null);
    try { await api("/v1/portfolio/wallets/import", { body: { privateKey: key.trim() } }); setKey(""); onClose(); onDone(); toast.success("Wallet imported"); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <Modal isOpen={open} onOpenChange={(o) => !o && onClose()} size="sm">
      <ModalHeader title="Import a wallet" description="Paste a private key (base58 or byte array). It is encrypted on our server and you can export it again any time." />
      <ModalBody><Input aria-label="Private key" type="password" placeholder="Private key" value={key} onChange={setKey} autoComplete="off" /><ErrorLine className="mt-3" e={err} /></ModalBody>
      <ModalFooter><Button variant="secondary" onClick={onClose}>Cancel</Button><Button disabled={busy || key.trim().length < 40} onClick={() => void go()}>{busy ? "Importing…" : "Import"}</Button></ModalFooter>
    </Modal>
  );
}

function WalletModal({ act, onClose, onChange }: { act: NonNullable<Act>; onClose: () => void; onChange: () => void }) {
  const { kind, w } = act;
  const titles = { deposit: "Deposit", withdraw: "Withdraw", history: "History", export: "Export private key" };
  return (
    <Modal isOpen onOpenChange={(o) => !o && onClose()} size={kind === "history" ? "lg" : "sm"}>
      <ModalHeader title={`${titles[kind]} · ${w.label || "Wallet"}`} tone={kind === "export" ? "danger" : "default"}
        description={kind === "deposit" ? "Send SOL or tokens to this address. Balances update in a few seconds." : kind === "withdraw" ? "Send SOL or a token to any Solana address." : kind === "export" ? "Anyone with this key controls the wallet. Never share it. To confirm, type the wallet address." : "Platform events and onchain transfers."} />
      {kind === "deposit" && <>
        <ModalBody>
          <div className="flex flex-col items-center gap-3">
            <span className="bg-brand flex size-13 items-center justify-center rounded-2xl text-white"><RiArrowDownLine className="size-6" /></span>
            <button className="w-full rounded-xl bg-tile p-2.5 text-center font-mono text-[12px] break-all hover:bg-tile-hover" onClick={() => { void navigator.clipboard?.writeText(w.address); toast.success("Address copied"); }}>{w.address}</button>
            <span className="text-[12px] text-text-tertiary">Tap the address to copy it.</span>
          </div>
        </ModalBody>
        <ModalFooter><Button variant="secondary" onClick={onClose}>Close</Button></ModalFooter>
      </>}
      {kind === "withdraw" && <Withdraw w={w} onClose={onClose} onDone={onChange} />}
      {kind === "export" && <Export w={w} onClose={onClose} />}
      {kind === "history" && <><ModalBody><History w={w} /></ModalBody><ModalFooter><Button variant="secondary" onClick={onClose}>Close</Button></ModalFooter></>}
    </Modal>
  );
}

function Withdraw({ w, onClose, onDone }: { w: WalletV; onClose: () => void; onDone: () => void }) {
  const [to, setTo] = useState("");
  const [mint, setMint] = useState("sol");
  const [amt, setAmt] = useState<number>(NaN);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<any>(null);
  const tok = w.tokens?.find((t) => t.mint === mint);
  const avail = mint === "sol" ? `${fmt(toSol(w.solLamports), 4)} SOL` : `${tok?.uiAmount.toLocaleString("en-US")} ${tok?.symbol ? "$" + tok.symbol : ""}`;
  async function go(max = false) {
    setBusy(true); setErr(null);
    try {
      const amount = max ? "max" : mint !== "sol" ? String(BigInt(Math.round(amt * 10 ** (tok?.decimals ?? 0)))) : String(toLamports(amt));
      setOk(await api(`/v1/portfolio/wallets/${w.id}/withdraw`, { body: { to: to.trim(), mint: mint === "sol" ? null : mint, amount } }));
      onDone();
      // the RPC may still return the pre-transfer balance for a while (seen up to ~10 s on mainnet)
      setTimeout(onDone, 4000); setTimeout(onDone, 12000);
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  return (
    <>
      <ModalBody>
        {ok ? <div className="cm-in rounded-2xl bg-pos-bg p-3 text-[13px] text-pos">Sent. <a className="font-semibold underline" href={ok.explorer} target="_blank" rel="noreferrer">View transaction</a></div> : (
          <div className="flex flex-col gap-3">
            <Input label="To address" placeholder="Solana address" value={to} onChange={setTo} />
            <Select label="Asset" selectedKey={mint} onSelectionChange={(k) => setMint(String(k))} triggerClassName="w-full" popoverClassName="w-(--trigger-width)" className="w-full">
              <SelectItem id="sol" textValue="SOL"><span className="flex items-center gap-2"><TokenIcon sym="SOL" size={16} />SOL</span></SelectItem>
              {(w.tokens ?? []).map((t) => <SelectItem key={t.mint} id={t.mint} textValue={t.symbol ?? t.mint}><span className="flex items-center gap-2"><TokenIcon sym={t.symbol} mint={t.mint} size={16} />{t.symbol ? `$${t.symbol}` : short(t.mint)} <span className="text-text-tertiary">({t.uiAmount.toLocaleString("en-US")})</span></span></SelectItem>)}
            </Select>
            <NumberField label="Amount" value={amt} onChange={setAmt} minValue={0} formatOptions={{ maximumFractionDigits: 9 }} hint={`Available ${avail}`} />
            <ErrorLine e={err} />
          </div>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>Close</Button>
        {!ok && <>
          <Button variant="secondary" disabled={busy || to.trim().length < 32} onClick={() => void go(true)}>Withdraw all</Button>
          <Button disabled={busy || to.trim().length < 32 || !(amt > 0)} onClick={() => void go()}>{busy ? "Sending…" : "Withdraw"}</Button>
        </>}
      </ModalFooter>
    </>
  );
}

function Export({ w, onClose }: { w: WalletV; onClose: () => void }) {
  const [confirm, setConfirm] = useState("");
  const [key, setKey] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function go() { setErr(null); try { setKey((await api(`/v1/portfolio/wallets/${w.id}/export`, { body: { confirmAddress: confirm.trim() } })).privateKey); } catch (e) { setErr((e as Error).message); } }
  return (
    <>
      <ModalBody>
        {!key ? <><Input aria-label="Wallet address" value={confirm} onChange={setConfirm} placeholder={w.address} autoComplete="off" /><ErrorLine className="mt-3" e={err} /></>
          : <button className="w-full rounded-xl bg-neg-bg p-2.5 text-left font-mono text-[12px] break-all text-neg" onClick={() => { void navigator.clipboard?.writeText(key); toast.success("Private key copied"); }}>{key}</button>}
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>Close</Button>
        {!key && <Button variant="danger" disabled={confirm.trim() !== w.address} onClick={() => void go()}>Show private key</Button>}
      </ModalFooter>
    </>
  );
}

function History({ w }: { w: WalletV }) {
  const h = usePoll<any>(() => api(`/v1/portfolio/wallets/${w.id}/history`), 0, [w.id]);
  if (!h.data) return h.error ? <ErrorLine e={h.error} /> : <div className="h-32 animate-pulse rounded-2xl bg-tile" />;
  const rows = [...h.data.events.map((e: any) => ({ ...e, src: "platform" })), ...h.data.onchain.map((e: any) => ({ ...e, src: "chain" }))].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  if (!rows.length) return <EmptyState icon={RiHistoryLine} title="No activity yet">Deposits, withdrawals, copy trades and buys show up here.</EmptyState>;
  return (
    <ul className="thin-scroll flex max-h-[24rem] flex-col overflow-y-auto">
      {rows.map((e: any, i: number) => (
        <li key={i} className="flex items-center gap-2.5 border-b border-line py-2.5 text-[13px] last:border-0">
          <span className="w-28 shrink-0 capitalize">{String(e.kind).replace(/_/g, " ")}</span>
          <span className="min-w-0 flex-1 truncate tnum" title={e.note ?? ""}>{e.amount_lamports ? solL(e.amount_lamports, 4) : e.token_amount ?? ""}{e.note ? <span className="text-text-tertiary"> · {e.note}</span> : null}</span>
          <span className="shrink-0 text-text-tertiary">{e.ts ? `${agoShort(e.ts)} ago` : "–"}</span>
          <span className={cx("shrink-0 rounded-full px-1.5 text-[11px] font-semibold", e.status === "ok" || e.status === "done" || e.status === "confirmed" ? "bg-pos-bg text-pos" : e.status === "failed" ? "bg-neg-bg text-neg" : "bg-tile text-text-tertiary")}>{e.status ?? e.src}</span>
          {e.explorer ? <Hint label="View transaction"><a href={e.explorer} target="_blank" rel="noreferrer" aria-label="View transaction" className="text-text-tertiary hover:text-accent-600"><RiExternalLinkLine className="size-3.5" /></a></Hint> : <span className="w-3.5" />}
        </li>
      ))}
    </ul>
  );
}
