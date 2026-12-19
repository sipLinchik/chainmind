// Create agent: 1) strategy in words + "how we understood it" / what cannot run and its replacement,
// 2) coin (name, ticker, image, description, mode), 3) starting bank, launch.
// Hidden updates (only when visible): fork of an existing agent (?fork=<id>), private agent (no coin).
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  RiQuillPenLine, RiCoinLine, RiWallet3Line, RiRocket2Line, RiCheckLine, RiErrorWarningLine, RiImageAddLine, RiSparkling2Line, RiArrowRightLine, RiShieldCheckLine, RiInformationLine,
} from "@remixicon/react";
import { AgentThinking } from "@/components/application/agent-thinking/agent-thinking";
import { AgentProgress } from "@/components/application/agent-progress/agent-progress";
import { AgentAvatar } from "@/components/application/agent-avatar/agent-avatar";
import { FOLD_CONFIG } from "@/components/application/agent-avatar/model";
import { Input } from "@/components/base/input/input";
import { Textarea } from "@/components/base/textarea/textarea";
import { RadioGroup } from "@/components/base/radio/radio";
import { RadioCard } from "@/components/base/radio/radio-card";
import { NumberField } from "@/components/base/number-field/number-field";
import { Modal, ModalHeader, ModalBody, ModalFooter } from "@/components/base/modal/modal";
import { Button } from "@/components/base/buttons/button";
import { Switch } from "@/components/base/switch/switch";
import { api, toLamports } from "../lib/api";
import { useAuth } from "../lib/auth";
import { usePlatform } from "../lib/platform";
import { SOL, fmt, hueOf, solL, usePoll } from "../data";
import { Card, CardTitle, ErrorLine, TokenIcon } from "../ui/brand";
import { PageHead, PillBtn, SignInCard } from "../ui/Shell";
import { WalletPick, useWallets } from "../ui/wallets";
import { cx } from "@/utils/cx";

type Mode = "burn" | "holders" | "private";
const PRIVATE_RESERVE = 5_000_000;
const NET_FEES = 2_000_000;

export default function Create() {
  const { me } = useAuth();
  const nav = useNavigate();
  const [qs] = useSearchParams();
  const forkId = qs.get("fork");
  const p = usePlatform();
  const features = p?.features ?? {};
  const meta = usePoll<any>(() => api("/v1/meta"), 0);
  const parent = usePoll<any>(() => (forkId && features.forkRoyalties ? api(`/v1/agents/${forkId}`) : Promise.resolve(null)), 0, [forkId, !!features.forkRoyalties]);
  const wallets = useWallets(!!me);
  const limits = usePoll<any>(() => (me && features.privateAgents ? api("/v1/private/limits") : Promise.resolve(null)), 0, [!!me, !!features.privateAgents]);

  const [step, setStep] = useState(1);
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<any>(null);
  const [state, setState] = useState<"idle" | "thinking" | "done">("idle");
  const [name, setName] = useState("");
  const [ticker, setTicker] = useState("");
  const [desc, setDesc] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [mode, setMode] = useState<Mode>("burn");
  const [walletId, setWalletId] = useState("");
  const [bank, setBank] = useState(0.1);
  const [err, setErr] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [launched, setLaunched] = useState<any>(null);
  const [launchErr, setLaunchErr] = useState<string | null>(null);
  // a failed launch is retried on the same draft (no second agent, the launch fee is not charged twice)
  const [draftId, setDraftId] = useState<string | null>(null);
  useEffect(() => { setDraftId(null); }, [text, name, ticker, desc, imageUrl, mode, parent.data?.id]);
  // hidden update "Self-learning": off by default; changes the rules (learn block), so the preview is read again
  const [learn, setLearn] = useState(false);
  const canLearn = !!features.selfLearning && !forkId;
  useEffect(() => { setPreview(null); setState("idle"); }, [text, learn]);
  useEffect(() => { if (parent.data?.strategy && !text) setText(parent.data.strategy); }, [parent.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const isPrivate = mode === "private";
  const minBank = (p?.economics.minStartBankLamports ?? 100_000_000) / SOL;
  const launchFee = isPrivate ? 0 : p?.economics.launchFeeLamports ?? 0;
  const royaltyBps = parent.data ? p?.economics.forkRoyaltyBps ?? null : null;
  const fees = p?.economics.fees;
  const list = wallets.data?.wallets ?? [];
  const wallet = list.find((w) => w.id === walletId);
  const bankL = toLamports(bank || 0);
  const limitReached = isPrivate && limits.data && limits.data.limit != null && limits.data.used >= limits.data.limit;
  const hue = useMemo(() => hueOf(name || "agent"), [name]);

  const problems = useMemo(() => {
    const x: string[] = [];
    if (!preview) x.push("check the strategy first");
    if (!name.trim()) x.push(isPrivate ? "agent name" : "coin name");
    if (!/^[A-Za-z0-9]{1,10}$/.test(ticker)) x.push(isPrivate ? "short tag (1-10 letters/digits)" : "ticker (1-10 letters/digits)");
    if (!walletId) x.push(isPrivate ? "the wallet the agent trades" : "wallet for the starting bank");
    if (isPrivate) {
      if (wallet && wallet.solLamports != null && wallet.solLamports < minBank * SOL + PRIVATE_RESERVE) x.push(`the wallet needs at least ${(minBank + PRIVATE_RESERVE / SOL).toFixed(3)} SOL`);
      if (limitReached) x.push(`your tier allows ${limits.data.limit} running private agent${limits.data.limit === 1 ? "" : "s"}: stop one first`);
    } else {
      if (bankL < minBank * SOL) x.push(`starting bank at least ${minBank} SOL`);
      if (wallet && wallet.solLamports != null && wallet.solLamports < bankL + launchFee + NET_FEES) x.push(`wallet has ${solL(wallet.solLamports, 3)}, needs ${solL(bankL + launchFee + NET_FEES, 3)} (bank + launch fee + network fees): top it up`);
    }
    return x;
  }, [preview, name, ticker, walletId, bankL, minBank, wallet, isPrivate, limitReached, limits.data, launchFee]);

  if (!me) return <SignInCard title="Create agent" text="Sign in with your Solana wallet to create an agent. You fund its starting bank and pay a small launch fee for the coin and onchain accounts." />;
  if (forkId && p && !features.forkRoyalties) return <div className="py-24 text-center text-text-tertiary">Page not found. <Link className="font-semibold text-accent-600" to="/">Back to agents</Link></div>;

  async function check() {
    setErr(null); setState("thinking");
    try { setPreview(await api("/v1/strategy/compile", { body: canLearn && learn ? { text, selfLearning: true } : { text } })); setState("done"); } catch (e) { setErr((e as Error).message); setState("idle"); }
  }
  async function upload(f: File) {
    setErr(null);
    if (f.size > 1_048_576) { setErr("Image must be under 1 MB"); return; }
    const b64 = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(f); });
    try { const r = await api<{ url: string }>("/v1/uploads/image", { body: { dataBase64: b64 } }); setImageUrl(r.url); } catch (e) { setErr((e as Error).message); }
  }
  async function launch() {
    setLaunching(true); setLaunched(null); setLaunchErr(null);
    try {
      // expectRulesHash: the server stores exactly the rules shown in "How we understood it" (409 otherwise)
      const fields = { strategy: text, name: name.trim(), ticker, description: desc || undefined, imageUrl: imageUrl || undefined, mode, expectRulesHash: preview?.onchain?.rulesHash, ...(canLearn && learn ? { selfLearning: true } : {}) };
      const draft = draftId ? { id: draftId } : parent.data
        ? await api(`/v1/agents/${parent.data.id}/fork`, { body: fields })
        : await api("/v1/agents", { body: isPrivate ? { ...fields, walletId } : fields });
      setDraftId(draft.id);
      const live = await api(`/v1/agents/${draft.id}/launch`, { body: isPrivate ? {} : { walletId, bankLamports: bankL } });
      setLaunched(live);
      wallets.reload();
    } catch (e) { setLaunchErr((e as Error).message); }
  }
  const openAgent = () => launched && nav(`/agent/${launched.id}?launched=1${launched.funding?.error ? "&fundErr=1" : ""}`);

  const STEPS = [
    { id: 1, label: "Strategy", sub: "plain words", icon: RiQuillPenLine },
    { id: 2, label: isPrivate ? "Agent" : "Coin", sub: isPrivate ? "no coin" : "on pump.fun", icon: RiCoinLine },
    { id: 3, label: isPrivate ? "Wallet" : "Bank", sub: isPrivate ? "trades it" : `from ${minBank} SOL`, icon: RiWallet3Line },
  ];
  const examples: string[] = parent.data ? [] : meta.data?.examples ?? [];

  return (
    <>
      <PageHead
        title={parent.data ? <>Fork {parent.data.name} <span className="text-text-tertiary">${parent.data.ticker}</span></> : "Create agent"}
        sub={isPrivate ? "Describe how it trades. We turn it into rules, write them onchain and it trades your own wallet." : "Describe how it trades. We turn it into rules, write them onchain and launch its coin on pump.fun."}
      />
      {parent.data && (
        <div className="cm-in mb-3 rounded-2xl bg-card px-4 py-3 text-[13px] text-text-secondary shadow-card">
          You start from the strategy of <Link className="font-semibold text-accent-600" to={`/agent/${parent.data.id}`}>{parent.data.name}</Link>. Edit it if you want. Your agent gets its own coin and bank; the author of the original receives {royaltyBps != null ? `${royaltyBps / 100}%` : "a share"} of your coin's creator fees forever (out of the bank share). The link to the original is written onchain.
        </div>
      )}

      {/* stepper */}
      <div className="cm-in mb-3 grid grid-cols-3 gap-1.5 rounded-full bg-card p-1.5 shadow-card sm:max-w-[33.6rem]">
        {STEPS.map((s) => {
          const on = s.id === step, done = s.id < step;
          return (
            <button key={s.id} onClick={() => setStep(s.id)} className={cx("flex h-9 items-center justify-center gap-1.5 rounded-full text-[13px] font-semibold transition-colors", on ? "bg-nav-active text-nav-active-text" : "text-text-secondary hover:bg-tile")}>
              <span className={cx("flex size-5 items-center justify-center rounded-full text-[11px]", on ? "bg-white/20" : done ? "bg-accent-500 text-white" : "bg-tile")}>{done ? <RiCheckLine className="size-3.5" /> : s.id}</span>
              {s.label}<span className={cx("hidden text-[12px] font-medium md:inline", on ? "text-white/70" : "text-text-tertiary")}>{s.sub}</span>
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        {/* left: the step */}
        <div className="flex flex-col gap-3">
          {step === 1 && (
            <Card className="p-5" delay={60}>
              <CardTitle>How should it trade?</CardTitle>
              <p className="mt-1 text-[13px] text-text-tertiary">Write it like you'd tell a friend. Entries, exits, what to skip, how much per trade.</p>
              <div className="mt-3">
                <Textarea aria-label="Strategy" value={text} onChange={setText} rows={4} autoResize maxRows={8} placeholder="What to look for, when to enter, when to exit, how much to bet, what risks are fine…" />
              </div>
              {examples.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {examples.map((e, i) => (
                    <button key={i} title={e} onClick={() => setText(e)} className="max-w-full truncate rounded-full border border-line px-2.5 py-1.5 text-[12px] text-text-secondary transition-colors hover:border-accent-300 hover:bg-accent-50 hover:text-accent-700 dark:hover:bg-accent-950">
                      {e.length > 44 ? e.slice(0, 42).trimEnd() + "…" : e}
                    </button>
                  ))}
                </div>
              )}
              {canLearn && (
                <div className="mt-4 flex items-start gap-3 rounded-2xl border border-line p-3">
                  <Switch aria-label="Self-learning" isSelected={learn} onChange={setLearn} size="sm" className="mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold">Self-learning</div>
                    <p className="mt-0.5 text-[12px] text-text-tertiary">Starts with your strategy, then tunes its own filters, take profit, stop and size from its own trades. Only inside ranges written onchain with the rules. It never goes above your size, never loosens your stop and never touches mode, profit share or withdrawals. Every change is a new version onchain.</p>
                  </div>
                </div>
              )}
              <div className="mt-4 flex items-center gap-2.5">
                <PillBtn icon={RiSparkling2Line} variant="brand" disabled={text.trim().length < 3 || state === "thinking"} onClick={() => void check()}>{state === "done" ? "Check again" : "Check strategy"}</PillBtn>
                {state === "thinking" && <AgentThinking variant="wave" label="Reading your strategy" tone="accent" />}
              </div>
              <ErrorLine className="mt-3" e={err} />

              {state === "done" && preview && (
                <div className="cm-in mt-5 grid grid-cols-1 gap-3 lg:grid-cols-2">
                  <div className="rounded-2xl bg-tile p-3">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold"><RiCheckLine className="size-4 text-pos" />How we understood it</div>
                    <ol className="mt-2.5 flex flex-col gap-1.5 text-[13px]">
                      {preview.understood.map((r: string, i: number) => (
                        <li key={i} className="cm-row flex gap-2" style={{ animationDelay: `${i * 80}ms` }}><span className="mt-px flex size-4 shrink-0 items-center justify-center rounded-full bg-card text-[11px] font-bold text-accent-700">{i + 1}</span>{r}</li>
                      ))}
                    </ol>
                  </div>
                  <div className="flex flex-col gap-3">
                    {preview.notExecutable?.length > 0 && (
                      <div className="rounded-2xl border border-[#f7b23b]/50 bg-[#f7b23b]/10 p-3">
                        <div className="flex items-center gap-1.5 text-[13px] font-semibold"><RiErrorWarningLine className="size-4 text-[#c98200]" />Can't run as written</div>
                        <ul className="mt-2.5 flex flex-col gap-1.5 text-[13px] text-text-secondary">
                          {preview.notExecutable.map((u: any, i: number) => <li key={i}>“{u.text}”: {u.reason}{u.replacement ? <> <b className="text-text-primary">{u.replacement}</b></> : null}</li>)}
                        </ul>
                      </div>
                    )}
                    {preview.defaults?.length > 0 && (
                      <div className="rounded-2xl border border-line p-3">
                        <div className="flex items-center gap-1.5 text-[13px] font-semibold"><RiInformationLine className="size-4 text-accent-600" />Defaults we added</div>
                        <ul className="mt-2.5 flex flex-col gap-1 text-[13px] text-text-secondary">{preview.defaults.map((d: string, i: number) => <li key={i}>{d}</li>)}</ul>
                      </div>
                    )}
                    <p className="text-[12px] text-text-tertiary">These rules ({preview.onchain.rulesBytes} bytes, hash <span className="font-mono">{preview.onchain.rulesHash.slice(0, 12)}…</span>) are written onchain at launch and can never be changed. Edit the text above until you are happy.</p>
                  </div>
                </div>
              )}
            </Card>
          )}

          {step === 2 && (
            <Card className="p-5" delay={60}>
              <CardTitle>{isPrivate ? "The agent" : "The agent's coin"}</CardTitle>
              <p className="mt-1 text-[13px] text-text-tertiary">{isPrivate ? "No coin: it trades your own portfolio wallet by these rules. Only you see it." : "Launched on pump.fun. Creator fees feed the agent."}</p>
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-[1fr_9.6rem]">
                <Input label={isPrivate ? "Agent name" : "Name"} value={name} onChange={(v) => setName(v.slice(0, 32))} placeholder="Bundle Hunter" />
                <Input label={isPrivate ? "Short tag" : "Ticker"} value={ticker} onChange={(v) => setTicker(v.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10))} placeholder="HUNT" />
              </div>
              {!isPrivate && (
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-[9rem_1fr]">
                  <label className="group relative flex aspect-square cursor-pointer flex-col items-center justify-center gap-1.5 overflow-hidden rounded-2xl border-2 border-dashed border-line text-center text-[12px] text-text-tertiary transition-colors hover:border-accent-300 hover:bg-accent-50 dark:hover:bg-accent-950">
                    {imageUrl ? <img src={imageUrl} alt="Coin" className="absolute inset-0 size-full object-cover" /> : <>
                      <RiImageAddLine className="size-6 text-accent-500 transition-transform group-hover:-translate-y-0.5" />Coin image<span className="text-[11px]">PNG, JPEG, GIF, WEBP, under 1 MB</span>
                    </>}
                    <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" className="sr-only" onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
                  </label>
                  <Textarea label="Description" value={desc} onChange={(v) => setDesc(v.slice(0, 500))} rows={4} placeholder="What the agent does, in one or two lines." />
                </div>
              )}
              <div className="mt-4">
                <div className="mb-1.5 text-[13px] font-semibold">What profit does</div>
                <RadioGroup aria-label="Coin mode" value={mode} onChange={(v) => setMode(v as Mode)} className={cx("grid grid-cols-1 gap-2.5", features.privateAgents && !parent.data ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
                  <RadioCard value="burn" title="Buyback & burn" description={fees ? `${fees.rewardBps / 100}% of creator fees and ${(p?.economics.profitShareBps ?? 5000) / 100}% of new profit buy the coin and burn it` : "Profit buys the coin and burns it"} />
                  <RadioCard value="holders" title="Pay holders" description={fees ? `${fees.rewardBps / 100}% of creator fees and ${(p?.economics.profitShareBps ?? 5000) / 100}% of new profit go to holders in SOL hourly` : "Profit goes to holders in SOL hourly"} />
                  {features.privateAgents && !parent.data && <RadioCard value="private" title="Private (no coin)" description="Trades your own wallet by these rules. Stop it any time." />}
                </RadioGroup>
                <p className="mt-1.5 text-[12px] text-text-tertiary">Chosen once at launch, can't be changed later.</p>
              </div>
              <ErrorLine className="mt-3" e={err} />
            </Card>
          )}

          {step === 3 && (isPrivate ? (
            <Card className="p-5" delay={60}>
              <CardTitle>Wallet</CardTitle>
              <p className="mt-1 text-[13px] text-text-tertiary">The agent trades the SOL in this wallet. Funds stay yours: stop the agent and everything remains in the wallet.</p>
              <div className="mt-4"><WalletPick label="Wallet the agent trades" wallets={list} value={walletId} onChange={setWalletId} loading={!wallets.data} /></div>
              {limits.data && <div className="mt-3 rounded-2xl bg-tile p-3 text-[13px] text-text-secondary">Private agents: {limits.data.used} of {limits.data.limit ?? "unlimited"} running ({limits.data.tier}). Fee {limits.data.feeBps / 100}% per trade goes to the platform token buyback.</div>}
            </Card>
          ) : (
            <Card className="p-5" delay={60}>
              <CardTitle>Starting bank</CardTitle>
              <p className="mt-1 text-[13px] text-text-tertiary">The bank lives in a program account: nobody can withdraw it, not you and not us. It only trades by the rules, buys back or pays holders. Anyone can top it up.</p>
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <WalletPick label="From wallet" wallets={list} value={walletId} onChange={setWalletId} loading={!wallets.data} />
                <NumberField label="Amount, SOL" value={bank} onChange={setBank} minValue={0} step={0.01} hint={`From ${minBank} SOL`} formatOptions={{ maximumFractionDigits: 3 }} />
              </div>
              <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {[["Agent bank", `${(fees?.bankBps ?? 5000) / 100}%`, "of creator fees"], [mode === "burn" ? "Buyback & burn" : "Holders", `${(fees?.rewardBps ?? 4000) / 100}%`, "of creator fees"], ["Platform", `${(fees?.platformBps ?? 1000) / 100}%`, "prize + $CHAINMIND burn"]].map(([a, b, c], i) => (
                  <div key={a} className={cx("rounded-2xl p-3", i === 0 ? "bg-brand text-white" : "bg-tile")}>
                    <div className={cx("text-[13px]", i === 0 ? "text-white/80" : "text-text-tertiary")}>{a}</div>
                    <div className="mt-1 text-[20px] leading-none font-semibold">{b}</div>
                    <div className={cx("mt-1 text-[12px]", i === 0 ? "text-white/75" : "text-text-tertiary")}>{c}</div>
                  </div>
                ))}
              </div>
              {parent.data && royaltyBps != null && <p className="mt-3 text-[12px] text-text-tertiary">{royaltyBps / 100}% of the creator fees go to the author of {parent.data.name} (out of the bank share).</p>}
              <div className="mt-3 flex flex-col gap-1.5 rounded-2xl bg-tile p-3 text-[13px]">
                <div className="flex justify-between"><span className="text-text-tertiary">Starting bank (goes to the agent)</span><b className="tnum">{fmt(bank || 0, 3)} SOL</b></div>
                {launchFee > 0 && <div className="flex justify-between"><span className="text-text-tertiary">Launch fee (coin and onchain accounts)</span><b className="tnum">{solL(launchFee, 3)}</b></div>}
                <div className="flex justify-between"><span className="text-text-tertiary">Network fees, about</span><b className="tnum">{solL(NET_FEES, 3)}</b></div>
                <div className="mt-1 flex justify-between border-t border-line pt-1.5"><span>Total from the wallet</span><b className="tnum">{solL(bankL + launchFee + NET_FEES, 3)}</b></div>
              </div>
              <p className="mt-2 text-[12px] text-text-tertiary">Network fees of the agent trades are paid from its bank.</p>
            </Card>
          ))}

          {step === 3 && problems.length > 0 && <div className="cm-in rounded-2xl bg-card px-4 py-3 text-[13px] text-text-secondary shadow-card">To launch: {problems.join(", ")}.</div>}

          <div className="cm-in flex items-center justify-between" style={{ animationDelay: "120ms" }}>
            <button className={cx("h-9 rounded-full px-4 text-[13px] font-semibold text-text-secondary hover:bg-card", step === 1 && "invisible")} onClick={() => setStep((s) => Math.max(1, s - 1))}>Back</button>
            {step < 3
              ? <PillBtn icon={RiArrowRightLine} variant="ink" onClick={() => setStep((s) => s + 1)}>Next: {STEPS[step].label}</PillBtn>
              : <PillBtn icon={RiRocket2Line} variant="brand" disabled={problems.length > 0 && !!preview} onClick={() => (!preview ? setStep(1) : problems.length === 0 && void launch())}>{!preview ? "Check the strategy first" : isPrivate ? `Start ${name || "agent"}` : `Launch $${ticker || "agent"}`}</PillBtn>}
          </div>
        </div>

        {/* right: live preview */}
        <div className="flex flex-col gap-3">
          <Card className="relative overflow-hidden p-5" delay={120}>
            <span aria-hidden className="pointer-events-none absolute -top-20 -right-16 size-64 rounded-full bg-accent-200/60 blur-3xl dark:bg-accent-900/40" />
            <div className="relative text-[13px] font-semibold text-text-tertiary">Preview</div>
            <div className="relative mt-3 flex items-center gap-3">
              <span className="flex size-24 items-center justify-center overflow-hidden rounded-[1.4rem] bg-accent-100 dark:bg-accent-950">
                {imageUrl ? <img src={imageUrl} alt="" className="size-full object-cover" /> : <AgentAvatar config={{ ...FOLD_CONFIG, hue, seed: name.length, saturation: 72, eyes: state === "thinking" ? "thinking" : "happy", foldShape: "petal" }} size={90} label="Your agent" />}
              </span>
              <div className="min-w-0">
                <div className="truncate text-[18px] font-semibold">{name || "Your agent"}</div>
                <div className="text-[14px] font-semibold text-text-tertiary">${ticker || "TICKER"}</div>
                <div className="mt-1.5 inline-flex h-6 items-center rounded-full bg-accent-100 px-2.5 text-[12px] font-semibold text-accent-700 dark:bg-accent-950 dark:text-accent-300">{mode === "burn" ? "Buyback & burn" : mode === "holders" ? "Pays holders" : "Private"}</div>
              </div>
            </div>
            {desc && <p className="relative mt-3 line-clamp-3 text-[13px] text-text-secondary">{desc}</p>}
            <div className="relative mt-3 grid grid-cols-3 gap-1.5 text-center">
              {[["Bank", isPrivate ? "wallet" : `${fmt(bank || 0, bank < 1 ? 2 : 1)} SOL`], ["Rules", preview ? String(preview.understood.length) : "–"], ["Copiers", "0"]].map(([a, b]) => (
                <div key={a} className="rounded-xl bg-tile py-2"><div className="text-[11px] text-text-tertiary">{a}</div><div className="font-semibold tnum">{b}</div></div>
              ))}
            </div>
          </Card>
          <Card className="p-5" delay={160}>
            <div className="flex items-center gap-1.5 text-[14px] font-semibold"><RiShieldCheckLine className="size-4 text-accent-600" />Locked at launch</div>
            <ul className="mt-2.5 flex flex-col gap-2 text-[13px] text-text-secondary">
              <li className="flex gap-2"><RiCheckLine className="mt-0.5 size-3.5 shrink-0 text-accent-600" />Rules are written onchain. Nobody can change them, not you and not us.</li>
              <li className="flex gap-2"><RiCheckLine className="mt-0.5 size-3.5 shrink-0 text-accent-600" />{isPrivate ? "Every buy, sell and skip goes to your decision log with a reason. Only you see it." : "Every buy, sell and skip goes to the public decision log with a reason."}</li>
              <li className="flex gap-2"><RiCheckLine className="mt-0.5 size-3.5 shrink-0 text-accent-600" />{isPrivate ? "Profit stays in your wallet. Stop the agent any time: open positions are sold to SOL." : "Profit above the bank's best level buys the coin back or pays holders."}</li>
            </ul>
            <div className="mt-3 flex items-center gap-1.5 text-[12px] text-text-tertiary">Trades on <TokenIcon sym="SOL" size={14} /> Solana via <TokenIcon sym="JUP" size={14} /> Jupiter</div>
          </Card>
        </div>
      </div>

      <Modal isOpen={launching} onOpenChange={(o) => { if (!o && (launched || launchErr)) setLaunching(false); }} size="md" isDismissable={!!(launched || launchErr)}>
        <ModalHeader title={launched ? (isPrivate ? `${name} is running` : `$${ticker} is live`) : launchErr ? "The launch did not finish" : isPrivate ? `Starting ${name}` : `Launching $${ticker}`}
          description={launched ? (isPrivate ? "Rules are onchain. It trades your wallet now: watch the decision log on the agent page." : "Rules are onchain. Share the agent page and watch the decision log.") : launchErr ? "Nothing is charged twice: press Try again to finish on the same draft." : "This takes up to a minute. Keep the tab open."} />
        <ModalBody>
          {launching && !launchErr && <AgentProgress stepDuration={launched ? 250 : 9000} steps={isPrivate ? ["Compile the rules", "Write rules onchain", "Start trading the wallet"] : ["Compile the rules", "Write rules onchain", "Create the coin on pump.fun", "Lock the fee split", `Send ${fmt(bank || 0, 2)} SOL to the bank`]} />}
          <ErrorLine e={launchErr} />
          {launched?.funding?.error && <ErrorLine className="mt-3" e="The starting bank transfer did not go through. Top it up on the agent page." />}
        </ModalBody>
        <ModalFooter>
          {launched
            ? <><Button variant="secondary" onClick={() => setLaunching(false)}>Close</Button><Button onClick={openAgent}>Open agent page</Button></>
            : launchErr
              ? <><Button variant="secondary" onClick={() => setLaunching(false)}>Back</Button><Button onClick={() => void launch()}>Try again</Button></>
              : <Button variant="secondary" disabled>Working…</Button>}
        </ModalFooter>
      </Modal>
      <p className="mt-5 text-center text-[12px] text-text-tertiary">Need SOL in a trading wallet? <Link className="font-semibold text-accent-600 hover:underline" to="/portfolio">Portfolio</Link></p>
    </>
  );
}
