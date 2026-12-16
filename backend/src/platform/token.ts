// Platform token ($CHAINMIND) and tiers. CA empty = beta (tier set by admin, no price/swap).
// CA set in admin = price, built-in SOL->token swap, balance check and tiers turn on at once.
import { PublicKey } from '@solana/web3.js';
import type { DB } from '../db.ts';
import { kvGet, kvSet } from '../db.ts';
import { getSettings } from './settings.ts';
import type { Tier } from './settings.ts';
import { resolveTier } from './economics.ts';
import { tokenPriceUsd, tokenBalanceOf, tokenProgramOf } from '../chain/wallet.ts';
import { liveMarket } from '../data/market.ts';
import { withLane } from '../data/jupiter.ts';
import type { UserRow } from './auth.ts';
import { walletsOf } from './portfolio.ts';

export interface PriceInfo { ca: string; usd: number | null; source: string; decimals: number | null; at: number }
let priceCache: PriceInfo | null = null;
let solCache: { at: number; usd: number } | null = null;

/** SOL/USD: Jupiter, then CoinGecko; the last good value is reused if both fail (429 from the server IP). */
export async function solUsd(): Promise<number> {
  if (solCache && Date.now() - solCache.at < 60_000) return solCache.usd;
  let usd = await withLane('background', () => liveMarket.solUsd()).catch(() => 0);
  if (!(usd > 0)) {
    try {
      const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', { signal: AbortSignal.timeout(8_000) });
      usd = r.ok ? ((await r.json()) as { solana?: { usd?: number } }).solana?.usd ?? 0 : 0;
    } catch { usd = 0; }
  }
  if (usd > 0) solCache = { at: Date.now(), usd };
  return usd || solCache?.usd || 0;
}

/** Test hook / alternative sources. */
export const tokenDeps = {
  price: (ca: string) => tokenPriceUsd(ca, solUsd),
  balance: (owner: string, ca: string) => tokenBalanceOf(owner, ca),
};

export function isValidCa(ca: string): boolean {
  try { new PublicKey(ca); return true; } catch { return false; }
}

/** Checks a CA before saving it in admin: must be a token mint on the cluster the product uses. */
export async function probeCa(ca: string): Promise<{ ok: boolean; tokenProgram?: string; error?: string; price?: PriceInfo }> {
  if (!isValidCa(ca)) return { ok: false, error: 'not a valid address' };
  try {
    const tp = await tokenProgramOf(new PublicKey(ca));
    const p = await tokenDeps.price(ca);
    return { ok: true, tokenProgram: tp.toBase58(), price: { ca, ...p, at: Date.now() } };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

export async function platformPrice(db: DB, fresh = false): Promise<PriceInfo | null> {
  const ca = getSettings(db).platformTokenCa;
  if (!ca) return null;
  if (!fresh && priceCache && priceCache.ca === ca && Date.now() - priceCache.at < 30_000) return priceCache;
  const p = await tokenDeps.price(ca).catch(() => ({ usd: null, source: 'error', decimals: null }));
  if (p.usd == null) {
    // price source down: keep the last good price for up to an hour so tiers do not flap
    const last = kvGet(db, `price:${ca}`);
    if (last) { const l = JSON.parse(last) as PriceInfo; if (Date.now() - l.at < 3_600_000) return { ...l, source: `${l.source} (cached)` }; }
  } else kvSet(db, `price:${ca}`, JSON.stringify({ ca, ...p, at: Date.now() }));
  priceCache = { ca, ...p, at: Date.now() };
  return priceCache;
}

export interface TierView { tier: Tier; betaMode: boolean; holdingsUsd: number | null; holdingsRaw: string; wallets: { address: string; raw: string }[]; price: PriceInfo | null; next: Tier | null; tiers: Tier[] }

/** Tier of a user: USD value of platform tokens on all their wallets (portfolio + login wallet). */
export async function tierOf(db: DB, user: Pick<UserRow, 'id' | 'wallet' | 'beta_tier'>, fresh = false): Promise<TierView> {
  const s = getSettings(db);
  const ca = s.platformTokenCa;
  if (!ca) {
    const tier = resolveTier(s.tiers, { betaMode: true, betaTierId: user.beta_tier, holdingsUsd: null });
    return { tier, betaMode: true, holdingsUsd: null, holdingsRaw: '0', wallets: [], price: null, next: null, tiers: s.tiers };
  }
  const addrs = [...new Set([user.wallet, ...walletsOf(db, user.id).map(w => w.address)])];
  const bals = await Promise.all(addrs.map(async a => ({ address: a, raw: (await tokenDeps.balance(a, ca).catch(() => 0n)).toString() })));
  const raw = bals.reduce((x, b) => x + BigInt(b.raw), 0n);
  const price = await platformPrice(db, fresh);
  const decimals = price?.decimals ?? 6;
  const usd = price?.usd != null ? (Number(raw) / 10 ** decimals) * price.usd : null;
  const tier = resolveTier(s.tiers, { betaMode: false, holdingsUsd: usd });
  const next = s.tiers.find(t => t.minUsd > tier.minUsd) ?? null;
  return { tier, betaMode: false, holdingsUsd: usd, holdingsRaw: raw.toString(), wallets: bals, price, next, tiers: s.tiers };
}

/** Cheap tier lookup for background jobs (copy fee): same rules, errors fall back to the base tier. */
export async function tierFor(db: DB, userId: string): Promise<Tier> {
  const u = db.prepare('SELECT id, wallet, beta_tier FROM users WHERE id = ?').get(userId) as Pick<UserRow, 'id' | 'wallet' | 'beta_tier'> | undefined;
  if (!u) return getSettings(db).tiers[0];
  try { return (await tierOf(db, u)).tier; } catch { return getSettings(db).tiers[0]; }
}
