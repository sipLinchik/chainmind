// Market data facade used by the agent engine. Live implementation over Jupiter / Helius /
// Solana Tracker / twitterapi.io; tests inject their own implementation.
import * as jup from './jupiter.ts';
import * as helius from './helius.ts';
import * as launch from './launch.ts';
import { solanaTracker } from './solanaTracker.ts';
import { twitter } from './twitter.ts';

const launchDeps: launch.LaunchDeps = {
  rpc: (m, p) => helius.rpc(m, p), parseTxs: (s, curve) => helius.parseTxs(s, curve), fundedBy: w => helius.fundedByLookup(w),
};
/**
 * Metrics that cost on-chain lookups (launch analysis, holders scan, linked wallets). The engine checks
 * every other rule of the strategy first (Jupiter feed data, free) and asks for these only when the coin
 * passed all of them: a new pump.fun coin that fails "liquidity > $5k" never costs a launch analysis.
 */
export const EXPENSIVE_METRICS = new Set(['top10_pct', 'bundle_pct', 'sniper_pct', 'early_buyers_pct', 'insider_pct', 'linked_wallets_bought']);
const top10Cache = new Map<string, { at: number; v: number | null }>();
const TOP10_TTL_MS = 120_000;
import { isStable } from '../strategy/catalog.ts';
import type { Rules } from '../strategy/rules.ts';
import type { Candidate, TokenSnapshot, XAccount } from './types.ts';

export interface Market {
  candidates(rules: Rules, sinceMs: number): Promise<Candidate[]>;
  snapshot(mint: string, needed: Set<string>, cand?: Candidate): Promise<TokenSnapshot>;
  pricesUsd(mints: string[]): Promise<Record<string, number>>;
  solUsd(): Promise<number>;
}

const NOW = () => Date.now();

function fromJup(t: jup.JupToken): TokenSnapshot {
  const created = Date.parse(t.firstPool?.createdAt ?? t.createdAt ?? '') || null;
  const vol = (s?: jup.JupStats) => (s ? (s.buyVolume ?? 0) + (s.sellVolume ?? 0) : null);
  const m: Record<string, number | null> = {
    token_age_min: created ? (NOW() - created) / 60_000 : null,
    holders: t.holderCount ?? null,
    liquidity_usd: t.liquidity ?? null,
    mcap_usd: t.mcap ?? null,
    volume_5m_usd: vol(t.stats5m), volume_1h_usd: vol(t.stats1h), volume_24h_usd: vol(t.stats24h),
    price_change_5m_pct: t.stats5m?.priceChange ?? null, price_change_1h_pct: t.stats1h?.priceChange ?? null,
    bonding_progress_pct: typeof t.bondingCurve === 'number' ? t.bondingCurve : null,
    mint_authority_disabled: t.audit?.mintAuthorityDisabled == null ? null : t.audit.mintAuthorityDisabled ? 1 : 0,
    freeze_authority_disabled: t.audit?.freezeAuthorityDisabled == null ? null : t.audit.freezeAuthorityDisabled ? 1 : 0,
    dev_launches: t.audit?.devMints ?? null,
    dev_hold_pct: t.audit?.devBalancePercentage ?? null,
    dev_sold: t.audit?.devBalancePercentage == null ? null : t.audit.devBalancePercentage === 0 ? 1 : 0,
    organic_score: t.organicScore ?? null,
  };
  return { mint: t.id, symbol: t.symbol ?? null, name: t.name ?? null, description: null, launchpad: t.launchpad ?? null,
    tokenProgram: t.tokenProgram ?? null, decimals: t.decimals ?? null, priceUsd: t.usdPrice ?? null, createdAt: created,
    dev: t.dev ?? null, metrics: m, missing: {}, fetchedAt: NOW() };
}

const accountCache = new Map<string, { at: number; acc: XAccount | null }>();
async function xAccount(handle: string): Promise<XAccount | null> {
  const c = accountCache.get(handle);
  if (c && NOW() - c.at < 6 * 3_600_000) return c.acc;
  const a = await twitter.account(handle).catch(() => ({ noData: 'error' }));
  const acc = 'noData' in a ? null : a;
  accountCache.set(handle, { at: NOW(), acc });
  return acc;
}

export const liveMarket: Market = {
  async candidates(rules, sinceMs) {
    const out: Candidate[] = [];
    if (rules.universe === 'pumpfun_new') {
      for (const t of await jup.recent()) if ((t.launchpad ?? '').includes('pump')) out.push({ mint: t.id, source: 'pumpfun_new' });
    } else if (rules.universe === 'any_spl') {
      for (const t of await jup.trending('1h', 50)) if (!isStable(t.id, t.symbol)) out.push({ mint: t.id, source: 'any_spl' });
    } else if (rules.universe === 'x_calls' && twitter.available()) {
      for (const h of rules.callers) {
        const tw = await twitter.recentTweets(h, sinceMs).catch(() => ({ noData: 'error' }));
        if ('noData' in tw) continue;
        if (!tw.length) continue;
        const caller = await xAccount(h);
        for (const t of tw) for (const mint of t.mints) out.push({ mint, source: 'x_calls', tweet: t, caller: caller ?? undefined, callers: rules.callers });
      }
    }
    return out;
  },

  async snapshot(mint, needed, cand) {
    // saturated / rate-limited: let the engine retry later instead of judging the coin on "no data"
    const [t] = await jup.tokens([mint]).catch(e => { if (/_busy\b|jupiter_429|jupiter_5\d\d/.test(String(e))) throw e; return [] as jup.JupToken[]; });
    const s: TokenSnapshot = t ? fromJup(t) : { mint, symbol: null, name: null, description: null, launchpad: null, tokenProgram: null,
      decimals: null, priceUsd: null, createdAt: null, dev: null, metrics: {}, missing: { '*': 'token not found on Jupiter' }, fetchedAt: NOW() };
    const need = (m: string) => needed.has(m) && s.metrics[m] == null;
    let supplyRaw = 0n;
    if (need('top10_pct') || need('early_buyers_pct')) {
      supplyRaw = await helius.rpc<{ value: { amount: string } }>('getTokenSupply', [mint]).then(r => BigInt(r.value.amount)).catch(() => 0n);
    }
    if (need('liquidity_usd') || s.priceUsd == null) {
      const p = await jup.prices([mint]).catch(() => ({} as Record<string, { usdPrice: number; liquidity?: number }>));
      if (p[mint]) { s.priceUsd ??= p[mint].usdPrice; if (s.metrics.liquidity_usd == null && p[mint].liquidity != null) s.metrics.liquidity_usd = p[mint].liquidity!; }
      if (!t && p[mint]) delete s.missing['*'];
    }
    if (need('top10_pct')) {
      const c = top10Cache.get(mint);
      if (c && NOW() - c.at < TOP10_TTL_MS) s.metrics.top10_pct = c.v;
      else {
        const v = await helius.top10Pct(mint, supplyRaw).catch(() => undefined);
        if (v !== undefined) { if (top10Cache.size > 3000) top10Cache.clear(); top10Cache.set(mint, { at: NOW(), v }); }
        s.metrics.top10_pct = v ?? null;
        if (v === undefined) s.missing.top10_pct = 'Holders data is temporarily unavailable (RPC busy)';
      }
    }
    // bundle / snipers / early buyers / insiders: own launch analysis (Helius) + RugCheck, no Solana Tracker
    const launchNeeds = ['bundle_pct', 'sniper_pct', 'early_buyers_pct', 'insider_pct'].filter(need);
    if (launchNeeds.length) {
      if (supplyRaw <= 0n) supplyRaw = await helius.rpc<{ value: { amount: string; decimals: number } }>('getTokenSupply', [mint]).then(r => BigInt(r.value.amount)).catch(() => 0n);
      const supplyUi = Number(supplyRaw) / 10 ** (s.decimals ?? 6);
      const onCurve = (s.launchpad ?? '').includes('pump') || mint.endsWith('pump');
      const f = onCurve && supplyUi > 0 ? await launch.analyzeLaunch(launchDeps, mint, supplyUi, need('insider_pct')).catch(() => null) : null;
      if (f) for (const k of ['bundle_pct', 'sniper_pct', 'early_buyers_pct', 'insider_pct'] as const) if (need(k) && f[k] != null) s.metrics[k] = f[k];
      if (need('insider_pct')) {
        const rc = await launch.rugcheck(mint).catch(() => null);
        // stricter of the two views: own funding links vs RugCheck transfer networks
        if (rc?.insider_pct != null) s.metrics.insider_pct = Math.max(s.metrics.insider_pct ?? 0, rc.insider_pct);
      }
      // optional paid source (off: not bought) fills what our own analysis could not reach
      if (solanaTracker.available() && launchNeeds.some(k => s.metrics[k] == null)) {
        const r = await solanaTracker.risk(mint).catch(() => ({ noData: 'error' }));
        if (!('noData' in r)) for (const k of launchNeeds) if (s.metrics[k] == null && (r as unknown as Record<string, number | null>)[k] != null) s.metrics[k] = (r as unknown as Record<string, number | null>)[k];
      }
      const why = onCurve ? 'Launch history too long or not reachable for this token' : 'Launch data is available for pump.fun coins only';
      for (const k of launchNeeds) if (s.metrics[k] == null) s.missing[k] = why;
    }
    if (need('dev_hold_pct')) {
      const rc = await launch.rugcheck(mint).catch(() => null);
      if (rc?.creator_pct != null) s.metrics.dev_hold_pct = rc.creator_pct;
    }
    if (cand?.source === 'x_calls') {
      const acc = cand.caller ?? null;
      s.metrics.caller_account_age_days = acc?.createdAt ? (NOW() - acc.createdAt) / 86_400_000 : null;
      s.metrics.caller_followers = acc?.followers ?? null;
      if (needed.has('calls_count')) s.metrics.calls_count = twitter.callsCount(mint, cand.callers ?? (cand.tweet ? [cand.tweet.author] : []));
      if (need('linked_wallets_bought')) {
        const wallets = acc?.wallets ?? [];
        const held = wallets.length ? await helius.anyHolds(wallets, mint).catch(() => null) : null;
        s.metrics.linked_wallets_bought = held === null ? null : held ? 1 : 0;
        if (!wallets.length) s.missing.linked_wallets_bought = 'No wallets linked to this X account are known';
      }
    }
    for (const m of needed) if (s.metrics[m] == null && !s.missing[m]) s.missing[m] = 'no data for this token';
    return s;
  },

  async pricesUsd(mints) {
    const p = await jup.prices(mints);
    return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.usdPrice]));
  },
  async solUsd() {
    const p = await jup.prices([jup.SOL_MINT]);
    return p[jup.SOL_MINT]?.usdPrice ?? 0;
  },
};
