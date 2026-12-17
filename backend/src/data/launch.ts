// Free replacement for Solana Tracker risk data (owner decision: not buying it). See
// research/data-alternatives.md. Sources, all measured live:
//  - own launch analysis over Helius (key we already pay for): who bought in the launch slot
//    (bundle), in the first seconds (snipers), and which early buyers share a funder with the dev or
//    with each other (insiders, Helius Wallet API funded-by);
//  - RugCheck public API (free, no key, ~15 requests per window): insider networks (transfer graph)
//    and the creator's current balance; used as a second opinion for insiders and dev share.
// Launch facts never change, so a computed analysis is cached forever in the DB (launch_facts).
import { PublicKey } from '@solana/web3.js';
import { config } from '../config.ts';
import type { DB } from '../db.ts';
import { trackApi } from '../platform/usage.ts';
import { Limiter } from './limiter.ts';

const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
/** slots after the launch slot that still count as sniping (~0.4 s per slot => ~4 s) */
export const SNIPE_SLOTS = 10;
const MAX_SIG_PAGES = 3;          // up to 3000 signatures back to the launch; older/busier coins => no own data
const MAX_FUNDER_LOOKUPS = 12;    // biggest early buyers checked with funded-by (each lookup is one Helius call)

export interface LaunchDeps {
  rpc: <T>(method: string, params: unknown) => Promise<T>;
  /** curve = bonding curve address (the free RPC parser needs it) */
  parseTxs: (sigs: string[], curve?: string) => Promise<ParsedTx[] | null>;
  /** undefined = cannot tell right now (then the result is not cached forever) */
  fundedBy: (wallet: string) => Promise<{ funder: string; type: string | null } | null | undefined>;
}
export interface ParsedTx { signature: string; slot: number; feePayer?: string; /** free RPC parser: this tx created the curve's token account */ isCreate?: boolean; tokenTransfers?: { mint: string; fromUserAccount?: string; toUserAccount?: string; tokenAmount?: number }[] }
export interface LaunchFacts {
  launchSlot: number; dev: string | null;
  /** % of supply (net bought, early window) */
  bundle_pct: number; sniper_pct: number; early_buyers_pct: number; insider_pct: number | null;
  earlyBuyers: number; insiders: string[];
}

export function curveOf(mint: string): string {
  return PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()], PUMP)[0].toBase58();
}

// Launch facts never change once the snipe window is over: kept forever in the DB (launch_facts), so a
// restart / another agent / a revisit of the coin never pays for the same analysis again. In memory
// only: fresh coins (window still open) and transient failures (retried after TRANSIENT_MS).
const facts = new Map<string, { v: LaunchFacts | null; exp: number }>();
const inflight = new Map<string, Promise<LaunchFacts | null>>();
const TRANSIENT_MS = 120_000;
/** the snipe window must be over (plus margin) before the facts are final */
const FINAL_AFTER_SEC = 30;
let launchDb: DB | null = null;
export function setLaunchDb(db: DB | null) { launchDb = db; facts.clear(); }
export function clearLaunchCache() { facts.clear(); }
export const launchStats = { analyses: 0, dbHits: 0, memHits: 0, transient: 0 };

function cached(key: string, mint: string, ins: 0 | 1): LaunchFacts | null | undefined {
  const m = facts.get(key);
  if (m && m.exp > Date.now()) { launchStats.memHits++; return m.v; }
  const r = launchDb?.prepare('SELECT facts_json FROM launch_facts WHERE mint = ? AND with_insiders = ?').get(mint, ins) as { facts_json: string | null } | undefined;
  if (!r) return undefined;
  launchStats.dbHits++;
  const v = r.facts_json ? JSON.parse(r.facts_json) as LaunchFacts : null;
  facts.set(key, { v, exp: Infinity });
  return v;
}
function remember(key: string, mint: string, ins: 0 | 1, v: LaunchFacts | null, final: boolean) {
  if (facts.size > 5000) facts.clear();
  facts.set(key, { v, exp: final ? Infinity : Date.now() + (v ? 20_000 : TRANSIENT_MS) });
  if (final) launchDb?.prepare('INSERT OR REPLACE INTO launch_facts (mint, with_insiders, facts_json, at) VALUES (?,?,?,?)').run(mint, ins, v ? JSON.stringify(v) : null, Date.now());
}

/**
 * Launch analysis of a pump.fun coin. `supplyUi` = total supply in UI units. `withInsiders` runs the
 * funded-by lookups (only when a strategy filters on insiders). Returns null when the launch cannot be
 * reached cheaply (too much history) or the coin is not on the pump curve.
 */
export async function analyzeLaunch(d: LaunchDeps, mint: string, supplyUi: number, withInsiders: boolean): Promise<LaunchFacts | null> {
  const ins = withInsiders ? 1 : 0;
  const key = `${mint}|${ins}`;
  const hit = cached(key, mint, ins);
  if (hit !== undefined) return hit;
  if (!withInsiders) { const full = cached(`${mint}|1`, mint, 1); if (full !== undefined) return full; }
  const running = inflight.get(key);
  if (running) return running;
  let final = true; // false: transient failure or the snipe window is still open
  const p = (async (): Promise<LaunchFacts | null> => {
    launchStats.analyses++;
    // 1) walk signatures back to the launch slot
    let before: string | undefined;
    const sigs: { signature: string; slot: number; err: unknown; blockTime?: number | null }[] = [];
    for (let page = 0; page < MAX_SIG_PAGES; page++) {
      const part = await d.rpc<{ signature: string; slot: number; err: unknown; blockTime?: number | null }[]>('getSignaturesForAddress', [mint, { limit: 1000, ...(before ? { before } : {}) }]);
      sigs.push(...part);
      if (part.length < 1000) { before = undefined; break; }
      before = part[part.length - 1].signature;
    }
    if (!sigs.length) { final = false; return null; } // not indexed yet
    if (before) return null; // never reached the first transaction (too much history): final
    const launchSlot = Math.min(...sigs.map(s => s.slot));
    const firstTime = Math.min(...sigs.map(s => s.blockTime ?? Infinity));
    if (!isFinite(firstTime) || Date.now() / 1000 - firstTime < FINAL_AFTER_SEC) final = false;
    const curve = curveOf(mint);
    const early = sigs.filter(s => !s.err && s.slot <= launchSlot + SNIPE_SLOTS).sort((a, b) => a.slot - b.slot).map(s => s.signature).slice(0, 100);
    const txs = await d.parseTxs(early, curve);
    if (!txs) { final = false; return null; }
    // 2) net tokens bought from the curve per wallet, by window
    const createTx = txs.find(t => t.isCreate) ?? txs.find(t => t.slot === launchSlot && (t.tokenTransfers ?? []).some(tt => tt.mint === mint));
    const dev = createTx?.feePayer ?? null;
    // pump.fun coins of 2026 can mint a reserve (e.g. 1B of a 2B supply) to a program address at creation:
    // it is not traded supply, so it is left out of the denominator and is never a "buyer"
    const offCurve = (w: string) => { try { return !PublicKey.isOnCurve(new PublicKey(w).toBytes()); } catch { return false; } };
    let reserved = 0;
    for (const tt of createTx?.tokenTransfers ?? []) if (tt.mint === mint && tt.toUserAccount && tt.toUserAccount !== curve && offCurve(tt.toUserAccount)) reserved += tt.tokenAmount ?? 0;
    if (reserved > 0 && reserved < supplyUi) supplyUi -= reserved;
    const net = new Map<string, { launch: number; snipe: number; block2: number }>();
    for (const t of txs) {
      for (const tt of t.tokenTransfers ?? []) {
        if (tt.mint !== mint) continue;
        if ((tt.toUserAccount && tt.toUserAccount !== curve && offCurve(tt.toUserAccount)) || (tt.fromUserAccount && tt.fromUserAccount !== curve && offCurve(tt.fromUserAccount))) continue;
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
      const look = async (w: string) => { const f = await d.fundedBy(w).catch(() => undefined); if (f === undefined) final = false; return f ?? null; };
      const devFunder = dev ? await look(dev) : null;
      const funders = new Map<string, string>();
      for (const [w] of buyers) {
        const f = await look(w);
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
  })().catch(() => { final = false; return null; }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  const r = await p;
  if (!final) launchStats.transient++;
  remember(key, mint, ins, r, final);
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

export const launchSourceNote = config.heliusKey ? 'rpc+helius+rugcheck' : 'rpc+rugcheck';
