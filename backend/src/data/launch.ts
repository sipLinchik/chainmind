// Free replacement for Solana Tracker risk data (owner decision: not buying it). See
// research/data-alternatives.md. Sources, all measured live:
//  - own launch analysis over Helius (key we already pay for): who bought in the launch slot
//    (bundle), in the first seconds (snipers), and which early buyers share a funder with the dev or
//    with each other (insiders, Helius Wallet API funded-by);
//  - RugCheck public API (free, no key, ~15 requests per window): insider networks (transfer graph)
//    and the creator's current balance; used as a second opinion for insiders and dev share.
// Launch facts never change, so a computed analysis is cached for the process lifetime.
import { PublicKey } from '@solana/web3.js';
import { config } from '../config.ts';
import { trackApi } from '../platform/usage.ts';
import { Limiter } from './limiter.ts';

const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
/** slots after the launch slot that still count as sniping (~0.4 s per slot => ~4 s) */
export const SNIPE_SLOTS = 10;
const MAX_SIG_PAGES = 3;          // up to 3000 signatures back to the launch; older/busier coins => no own data
const MAX_FUNDER_LOOKUPS = 12;    // biggest early buyers checked with funded-by (each lookup is one Helius call)

export interface LaunchDeps {
  rpc: <T>(method: string, params: unknown) => Promise<T>;
  parseTxs: (sigs: string[]) => Promise<ParsedTx[] | null>;
  fundedBy: (wallet: string) => Promise<{ funder: string; type: string | null } | null>;
}
export interface ParsedTx { signature: string; slot: number; feePayer?: string; tokenTransfers?: { mint: string; fromUserAccount?: string; toUserAccount?: string; tokenAmount?: number }[] }
export interface LaunchFacts {
  launchSlot: number; dev: string | null;
  /** % of supply (net bought, early window) */
  bundle_pct: number; sniper_pct: number; early_buyers_pct: number; insider_pct: number | null;
  earlyBuyers: number; insiders: string[];
}

export function curveOf(mint: string): string {
  return PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()], PUMP)[0].toBase58();
}

const facts = new Map<string, LaunchFacts | null>();
const inflight = new Map<string, Promise<LaunchFacts | null>>();
export function clearLaunchCache() { facts.clear(); }

/**
 * Launch analysis of a pump.fun coin. `supplyUi` = total supply in UI units. `withInsiders` runs the
 * funded-by lookups (only when a strategy filters on insiders). Returns null when the launch cannot be
 * reached cheaply (too much history) or the coin is not on the pump curve.
 */
export async function analyzeLaunch(d: LaunchDeps, mint: string, supplyUi: number, withInsiders: boolean): Promise<LaunchFacts | null> {
  const key = `${mint}|${withInsiders ? 1 : 0}`;
  if (facts.has(key)) return facts.get(key)!;
  if (withInsiders === false && facts.has(`${mint}|1`)) return facts.get(`${mint}|1`)!;
  const running = inflight.get(key);
  if (running) return running;
  const p = (async () => {
    // 1) walk signatures back to the launch slot
    let before: string | undefined;
    const sigs: { signature: string; slot: number; err: unknown }[] = [];
    for (let page = 0; page < MAX_SIG_PAGES; page++) {
      const part = await d.rpc<{ signature: string; slot: number; err: unknown }[]>('getSignaturesForAddress', [mint, { limit: 1000, ...(before ? { before } : {}) }]);
      sigs.push(...part);
      if (part.length < 1000) { before = undefined; break; }
      before = part[part.length - 1].signature;
    }
    if (!sigs.length || before) return null; // never reached the first transaction
    const launchSlot = Math.min(...sigs.map(s => s.slot));
    const early = sigs.filter(s => !s.err && s.slot <= launchSlot + SNIPE_SLOTS).sort((a, b) => a.slot - b.slot).map(s => s.signature).slice(0, 100);
    const txs = await d.parseTxs(early);
    if (!txs) return null;
    // 2) net tokens bought from the curve per wallet, by window
    const curve = curveOf(mint);
    const createTx = txs.find(t => t.slot === launchSlot && (t.tokenTransfers ?? []).some(tt => tt.mint === mint));
    const dev = createTx?.feePayer ?? null;
    const net = new Map<string, { launch: number; snipe: number; block2: number }>();
    for (const t of txs) {
      for (const tt of t.tokenTransfers ?? []) {
        if (tt.mint !== mint) continue;
        const buy = tt.fromUserAccount === curve && tt.toUserAccount && tt.toUserAccount !== curve;
        const sell = tt.toUserAccount === curve && tt.fromUserAccount && tt.fromUserAccount !== curve;
        if (!buy && !sell) continue;
        const w = (buy ? tt.toUserAccount : tt.fromUserAccount)!;
        const amt = (tt.tokenAmount ?? 0) * (buy ? 1 : -1);
        const e = net.get(w) ?? { launch: 0, snipe: 0, block2: 0 };
        if (t.slot === launchSlot) e.launch += amt; else e.snipe += amt;
        if (t.slot <= launchSlot + 1) e.block2 += amt;
        net.set(w, e);
      }
    }
    const pct = (x: number) => Math.round((Math.max(0, x) / supplyUi) * 10_000) / 100;
    let bundle = 0, snipe = 0, block2 = 0;
    for (const [w, e] of net) {
      if (w === dev) continue; // dev share is its own metric
      bundle += Math.max(0, e.launch); snipe += Math.max(0, e.snipe); block2 += Math.max(0, e.block2);
    }
    // 3) insiders: early buyers funded by the dev, by the dev's funder, or sharing a funder with another early buyer
    let insiderPct: number | null = null; const insiders: string[] = [];
    if (withInsiders) {
      const buyers = [...net.entries()].filter(([w, e]) => w !== dev && e.launch + e.snipe > 0).sort((a, b) => (b[1].launch + b[1].snipe) - (a[1].launch + a[1].snipe)).slice(0, MAX_FUNDER_LOOKUPS);
      const devFunder = dev ? await d.fundedBy(dev).catch(() => null) : null;
      const funders = new Map<string, string>();
      for (const [w] of buyers) {
        const f = await d.fundedBy(w).catch(() => null);
        if (f && !/exchange|cex|service|bridge/i.test(f.type ?? '')) funders.set(w, f.funder);
      }
      const count = new Map<string, number>();
      for (const f of funders.values()) count.set(f, (count.get(f) ?? 0) + 1);
      let held = 0;
      for (const [w, e] of buyers) {
        const f = funders.get(w);
        if (!f) continue;
        if (f === dev || (devFunder && f === devFunder.funder) || (count.get(f) ?? 0) >= 2) { insiders.push(w); held += e.launch + e.snipe; }
      }
      insiderPct = pct(held);
    }
    return { launchSlot, dev, bundle_pct: pct(bundle), sniper_pct: pct(snipe), early_buyers_pct: pct(block2), insider_pct: insiderPct, earlyBuyers: net.size - (dev && net.has(dev) ? 1 : 0), insiders };
  })().catch(() => null).finally(() => inflight.delete(key));
  inflight.set(key, p);
  const r = await p;
  if (facts.size > 5000) facts.clear();
  facts.set(key, r);
  return r;
}

// ------------------------------------------------------------------ RugCheck (free)
export const rugcheckLimiter = new Limiter('rugcheck', Math.max(0.2, parseFloat(process.env.RUGCHECK_RPS ?? '1')), 3);
export interface RugFacts { insider_pct: number | null; creator_pct: number | null; insiderNetworks: number; holders: number | null }
const rugCache = new Map<string, { at: number; v: RugFacts | null }>();

export async function rugcheck(mint: string, fetchImpl: typeof fetch = fetch): Promise<RugFacts | null> {
  const c = rugCache.get(mint);
  if (c && Date.now() - c.at < 5 * 60_000) return c.v;
  await rugcheckLimiter.acquire('entry');
  let v: RugFacts | null = null;
  try {
    const r = await fetchImpl(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`, { signal: AbortSignal.timeout(15_000) });
    trackApi('rugcheck', 1, { error: !r.ok });
    if (r.status === 429) rugcheckLimiter.pause(5_000);
    if (r.ok) {
      const j = await r.json() as { token?: { supply?: number; decimals?: number }; creatorBalance?: number; totalHolders?: number; insiderNetworks?: { currentHolding?: number }[] | null };
      const supply = j.token?.supply ?? 0;
      if (supply > 0) {
        const held = (j.insiderNetworks ?? []).reduce((s, n) => s + (n.currentHolding ?? 0), 0);
        v = { insider_pct: Math.round((held / supply) * 10_000) / 100, creator_pct: j.creatorBalance != null ? Math.round((j.creatorBalance / supply) * 10_000) / 100 : null,
          insiderNetworks: (j.insiderNetworks ?? []).length, holders: j.totalHolders ?? null };
      }
    }
  } catch { trackApi('rugcheck', 1, { error: true }); }
  if (rugCache.size > 5000) rugCache.clear();
  rugCache.set(mint, { at: Date.now(), v });
  return v;
}

export const launchSourceNote = config.heliusKey ? 'helius+rugcheck' : 'rugcheck';
