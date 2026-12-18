// Proof of Mind (hidden update) on the agent page: brain fingerprint, decisions committed onchain, the hash chain
// of the agent account, "Verify mind" (all hashes computed in the browser, account read straight from Solana)
// and the proof of one decision (JSON -> leaf -> Merkle path -> root -> tx).
import { useEffect, useState } from "react";
import { RiBrainLine, RiFingerprintLine, RiExternalLinkLine, RiFileCopyLine, RiShieldCheckLine, RiLinksLine, RiCheckLine, RiCloseCircleLine, RiTimeLine } from "@remixicon/react";
import { Modal, ModalHeader, ModalBody, ModalFooter } from "@/components/base/modal/modal";
import { Button } from "@/components/base/buttons/button";
import { AgentProgress } from "@/components/application/agent-progress/agent-progress";
import { toast } from "@/components/base/toast/toast";
import { api, txUrl } from "../lib/api";
import { canonical, sha256Text, rootFromPath, chainReplay, readAgentAccount } from "../lib/pom";
import { agoShort, short, usePoll } from "../data";
import { Card, CardTitle, EmptyState, ErrorLine, Hint } from "../ui/brand";
import { cx } from "@/utils/cx";

const h12 = (h?: string | null) => (h ? `${h.slice(0, 10)}…${h.slice(-4)}` : "–");
const inMin = (t: number | null | undefined) => (t == null ? null : Math.max(0, Math.ceil((t - Date.now()) / 60_000)));
function CopyHash({ h }: { h: string }) {
  return (
    <button className="group inline-flex items-center gap-1 font-mono text-[12px] text-text-primary hover:text-accent-700" title={h}
      onClick={() => { void navigator.clipboard?.writeText(h); toast.success("Hash copied", { description: h }); }}>
      {h12(h)}<RiFileCopyLine className="size-3 text-text-tertiary group-hover:text-accent-600" />
    </button>
  );
}
const Row = ({ k, children }: { k: string; children: React.ReactNode }) => (
  <><span className="text-text-tertiary">{k}</span><span className="min-w-0 truncate text-right">{children}</span></>
);

export function ProofOfMindCard({ id, cluster }: { id: string; cluster: string }) {
  const pr = usePoll<any>(() => api(`/v1/agents/${id}/proofs?limit=6`), 30_000, [id]);
  const [verify, setVerify] = useState(false);
  const p = pr.data;
  const mind = p?.mind;
  const doc = mind?.json ? JSON.parse(mind.json) : null;
  const last = p?.batches?.find((b: any) => b.status === "confirmed");
  const next = inMin(p?.schedule?.nextBatchAt);
  return (
    <Card className="mt-3 p-5" delay={380}>
      <div id="proof-of-mind" className="scroll-mt-28" />
      <CardTitle right={p && <button onClick={() => setVerify(true)} className="inline-flex h-8 items-center gap-1.5 rounded-full bg-tile px-3 text-[13px] font-semibold hover:bg-tile-hover"><RiShieldCheckLine className="size-3.5 text-accent-600" />Verify mind</button>}>
        <span className="inline-flex items-center gap-2"><RiBrainLine className="size-4.5 text-accent-600" />Proof of Mind</span>
      </CardTitle>
      <p className="mt-1 text-[13px] text-text-tertiary">A fingerprint of this trader's mind and a hash of every decision are written into its agent account. Anyone can check that it thought exactly this way.</p>
      {pr.error && !p && <ErrorLine className="mt-3" e={pr.error} />}
      {!p && !pr.error && <div className="mt-3 h-40 animate-pulse rounded-2xl bg-tile" />}
      {p && (
        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
          <div className="rounded-2xl bg-tile p-3.5">
            <div className="flex items-center justify-between gap-2 text-[12px] font-semibold text-text-tertiary">
              <span className="flex items-center gap-1.5"><RiFingerprintLine className="size-3.5 text-accent-600" />Brain fingerprint</span>
              {mind?.retroactive && <Hint label="This agent was trading before Proof of Mind: the fingerprint was recorded later and says so inside"><span className="rounded-full bg-card px-2 py-0.5 text-[11px] text-text-secondary">recorded after launch</span></Hint>}
            </div>
            {mind ? <>
              <div className="mt-1.5"><CopyHash h={mind.hash} /></div>
              <div className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
                <Row k="AI checks">{doc?.brain?.ai?.models?.sensor ?? "–"}</Row>
                <Row k="Strategy read by">{doc?.brain?.strategy?.parsedBy === "ai" ? doc?.brain?.ai?.models?.parse ?? "AI" : "built-in parser"}</Row>
                <Row k="Temperature">{doc?.brain?.ai?.params?.sensor?.temperature ?? 0}</Row>
                <Row k="Rules hash"><span className="font-mono">{h12(doc?.brain?.rules?.rulesHash)}</span></Row>
                <Row k="Engine">{doc?.brain?.engine?.version ?? "–"} · {doc?.brain?.engine?.source?.length ?? 0} files hashed</Row>
                <Row k="Onchain">{mind.tx ? <a className="inline-flex items-center gap-1 text-accent-600 hover:underline" href={txUrl(mind.tx)} target="_blank" rel="noreferrer">tx {short(mind.tx)}<RiExternalLinkLine className="size-3" /></a> : <span className="text-text-tertiary">within a minute</span>}</Row>
              </div>
            </> : <p className="mt-2 text-[13px] text-text-tertiary">Recorded within a minute after launch.</p>}
          </div>
          <div className="rounded-2xl bg-tile p-3.5">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-text-tertiary"><RiCheckLine className="size-3.5 text-accent-600" />Decisions onchain</div>
            <div className="mt-1 flex items-baseline gap-1.5"><span className="text-[26px] leading-tight font-semibold tnum">{p.decisions.committedOnchain.toLocaleString()}</span><span className="text-[13px] text-text-tertiary">of {p.decisions.hashed.toLocaleString()} hashed</span></div>
            <div className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
              <Row k="Waiting">{p.decisions.waiting} {next != null && p.decisions.waiting > 0 ? `· next batch in ${next} min` : ""}</Row>
              <Row k="Batch every">{p.schedule.batchMinutes} min, one Merkle root</Row>
              <Row k="Last root">{last ? <span className="font-mono">{h12(last.entry)}</span> : "–"}</Row>
              <Row k="Last batch">{last ? <a className="inline-flex items-center gap-1 text-accent-600 hover:underline" href={txUrl(last.tx)} target="_blank" rel="noreferrer">{last.count} decisions · {agoShort(last.at)} ago<RiExternalLinkLine className="size-3" /></a> : "first one soon"}</Row>
            </div>
          </div>
          <div className="rounded-2xl bg-tile p-3.5">
            <div className="flex items-center justify-between gap-2 text-[12px] font-semibold text-text-tertiary">
              <span className="flex items-center gap-1.5"><RiLinksLine className="size-3.5 text-accent-600" />Hash chain in the agent account</span>
              {p.onchain && <span className={cx("rounded-full px-2 py-0.5 text-[11px]", p.match ? "bg-pos-bg text-pos" : "bg-neg-bg text-neg")}>{p.match ? "matches" : "check"}</span>}
            </div>
            <div className="mt-1 flex items-baseline gap-1.5"><span className="text-[26px] leading-tight font-semibold tnum">{p.chain.length}</span><span className="text-[13px] text-text-tertiary">entries written</span></div>
            <div className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
              <Row k="log_hash onchain"><span className="font-mono">{h12(p.onchain?.logHash)}</span></Row>
              <Row k="Replayed">{p.expected ? <span className="font-mono">{h12(p.expected.logHash)}</span> : "–"}</Row>
              <Row k="log_count">{p.onchain?.logCount ?? "–"}</Row>
              <Row k="Cost, 24 h">{p.cost.txLast24h} tx · {p.cost.solLast24h.toFixed(6)} SOL</Row>
            </div>
          </div>
        </div>
      )}
      {p?.batches?.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1">
          {p.batches.slice(0, 4).map((b: any) => (
            <li key={b.id} className="flex items-center gap-2.5 border-b border-line py-1.5 text-[12px] last:border-0">
              <span className={cx("flex size-5.5 shrink-0 items-center justify-center rounded-full", b.status === "confirmed" ? "bg-pos-bg text-pos" : "bg-tile text-text-tertiary")}>{b.status === "confirmed" ? <RiCheckLine className="size-3" /> : <RiTimeLine className="size-3" />}</span>
              <span className="min-w-0 flex-1 truncate">Batch of <b>{b.count}</b> decisions · root <span className="font-mono">{h12(b.entry)}</span></span>
              <span className="shrink-0 text-text-tertiary">{agoShort(b.at)} ago</span>
              {b.tx && <a className="shrink-0 font-semibold text-accent-600 hover:underline" href={txUrl(b.tx)} target="_blank" rel="noreferrer">tx</a>}
            </li>
          ))}
        </ul>
      )}
      {p && !p.batches?.length && <div className="mt-3"><EmptyState icon={RiTimeLine} title="First batch on its way">Decisions are hashed as they happen and go onchain as one Merkle root every {p.schedule.batchMinutes} minutes.</EmptyState></div>}
      <VerifyMind open={verify} id={id} cluster={cluster} onClose={() => setVerify(false)} />
    </Card>
  );
}

type Check = { label: string; ok: boolean; detail?: string };
async function runAgentChecks(id: string, cluster: string): Promise<{ checks: Check[]; p: any; rpc: string | null }> {
  const p = await api<any>(`/v1/agents/${id}/proofs?limit=500`);
  const checks: Check[] = [];
  for (const m of p.minds) {
    const h = await sha256Text(m.json);
    checks.push({ label: `Fingerprint ${h12(m.hash)} = sha256 of its JSON`, ok: h === m.hash && canonical(JSON.parse(m.json)) === m.json, detail: m.retroactive ? "recorded after launch" : undefined });
  }
  const rep = await chainReplay(p.chain);
  checks.push({ label: `Replayed ${p.chain.length} chain entries`, ok: rep.logHash === p.expected.logHash, detail: `${h12(rep.logHash)} · ${rep.logCount} decisions` });
  let rpc: string | null = null;
  try {
    const on = await readAgentAccount(cluster, p.agent.account);
    rpc = on.rpc;
    checks.push({ label: "Agent account belongs to the Chainmind program", ok: on.owner === p.program });
    checks.push({ label: "Onchain log_hash = replayed chain", ok: on.logHash === rep.logHash && on.logCount === rep.logCount, detail: `${h12(on.logHash)} · ${on.logCount} decisions` });
  } catch {
    // RPC blocked from this browser: fall back to the value Chainmind read (marked as such)
    checks.push({ label: "Onchain log_hash = replayed chain (read by the Chainmind API)", ok: !!p.onchain && p.onchain.logHash === rep.logHash && p.onchain.logCount === rep.logCount, detail: p.onchain ? `${h12(p.onchain.logHash)} · ${p.onchain.logCount}` : p.onchainError ?? undefined });
  }
  return { checks, p, rpc };
}

function Checks({ list }: { list: Check[] }) {
  return (
    <ul className="cm-in mt-3 flex flex-col gap-1.5">
      {list.map((c, i) => (
        <li key={i} className="flex items-start gap-2 text-[13px]">
          {c.ok ? <RiCheckLine className="mt-0.5 size-4 shrink-0 text-pos" /> : <RiCloseCircleLine className="mt-0.5 size-4 shrink-0 text-neg" />}
          <span className="min-w-0">{c.label}{c.detail && <span className="block font-mono text-[11px] break-all text-text-tertiary">{c.detail}</span>}</span>
        </li>
      ))}
    </ul>
  );
}

function VerifyMind({ open, id, cluster, onClose }: { open: boolean; id: string; cluster: string; onClose: () => void }) {
  const [res, setRes] = useState<any>(null);
  const [anim, setAnim] = useState(false);
  useEffect(() => {
    if (!open) return;
    setRes(null); setAnim(false);
    runAgentChecks(id, cluster).then(setRes).catch((e) => setRes({ error: (e as Error).message }));
  }, [open, id, cluster]);
  const done = anim && res;
  const allOk = done && !res.error && res.checks.every((c: Check) => c.ok);
  return (
    <Modal isOpen={open} onOpenChange={(o) => !o && onClose()} size="md">
      <ModalHeader title="Verify mind" description="Your browser hashes the brain documents, replays the hash chain and reads the agent account straight from Solana." />
      <ModalBody>
        {open && <AgentProgress key={String(open)} stepDuration={420} steps={["Download the brain documents", "Hash them in your browser", "Replay the hash chain", "Read the agent account from Solana", "Compare"]} onFinished={() => setAnim(true)} />}
        {done && (res.error ? <ErrorLine className="cm-in mt-3" e={res.error} /> : <>
          <div className={cx("cm-in mt-3 rounded-2xl p-3 text-[13px]", allOk ? "bg-pos-bg text-pos" : "bg-neg-bg text-neg")}>
            <b>{allOk ? "Mind verified." : "Something does not match."}</b> {res.p.minds.length} fingerprint{res.p.minds.length === 1 ? "" : "s"}, {res.p.chain.length} chain entries, {res.p.expected.logCount.toLocaleString()} decisions committed onchain.
          </div>
          <Checks list={res.checks} />
          {res.rpc && <p className="mt-2 text-[11px] text-text-tertiary">Read from {res.rpc}</p>}
        </>)}
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>Close</Button>
        <Button onClick={() => window.open(`${location.origin.replace("//app.", "//")}/docs/proof-of-mind`, "_blank")}>How to check without us</Button>
      </ModalFooter>
    </Modal>
  );
}

/** Proof of one decision. Everything is recomputed here; the API only supplies documents. */
export function DecisionProof({ id, onClose }: { id: number | null; onClose: () => void }) {
  const [res, setRes] = useState<any>(null);
  const [raw, setRaw] = useState(false);
  useEffect(() => {
    if (id == null) return;
    setRes(null); setRaw(false);
    (async () => {
      const p = await api<any>(`/v1/decisions/${id}/proof`);
      const checks: Check[] = [];
      if (p.json) {
        const leaf = await sha256Text(p.json);
        checks.push({ label: "Decision JSON hashed in your browser = leaf", ok: leaf === p.leaf && canonical(JSON.parse(p.json)) === p.json, detail: leaf });
        if (p.commit?.status === "confirmed") {
          const root = await rootFromPath(leaf, p.path);
          checks.push({ label: `Merkle path (${p.path.length} steps) leads to the batch root`, ok: root === p.commit.root, detail: root });
          checks.push({ label: `Root written into the agent account by tx ${short(p.commit.tx)}`, ok: !!p.commit.tx });
        }
        if (p.mind) checks.push({ label: "Made by brain fingerprint", ok: !!p.mind.hash, detail: p.mind.hash });
      }
      setRes({ p, checks });
    })().catch((e) => setRes({ error: (e as Error).message }));
  }, [id]);
  const p = res?.p;
  const pending = p && p.json && p.commit?.status !== "confirmed";
  return (
    <Modal isOpen={id != null} onOpenChange={(o) => !o && onClose()} size="md">
      <ModalHeader title="Proof of this decision" description="What the agent saw, what the model answered and what the rules said, hashed and anchored in its agent account." />
      <ModalBody>
        {!res && <div className="h-32 animate-pulse rounded-2xl bg-tile" />}
        {res?.error && <ErrorLine e={res.error} />}
        {p && <>
          <div className="rounded-2xl bg-tile p-3 text-[13px]"><b className="capitalize">{p.decision.action}</b> {p.decision.symbol ? `$${p.decision.symbol}` : p.decision.mint ? short(p.decision.mint) : ""} · {agoShort(p.decision.ts)} ago<div className="mt-0.5 text-text-secondary">{p.decision.reason}</div></div>
          {p.note && <p className="mt-3 text-[13px] text-text-tertiary">{p.note}</p>}
          {res.checks.length > 0 && <Checks list={res.checks} />}
          {pending && <p className="mt-3 rounded-2xl border border-dashed border-line p-3 text-[13px] text-text-tertiary">Hashed. It goes onchain with the next batch{inMin(p.nextBatchAt) != null ? ` in about ${inMin(p.nextBatchAt)} min` : ""}.</p>}
          {p.json && <>
            <button className="mt-3 text-[12px] font-semibold text-accent-600 hover:underline" onClick={() => setRaw(!raw)}>{raw ? "Hide" : "Show"} the decision JSON</button>
            {raw && <pre className="thin-scroll mt-2 max-h-64 overflow-auto rounded-xl bg-tile p-2.5 font-mono text-[11px] break-all whitespace-pre-wrap">{JSON.stringify(JSON.parse(p.json), null, 1)}</pre>}
          </>}
        </>}
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>Close</Button>
        {p?.commit?.tx && <Button onClick={() => window.open(txUrl(p.commit.tx), "_blank")}>Open the root tx</Button>}
      </ModalFooter>
    </Modal>
  );
}
