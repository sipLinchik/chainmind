// Helius (mainnet market data): holders concentration, launch-block buyers, wallet funding links.
import { PublicKey } from '@solana/web3.js';
import { config, mainnetRpcUrl } from '../config.ts';
import { trackApi } from '../platform/usage.ts';
import { Limiter, withRetry } from './limiter.ts';
import type { Lane } from './limiter.ts';

// Helius key: measured 50 rps without a single 429 (burst of 40 parallel ok). We stay below it:
// HELIUS_RPS (default 40) shared by the cluster connection (users, trades: first), pump.fun curve
// values for exits (second) and market-data lookups for entries (last); retries with backoff.
export const heliusLimiter = new Limiter('helius', Math.max(1, parseFloat(process.env.HELIUS_RPS ?? '40')), 40);
function fetcher(lane: Lane) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    await heliusLimiter.acquire(lane);
    const r = await fetch(input, init);
    trackApi('helius', 1, { error: !r.ok });
    if (r.status === 429) heliusLimiter.pause(500);
    return r;
  };
}
/** fetch for the cluster @solana/web3.js Connection (user requests, trades; web3.js retries 429 itself). */
export const limitedFetch = fetcher('trade');
/** fetch for the mainnet market-data Connection (pump.fun curve values used by exits). */
export const marketFetch = fetcher('exit');

export async function rpc<T = unknown>(method: string, params: unknown, url = mainnetRpcUrl()): Promise<T> {
  return withRetry(async () => {
    await heliusLimiter.acquire('entry');
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    if (r.status === 429) { heliusLimiter.pause(1000); trackApi('helius', 1, { error: true }); throw new Error(`helius 429 ${method}`); }
    if (r.status >= 500) { heliusLimiter.errors++; trackApi('helius', 1, { error: true }); throw new Error(`helius ${r.status} ${method}`); }
    const j = await r.json() as { result?: T; error?: { code?: number } };
    trackApi('helius', 1, { error: !!j.error });
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 200)}`);
    return j.result as T;
  });
}

/** Helius REST (Enhanced Transactions / Wallet API) through the same limiter and retries. */
async function rest(url: string, init: RequestInit = {}): Promise<Response | null> {
  return withRetry(async () => {
    await heliusLimiter.acquire('entry');
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    trackApi('helius', 1, { error: !r.ok });
    if (r.status === 429) { heliusLimiter.pause(1000); throw new Error('helius 429'); }
    if (r.status >= 500) throw new Error(`helius ${r.status}`);
    return r.ok ? r : null;
  });
}

/** Share of supply held by the 10 largest holders, excluding program-owned accounts (bonding curve, pools). */
export async function top10Pct(mint: string, supplyRaw: bigint): Promise<number | null> {
  if (!config.heliusKey || supplyRaw <= 0n) return null;
  const largest = await rpc<{ value: { address: string; amount: string }[] }>('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
  const addrs = largest.value.map(v => v.address);
  if (!addrs.length) return null;
  const infos = await rpc<{ value: ({ data: { parsed?: { info?: { owner?: string } } } } | null)[] }>('getMultipleAccounts', [addrs, { encoding: 'jsonParsed' }]);
  let sum = 0n, n = 0;
  largest.value.forEach((v, i) => {
    const owner = infos.value[i]?.data?.parsed?.info?.owner;
    if (!owner || !PublicKey.isOnCurve(new PublicKey(owner).toBytes())) return; // PDA = curve / pool / vault
    if (n < 10) { sum += BigInt(v.amount); n++; }
  });
  return Number((sum * 10_000n) / supplyRaw) / 100;
}

/** % of supply bought in the launch block (+1 slot) by wallets other than the curve. A bundle proxy. */
export async function earlyBuyersPct(mint: string, supplyRaw: bigint, maxAgeMin = 120, createdAt: number | null = null): Promise<number | null> {
  if (!config.heliusKey || supplyRaw <= 0n) return null;
  if (createdAt && Date.now() - createdAt > maxAgeMin * 60_000) return null;
  const sigs = await rpc<{ signature: string; slot: number; err: unknown }[]>('getSignaturesForAddress', [mint, { limit: 1000 }]);
  if (!sigs.length || sigs.length >= 1000) return null; // too much history to find the launch block cheaply
  const first = Math.min(...sigs.map(s => s.slot));
  const early = sigs.filter(s => !s.err && s.slot <= first + 1).map(s => s.signature).slice(0, 100);
  const r = await rest(`https://api.helius.xyz/v0/transactions?api-key=${config.heliusKey}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transactions: early }),
  });
  if (!r) return null;
  const txs = await r.json() as { tokenTransfers?: { mint: string; fromUserAccount?: string; toUserAccount?: string; tokenAmount?: number }[] }[];
  const curve = PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()], new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'))[0].toBase58();
  let bought = 0;
  for (const t of txs) for (const tt of t.tokenTransfers ?? []) {
    if (tt.mint === mint && tt.fromUserAccount === curve && tt.toUserAccount && tt.toUserAccount !== curve) bought += tt.tokenAmount ?? 0;
  }
  const supplyUi = Number(supplyRaw) / 1e6; // pump coins: 6 decimals
  return Math.round((bought / supplyUi) * 10_000) / 100;
}

/** Wallet that first funded `wallet` (Helius Wallet API) + its type (exchange etc.). Cached: it never changes. */
const funderCache = new Map<string, { funder: string; type: string | null } | null>();
export async function fundedByInfo(wallet: string): Promise<{ funder: string; type: string | null } | null> {
  if (!config.heliusKey) return null;
  if (funderCache.has(wallet)) return funderCache.get(wallet)!;
  const r = await rest(`https://api.helius.xyz/v1/wallet/${wallet}/funded-by?api-key=${config.heliusKey}`);
  const j = r ? await r.json() as { funder?: string; funderType?: string | null; funderName?: string | null } : null;
  const v = j?.funder ? { funder: j.funder, type: j.funderType ?? (j.funderName ? 'service' : null) } : null;
  if (funderCache.size > 20_000) funderCache.clear();
  funderCache.set(wallet, v);
  return v;
}
export async function fundedBy(wallet: string): Promise<string | null> {
  return (await fundedByInfo(wallet))?.funder ?? null;
}

/** Helius Enhanced Transactions (max 100 signatures per call). */
export async function parseTxs(sigs: string[]) {
  if (!config.heliusKey || !sigs.length) return null;
  const r = await rest(`https://api.helius.xyz/v0/transactions?api-key=${config.heliusKey}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transactions: sigs.slice(0, 100) }),
  });
  return r ? await r.json() as import('./launch.ts').ParsedTx[] : null;
}

const SYSTEM = '11111111111111111111111111111111';
const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
/** Which base58 strings are SPL mints and which are plain wallets (one getMultipleAccounts per 100). */
export async function classifyAddrs(addrs: string[]): Promise<Record<string, 'mint' | 'wallet' | 'other'>> {
  const out: Record<string, 'mint' | 'wallet' | 'other'> = {};
  const valid = addrs.filter(a => { try { new PublicKey(a); return true; } catch { out[a] = 'other'; return false; } });
  for (let i = 0; i < valid.length; i += 100) {
    const part = valid.slice(i, i + 100);
    const r = await rpc<{ value: ({ owner: string; data: { parsed?: { type?: string } } | unknown; space?: number } | null)[] }>('getMultipleAccounts', [part, { encoding: 'jsonParsed', dataSlice: undefined }]);
    part.forEach((a, k) => {
      const acc = r.value[k];
      if (!acc) { out[a] = PublicKey.isOnCurve(new PublicKey(a).toBytes()) ? 'wallet' : 'other'; return; } // empty on-curve address = fresh wallet
      const type = (acc.data as { parsed?: { type?: string } })?.parsed?.type;
      out[a] = acc.owner === SYSTEM ? 'wallet' : TOKEN_PROGRAMS.has(acc.owner) && type === 'mint' ? 'mint' : 'other';
    });
  }
  return out;
}

/** Did any of `wallets` already receive `mint`? (token accounts by owner) */
export async function anyHolds(wallets: string[], mint: string): Promise<boolean | null> {
  if (!config.heliusKey) return null;
  for (const w of wallets.slice(0, 10)) {
    const r = await rpc<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(
      'getTokenAccountsByOwner', [w, { mint }, { encoding: 'jsonParsed' }]);
    if (r.value.some(a => BigInt(a.account.data.parsed.info.tokenAmount.amount) > 0n)) return true;
  }
  return false;
}
