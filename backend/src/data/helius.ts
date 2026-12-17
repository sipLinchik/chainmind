// On-chain market data: holders concentration, launch-block buyers, wallet funding links.
// Since the Helius quota incident (2026-12-17) plain RPC goes through the RPC chain (free public
// endpoints first, Helius last, within a daily credit budget). Helius-only APIs (Enhanced Transactions,
// Wallet API funded-by) are used within the same budget and have a free fallback over plain RPC:
//  - parse of launch transactions: getTransaction token balance deltas;
//  - funded-by: the first incoming SOL transfer of wallets with a short history (fresh wallets, which
//    is what insiders use). Funding links never change: cached forever in the DB.
import { PublicKey } from '@solana/web3.js';
import { config, rpcUrls } from '../config.ts';
import { RpcChain } from '../chain/rpc.ts';
import type { DB } from '../db.ts';
import { heliusAllowed, trackHelius } from './heliusBudget.ts';
import { Limiter } from './limiter.ts';
import type { Lane } from './limiter.ts';
import type { ParsedTx } from './launch.ts';

/** cluster chain (user requests, trades) and the mainnet market-data chain (the same object on mainnet) */
export const clusterChain = new RpcChain(config.cluster, rpcUrls());
export const marketChain = config.cluster === 'mainnet-beta' ? clusterChain : new RpcChain('mainnet-beta', rpcUrls('mainnet-beta'));

// One pacer for all outgoing RPC of this process (the public RPC allows ~100 requests / 10 s per IP, some
// methods less). Lanes: trades first, exits second, entry lookups last.
export const heliusLimiter = new Limiter('rpc', Math.max(1, parseFloat(process.env.RPC_RPS ?? '20')), 20);
function fetcher(chain: RpcChain, lane: Lane) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    await heliusLimiter.acquire(lane);
    return chain.fetch(input, init as { body?: unknown; signal?: AbortSignal | null });
  };
}
/** fetch for the cluster @solana/web3.js Connection (user requests, trades). Use with disableRetryOnRateLimit. */
export const limitedFetch = fetcher(clusterChain, 'trade');
/** fetch for the mainnet market-data Connection (pump.fun curve values used by exits). */
export const marketFetch = fetcher(marketChain, 'exit');

export async function rpc<T = unknown>(method: string, params: unknown): Promise<T> {
  await heliusLimiter.acquire('entry');
  return marketChain.call<T>(method, params);
}

// ------------------------------------------------------------------ Helius-only REST (budgeted)
let heliusRestUntil = 0;
/** Helius REST call within the daily budget; null when no key / over budget / quota / error (caller falls back). */
async function rest(kind: 'enhanced:transactions' | 'wallet:funded-by', url: string, init: RequestInit = {}): Promise<Response | null> {
  if (!config.heliusKey || Date.now() < heliusRestUntil || !heliusAllowed(kind)) return null;
  try { await heliusLimiter.acquire('entry'); } catch { return null; }
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    trackHelius(kind, r.ok);
    if (r.status === 429) {
      const t = await r.text().catch(() => '');
      heliusRestUntil = Date.now() + (/max usage|credits|quota|limit reached/i.test(t) ? 15 * 60_000 : 30_000);
      return null;
    }
    if (r.status >= 500) heliusRestUntil = Date.now() + 20_000;
    return r.ok ? r : null;
  } catch { trackHelius(kind, false); return null; }
}
export function heliusRestState() { return { coolingSec: Math.max(0, Math.round((heliusRestUntil - Date.now()) / 1000)) }; }

/** Share of supply held by the 10 largest holders, excluding program-owned accounts (bonding curve, pools). */
export async function top10Pct(mint: string, supplyRaw: bigint): Promise<number | null> {
  if (supplyRaw <= 0n) return null;
  const largest = await rpc<{ value: { address: string; amount: string }[] }>('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
  const addrs = largest.value.map(v => v.address);
  if (!addrs.length) return null;
  const infos = await rpc<{ value: ({ data: { parsed?: { info?: { owner?: string } } } } | null)[] }>('getMultipleAccounts', [addrs, { encoding: 'jsonParsed' }]);
  let sum = 0n, n = 0;
  const pdaOwners: { owner: string; amount: bigint }[] = [];
  largest.value.forEach((v, i) => {
    const owner = infos.value[i]?.data?.parsed?.info?.owner;
    if (!owner) return;
    if (!PublicKey.isOnCurve(new PublicKey(owner).toBytes())) { pdaOwners.push({ owner, amount: BigInt(v.amount) }); return; } // PDA = curve / pool / vault
    if (n < 10) { sum += BigInt(v.amount); n++; }
  });
  // reserve minted at creation to an address with no account behind it (pump.fun 2026: 1B of a 2B supply):
  // not traded supply, left out of the denominator (curve / pool vaults are real program accounts and stay in)
  let reserved = 0n;
  if (pdaOwners.length) {
    const o = await rpc<{ value: ({ owner: string; space?: number; data: unknown } | null)[] }>('getMultipleAccounts', [pdaOwners.map(p => p.owner), { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
    o?.value.forEach((acc, i) => { if (!acc || (acc.owner === SYSTEM && !acc.space)) reserved += pdaOwners[i].amount; });
  }
  const denom = reserved > 0n && reserved < supplyRaw ? supplyRaw - reserved : supplyRaw;
  return Number((sum * 10_000n) / denom) / 100;
}

// ------------------------------------------------------------------ funded-by (forever, in the DB)
type Funder = { funder: string; type: string | null } | null;
let fundDb: DB | null = null;
export function setFundingDb(db: DB | null) { fundDb = db; funderMem.clear(); }
const funderMem = new Map<string, Funder>();
function fundGet(w: string): Funder | undefined {
  if (funderMem.has(w)) return funderMem.get(w)!;
  const r = fundDb?.prepare('SELECT funder, type FROM funded_by WHERE wallet = ?').get(w) as { funder: string | null; type: string | null } | undefined;
  if (!r) return undefined;
  const v = r.funder ? { funder: r.funder, type: r.type } : null;
  funderMem.set(w, v);
  return v;
}
function fundSet(w: string, v: Funder, source: string) {
  if (funderMem.size > 20_000) funderMem.clear();
  funderMem.set(w, v);
  fundDb?.prepare('INSERT OR REPLACE INTO funded_by (wallet, funder, type, source, at) VALUES (?,?,?,?,?)').run(w, v?.funder ?? null, v?.type ?? null, source, Date.now());
}

interface ParsedIx { program?: string; parsed?: unknown }
interface RpcTx {
  slot: number;
  transaction: { message: { accountKeys: ({ pubkey: string } | string)[]; instructions: ParsedIx[] } };
  meta: { err: unknown; preTokenBalances?: TokBal[]; postTokenBalances?: TokBal[]; innerInstructions?: { instructions: ParsedIx[] }[] } | null;
}
interface TokBal { mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }
// version 1 transactions exist on mainnet (2026): ask for them, else the RPC refuses the whole call
const TX_OPTS = { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' };

/** First funder of `wallet` without Helius: the oldest tx of a short history, its incoming SOL transfer.
 *  undefined = cannot tell cheaply (long history / RPC error), null = no funding transfer found. */
export async function fundedByRpc(wallet: string, call: <T>(m: string, p: unknown) => Promise<T> = rpc): Promise<Funder | undefined> {
  const sigs = await call<{ signature: string; err: unknown }[]>('getSignaturesForAddress', [wallet, { limit: 1000 }]);
  if (sigs.length >= 1000) return undefined;
  if (!sigs.length) return null;
  const tx = await call<RpcTx | null>('getTransaction', [sigs[sigs.length - 1].signature, TX_OPTS]);
  if (!tx) return undefined;
  const all = [...(tx.transaction.message.instructions ?? []), ...(tx.meta?.innerInstructions ?? []).flatMap(i => i.instructions)];
  for (const ix of all) {
    const p = ix.parsed as { type?: string; info?: { source?: string; destination?: string; newAccount?: string } } | undefined;
    if (ix.program !== 'system' || !p?.info?.source) continue;
    const hit = ((p.type === 'transfer' || p.type === 'transferWithSeed') && p.info.destination === wallet) || (p.type === 'createAccount' && p.info.newAccount === wallet);
    if (hit) return { funder: p.info.source, type: await funderKind(p.info.source, call) };
  }
  return null;
}
/** Exchange / service hot wallets (1000+ transactions within a day) are not insider links: the Helius Wallet API
 *  labels them, the free path detects them by activity. One call per funder, memoized. */
const kindMemo = new Map<string, string | null>();
async function funderKind(funder: string, call: <T>(m: string, p: unknown) => Promise<T>): Promise<string | null> {
  if (kindMemo.has(funder)) return kindMemo.get(funder)!;
  const sigs = await call<{ blockTime?: number | null }[]>('getSignaturesForAddress', [funder, { limit: 1000 }]).catch(() => null);
  const last = sigs && sigs.length >= 1000 ? sigs[sigs.length - 1].blockTime ?? 0 : 0;
  const kind = last && Date.now() / 1000 - last < 86_400 ? 'service' : null;
  if (kindMemo.size > 5000) kindMemo.clear();
  kindMemo.set(funder, kind);
  return kind;
}

/** Wallet that first funded `wallet` + its type (exchange etc.): Helius Wallet API within the budget, else plain RPC. Cached forever. */
export async function fundedByInfo(wallet: string): Promise<Funder> {
  return (await fundedByLookup(wallet)) ?? null;
}
/** Same, but undefined = cannot tell right now (not cached; launch analysis then is not final).
 *  Free RPC first (2 calls; early buyers / insiders are fresh wallets with a short history), the Helius
 *  Wallet API (100 credits) only for wallets with a long history, within the budget. */
export async function fundedByLookup(wallet: string): Promise<Funder | undefined> {
  const c = fundGet(wallet);
  if (c !== undefined) return c;
  const free = await fundedByRpc(wallet).catch(() => undefined);
  if (free !== undefined) { fundSet(wallet, free, 'rpc'); return free; }
  const r = await rest('wallet:funded-by', `https://api.helius.xyz/v1/wallet/${wallet}/funded-by?api-key=${config.heliusKey}`);
  if (!r) return undefined;
  const j = await r.json().catch(() => null) as { funder?: string; funderType?: string | null; funderName?: string | null } | null;
  const v = j?.funder ? { funder: j.funder, type: j.funderType ?? (j.funderName ? 'service' : null) } : null;
  fundSet(wallet, v, 'helius');
  return v;
}
export async function fundedBy(wallet: string): Promise<string | null> {
  return (await fundedByInfo(wallet))?.funder ?? null;
}

// ------------------------------------------------------------------ launch transactions
/** Same shape as Helius Enhanced Transactions, built from getTransaction token balance deltas (free RPC). */
export function txFromRpc(sig: string, t: RpcTx, curve: string): ParsedTx {
  const k0 = t.transaction.message.accountKeys[0];
  const feePayer = typeof k0 === 'string' ? k0 : k0?.pubkey;
  const delta = new Map<string, Map<string, number>>(); // mint -> owner -> ui delta
  const add = (b: TokBal, sign: number) => {
    if (!b.owner) return;
    const ui = Number(b.uiTokenAmount.amount) / 10 ** b.uiTokenAmount.decimals;
    const m = delta.get(b.mint) ?? new Map<string, number>();
    m.set(b.owner, (m.get(b.owner) ?? 0) + sign * ui);
    delta.set(b.mint, m);
  };
  for (const b of t.meta?.preTokenBalances ?? []) add(b, -1);
  for (const b of t.meta?.postTokenBalances ?? []) add(b, 1);
  const tokenTransfers: NonNullable<ParsedTx['tokenTransfers']> = [];
  const curveBefore = (t.meta?.preTokenBalances ?? []).some(b => b.owner === curve);
  const isCreate = !curveBefore && (t.meta?.postTokenBalances ?? []).some(b => b.owner === curve);
  if (!t.meta?.err) for (const [mint, owners] of delta) for (const [owner, d] of owners) {
    if (owner === curve || Math.abs(d) < 1e-9) continue;
    tokenTransfers.push(d > 0 ? { mint, fromUserAccount: curve, toUserAccount: owner, tokenAmount: d } : { mint, fromUserAccount: owner, toUserAccount: curve, tokenAmount: -d });
  }
  return { signature: sig, slot: t.slot, feePayer, tokenTransfers, ...(isCreate ? { isCreate } : {}) };
}

/** Parse launch transactions: Helius Enhanced Transactions within the budget, else getTransaction over the free RPC
 *  (needs the bonding curve address). null = could not parse all of them (the caller answers "no data"). */
export async function parseTxs(sigs: string[], curve?: string): Promise<ParsedTx[] | null> {
  if (!sigs.length) return [];
  const list = sigs.slice(0, 100);
  const r = await rest('enhanced:transactions', `https://api.helius.xyz/v0/transactions?api-key=${config.heliusKey}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transactions: list }),
  });
  if (r) { const j = await r.json().catch(() => null) as ParsedTx[] | null; if (Array.isArray(j)) return j; }
  if (!curve) return null;
  return parseTxsRpc(list.slice(0, 60), curve);
}
/** free path: earliest transactions, 4 at a time (the public RPC limits getTransaction per IP) */
export async function parseTxsRpc(sigs: string[], curve: string, call: <T>(m: string, p: unknown) => Promise<T> = rpc): Promise<ParsedTx[] | null> {
  const out: ParsedTx[] = [];
  for (let i = 0; i < sigs.length; i += 4) {
    const got = await Promise.all(sigs.slice(i, i + 4).map(s => call<RpcTx | null>('getTransaction', [s, TX_OPTS]).then(t => (t ? txFromRpc(s, t, curve) : null)).catch(() => null)));
    if (got.some(g => g === null)) return null; // an incomplete picture is worse than "no data"
    out.push(...(got as ParsedTx[]));
  }
  return out;
}

const SYSTEM = '11111111111111111111111111111111';
const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
/** Which base58 strings are SPL mints and which are plain wallets (one getMultipleAccounts per 100). */
export async function classifyAddrs(addrs: string[]): Promise<Record<string, 'mint' | 'wallet' | 'other'>> {
  const out: Record<string, 'mint' | 'wallet' | 'other'> = {};
  const valid = addrs.filter(a => { try { new PublicKey(a); return true; } catch { out[a] = 'other'; return false; } });
  for (let i = 0; i < valid.length; i += 100) {
    const part = valid.slice(i, i + 100);
    const r = await rpc<{ value: ({ owner: string; data: { parsed?: { type?: string } } | unknown; space?: number } | null)[] }>('getMultipleAccounts', [part, { encoding: 'jsonParsed' }]);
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
  for (const w of wallets.slice(0, 10)) {
    const r = await rpc<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(
      'getTokenAccountsByOwner', [w, { mint }, { encoding: 'jsonParsed' }]);
    if (r.value.some(a => BigInt(a.account.data.parsed.info.tokenAmount.amount) > 0n)) return true;
  }
  return false;
}
