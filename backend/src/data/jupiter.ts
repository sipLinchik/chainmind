// Jupiter: token data (Tokens v2), prices (Price v3), new-coin feed, quotes and swap instructions.
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.ts';
import { trackApi } from '../platform/usage.ts';
import { Limiter, Batcher } from './limiter.ts';
import type { Lane } from './limiter.ts';

const BASE = 'https://api.jup.ag';
export const SOL_MINT = 'So11111111111111111111111111111111111111112';

// One key is shared by every agent and the platform (measured: ~10 requests per 10 s window, i.e.
// 1 rps sustained; other projects may use the same key). Every request goes through one priority
// pacer (JUPITER_RPS, default 1/s): trades and exits first, feed scans last; low lanes fail fast
// when the queue is long. Identical GETs share one response for a few seconds; prices and token
// lookups are cached per mint and batched across agents (one call for up to 50 / 100 mints).
const RPS = Math.max(0.2, parseFloat(process.env.JUPITER_RPS ?? '1'));
export const jupLimiter = new Limiter('jupiter', RPS, Math.max(1, parseInt(process.env.JUPITER_BURST ?? '3')));
const laneStore = new AsyncLocalStorage<Lane>();
/** Run `fn` with every Jupiter call inside it in the given priority lane. */
export function withLane<T>(lane: Lane, fn: () => Promise<T>): Promise<T> { return laneStore.run(lane, fn); }
const currentLane = (): Lane => laneStore.getStore() ?? 'entry';

const cache = new Map<string, { at: number; p: Promise<unknown> }>();
const ttl = (path: string) => (path.startsWith('/swap/') ? 3_000 : path.startsWith('/price/') ? 10_000 : 15_000);

/** Test hook: replace fetch. */
export const jupNet = { fetch: (url: string, init: RequestInit) => fetch(url, init) };

async function send(path: string, init: RequestInit = {}, lane: Lane = currentLane()): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    await jupLimiter.acquire(attempt ? 'trade' : lane); // a retry keeps its turn instead of re-queuing at the back
    let r: Response;
    try { r = await jupNet.fetch(BASE + path, { ...init, headers: { 'x-api-key': config.jupiterKey, ...((init.headers as Record<string, string>) ?? {}) }, signal: AbortSignal.timeout(15_000) }); }
    catch (e) { jupLimiter.errors++; trackApi('jupiter', 1, { error: true }); if (attempt < 2) continue; throw e; }
    trackApi('jupiter', 1, { error: !r.ok });
    if (r.status === 429 && attempt < 3) {
      const reset = Number(r.headers.get('x-ratelimit-reset') ?? 0) * 1000;
      jupLimiter.pause(reset > Date.now() ? Math.min(reset - Date.now(), 10_000) + 100 : 1500 * (attempt + 1));
      continue;
    }
    if (r.status >= 500 && attempt < 2) { jupLimiter.errors++; await new Promise(res => setTimeout(res, 400 * (attempt + 1))); continue; }
    return r;
  }
}

/** Paced + retried request to the Jupiter API (path relative to api.jup.ag). */
export const pacedFetch = send;

async function jget<T>(path: string): Promise<T> {
  if (!config.jupiterKey) throw new Error('no_jupiter_key');
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < ttl(path)) return hit.p as Promise<T>;
  const p = (async () => {
    const r = await send(path);
    if (!r.ok) throw new Error(`jupiter_${r.status}_${path.split('?')[0]}`);
    return r.json() as Promise<T>;
  })();
  cache.set(path, { at: Date.now(), p });
  p.catch(() => cache.delete(path));
  if (cache.size > 2000) for (const [k, v] of cache) if (Date.now() - v.at > 60_000) cache.delete(k);
  return p;
}

/** Per-key cache in front of a batcher (misses are cached too, so unknown mints are not re-asked every tick). */
function perKey<V>(ttlMs: number, batch: Batcher<V>) {
  const c = new Map<string, { at: number; p: Promise<V | undefined> }>();
  return (key: string): Promise<V | undefined> => {
    const hit = c.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.p;
    const p = batch.get(key);
    c.set(key, { at: Date.now(), p });
    p.catch(() => c.delete(key));
    if (c.size > 5000) for (const [k, v] of c) if (Date.now() - v.at > ttlMs * 4) c.delete(k);
    return p;
  };
}

export interface JupStats { priceChange?: number; buyVolume?: number; sellVolume?: number; numBuys?: number; numSells?: number }
export interface JupToken {
  id: string; name?: string; symbol?: string; decimals?: number; dev?: string; tokenProgram?: string; launchpad?: string;
  holderCount?: number; mcap?: number; usdPrice?: number; liquidity?: number; bondingCurve?: number;
  stats5m?: JupStats; stats1h?: JupStats; stats24h?: JupStats;
  firstPool?: { createdAt?: string }; createdAt?: string;
  audit?: { mintAuthorityDisabled?: boolean; freezeAuthorityDisabled?: boolean; topHoldersPercentage?: number; devBalancePercentage?: number; devMints?: number };
  organicScore?: number;
}
type Px = { usdPrice: number; liquidity?: number };

const priceOne = perKey(10_000, new Batcher<Px>(async ids => {
  const res = await jget<Record<string, Px | null>>(`/price/v3?ids=${ids.join(',')}`);
  return new Map(Object.entries(res).filter(([, v]) => v != null) as [string, Px][]);
}, 50));
const tokenOne = perKey(15_000, new Batcher<JupToken>(async ids => {
  const res = await jget<JupToken[]>(`/tokens/v2/search?query=${ids.join(',')}`);
  return new Map(res.map(t => [t.id, t]));
}, 100));

export async function tokens(mints: string[]): Promise<JupToken[]> {
  if (!config.jupiterKey) throw new Error('no_jupiter_key');
  return (await Promise.all([...new Set(mints)].map(m => tokenOne(m)))).filter((t): t is JupToken => !!t);
}
export const recent = () => jget<JupToken[]>('/tokens/v2/recent');
export const trending = (interval: '5m' | '1h' | '6h' | '24h' = '1h', limit = 50) => jget<JupToken[]>(`/tokens/v2/toptrending/${interval}?limit=${limit}`);

export async function prices(mints: string[]): Promise<Record<string, Px>> {
  if (!config.jupiterKey) throw new Error('no_jupiter_key');
  const uniq = [...new Set(mints)];
  const vals = await Promise.all(uniq.map(m => priceOne(m)));
  const out: Record<string, Px> = {};
  uniq.forEach((m, i) => { if (vals[i]) out[m] = vals[i]!; });
  return out;
}

export interface Quote { inputMint: string; outputMint: string; inAmount: string; outAmount: string; otherAmountThreshold: string; priceImpactPct: string; routePlan: { swapInfo: { label: string } }[] }
export function quote(inputMint: string, outputMint: string, amount: bigint, slippageBps: number): Promise<Quote> {
  return jget<Quote>(`/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}&restrictIntermediateTokens=true`);
}

export interface JupIx { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string }
export interface SwapInstructions { swapInstruction: JupIx; setupInstructions: JupIx[]; cleanupInstruction?: JupIx | null; computeBudgetInstructions: JupIx[]; addressLookupTableAddresses: string[]; otherInstructions?: JupIx[] }
/** Swap instructions for a PDA user (no wrap/unwrap: the program wraps SOL itself, ATAs pre-created). */
export async function swapInstructions(q: Quote, user: string, destinationTokenAccount?: string, shared = true): Promise<SwapInstructions> {
  if (!config.jupiterKey) throw new Error('no_jupiter_key');
  const r = await send('/swap/v1/swap-instructions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quoteResponse: q, userPublicKey: user, wrapAndUnwrapSol: false, useSharedAccounts: shared,
      dynamicComputeUnitLimit: true, skipUserAccountsRpcCalls: true, ...(destinationTokenAccount ? { destinationTokenAccount } : {}) }),
  }, 'trade');
  if (!r.ok) {
    const body = await r.text();
    // simple AMMs (pump.fun, PumpSwap) do not support shared accounts: retry with the user's own accounts
    if (shared && /NOT_SUPPORTED|shared accounts/i.test(body)) return swapInstructions(q, user, destinationTokenAccount, false);
    throw new Error(`jupiter_swap_ix_${r.status}: ${body.slice(0, 200)}`);
  }
  return r.json() as Promise<SwapInstructions>;
}
