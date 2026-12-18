// Pure economics (no I/O): creator fee split, profit above the high-water mark, holder payouts,
// platform share split + daily prize, leaderboard ranking, tiers. Everything is integer lamports.
import type { Settings, Tier } from './settings.ts';

export type CoinMode = 'burn' | 'holders' | 'private';
export interface FeeSplit { bankBps: number; rewardBps: number; platformBps: number }

/**
 * Creator fee split for a new agent. Default 50/40/10; the platform share comes from the
 * creator's tier and the difference goes to the agent bank. Private agents have no coin.
 */
export function feeSplitFor(s: Settings, mode: CoinMode, platformBps = s.fees.platformBps): FeeSplit {
  const rewardBps = mode === 'private' ? 0 : s.fees.rewardBps;
  const p = Math.min(platformBps, 10_000 - rewardBps);
  return { bankBps: 10_000 - rewardBps - p, rewardBps, platformBps: p };
}

/** Splits an amount by bps shares; rounding dust goes to the first share (the bank). */
export function splitAmount(lamports: bigint, split: FeeSplit): { bank: bigint; reward: bigint; platform: bigint } {
  const reward = (lamports * BigInt(split.rewardBps)) / 10_000n;
  const platform = (lamports * BigInt(split.platformBps)) / 10_000n;
  return { bank: lamports - reward - platform, reward, platform };
}

/**
 * Profit above the high-water mark. Mirrors the on-chain SettleProfit: if bank > hwm,
 * profitBps of (bank - hwm) leaves the bank by the coin mode and the mark becomes bank - share.
 * A recovery after a loss (bank <= hwm) pays nothing and does not move the mark.
 * Deposits raise the mark first (they are not profit), see `applyDeposit`.
 */
export function settleHwm(bank: bigint, hwm: bigint, profitBps: number): { share: bigint; newHwm: bigint; newBank: bigint } {
  if (bank <= hwm) return { share: 0n, newHwm: hwm, newBank: bank };
  const share = ((bank - hwm) * BigInt(profitBps)) / 10_000n;
  return { share, newHwm: bank - share, newBank: bank - share };
}
/** Deposits (starting bank, top-ups, 50% creator fees) are capital, not profit: they raise the mark. */
export function applyDeposit(hwm: bigint, deposit: bigint): bigint { return hwm + deposit; }

export interface Holder { wallet: string; tokenAccount: string; amount: bigint }
export interface Payout { wallet: string; tokenAccount: string; lamports: bigint }

/**
 * Holder payouts from the reward pool, pro-rata to the share of total supply (same cap the
 * program enforces: amount * supply <= pool * balance). Holders below the min share or whose
 * payout is below the dust threshold are skipped; their part stays in the pool for later.
 * Excluded addresses (bonding curve, pools, the reward pool itself) never receive anything.
 */
export function holderPayouts(pool: bigint, supply: bigint, holders: Holder[], opts: { minShareBps: number; minPayoutLamports: number; exclude?: Set<string> }): Payout[] {
  if (pool <= 0n || supply <= 0n) return [];
  const seen = new Set<string>();
  const out: Payout[] = [];
  for (const h of [...holders].sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))) {
    if (h.amount <= 0n || opts.exclude?.has(h.wallet) || opts.exclude?.has(h.tokenAccount) || seen.has(h.wallet)) continue;
    if (h.amount * 10_000n < supply * BigInt(opts.minShareBps)) continue;
    const lamports = (pool * h.amount) / supply;
    if (lamports < BigInt(opts.minPayoutLamports) || lamports <= 0n) continue;
    seen.add(h.wallet);
    out.push({ wallet: h.wallet, tokenAccount: h.tokenAccount, lamports });
  }
  return out;
}

/** Platform income split: X% buys back and burns the platform token, the rest goes to the daily prize pool. */
export function splitPlatformIncome(lamports: bigint, s: Settings): { platformTokenBurn: bigint; prizePool: bigint } {
  const prizePool = (lamports * BigInt(s.platformSplit.dailyPrizeBps)) / 10_000n;
  return { platformTokenBurn: lamports - prizePool, prizePool };
}

// ------------------------------------------------------------------ leaderboard
export interface AgentPerf {
  id: string; name: string; ticker: string; mint: string | null; createdAt: number; launchedAt: number | null;
  /** equity (bank + open positions at market) now */
  equityNow: bigint;
  /** equity at the start of the period (or at launch if later) */
  equityStart: bigint;
  /** deposits during the period (starting bank, top-ups, fee share to bank) */
  depositsInPeriod: bigint;
  /** all-time deposits */
  depositsTotal: bigint;
  /** current free bank */
  bank: bigint;
  tradesInPeriod: number;
  hidden?: boolean;
  /** the official $CHAINMIND trader: listed, never ranked for the daily prize */
  official?: boolean;
}
export const OFFICIAL_NOT_RANKED = 'official $CHAINMIND trader: not in the daily prize race';
export interface Ranked extends AgentPerf { pnlPct: number; pnlLamports: bigint; eligible: boolean; reason: string | null; rank: number | null }

/** PnL% of a period: (equity now - equity at start - deposits) / (equity at start + deposits). */
export function periodPnl(p: Pick<AgentPerf, 'equityNow' | 'equityStart' | 'depositsInPeriod'>): { pnlLamports: bigint; pnlPct: number } {
  const base = p.equityStart + p.depositsInPeriod;
  const pnl = p.equityNow - base;
  return { pnlLamports: pnl, pnlPct: base > 0n ? Number((pnl * 1_000_000n) / base) / 10_000 : 0 };
}

export function rankDaily(agents: AgentPerf[], lb: Settings['leaderboard']): Ranked[] {
  const rows: Ranked[] = agents.filter(a => !a.hidden).map(a => {
    const { pnlLamports, pnlPct } = periodPnl(a);
    let reason: string | null = null;
    if (a.official) reason = OFFICIAL_NOT_RANKED;
    else if (a.bank < BigInt(lb.minBankLamports)) reason = `bank below ${lb.minBankLamports / 1e9} SOL`;
    else if (a.tradesInPeriod < lb.minTradesDay) reason = `fewer than ${lb.minTradesDay} ${lb.minTradesDay === 1 ? 'trade' : 'trades'} today`;
    return { ...a, pnlPct, pnlLamports, eligible: !reason, reason, rank: null };
  });
  rows.sort((x, y) => (Number(y.eligible) - Number(x.eligible)) || (y.pnlPct - x.pnlPct) || (y.pnlLamports > x.pnlLamports ? 1 : y.pnlLamports < x.pnlLamports ? -1 : 0) || x.createdAt - y.createdAt);
  let r = 0;
  for (const row of rows) if (row.eligible) row.rank = ++r;
  return rows;
}

export function rankAllTime(agents: AgentPerf[]): Ranked[] {
  const rows: Ranked[] = agents.filter(a => !a.hidden).map(a => {
    const { pnlLamports, pnlPct } = periodPnl({ equityNow: a.equityNow, equityStart: 0n, depositsInPeriod: a.depositsTotal });
    return { ...a, pnlPct, pnlLamports, eligible: a.depositsTotal > 0n, reason: a.depositsTotal > 0n ? null : 'no bank yet', rank: null };
  });
  rows.sort((x, y) => (Number(y.eligible) - Number(x.eligible)) || (y.pnlPct - x.pnlPct) || x.createdAt - y.createdAt);
  let r = 0;
  for (const row of rows) if (row.eligible) row.rank = ++r;
  return rows;
}

export function rankNew(agents: AgentPerf[], lb: Settings['leaderboard'], now: number): Ranked[] {
  return agents.filter(a => !a.hidden && (a.launchedAt ?? a.createdAt) >= now - lb.newAgentHours * 3_600_000)
    .sort((x, y) => (y.launchedAt ?? y.createdAt) - (x.launchedAt ?? x.createdAt))
    .map((a, i) => ({ ...a, ...periodPnl({ equityNow: a.equityNow, equityStart: 0n, depositsInPeriod: a.depositsTotal }), eligible: true, reason: null, rank: i + 1 }));
}

/** Daily prize: the whole pool buys back the coin of agent #1 of the day. No eligible agent or no coin: pool rolls over. */
export function dailyPrizeDecision(ranked: Ranked[], pool: bigint, minLamports = 1_000_000n): { winner: Ranked | null; amount: bigint; rollover: bigint; reason: string } {
  const winner = ranked.find(r => r.rank === 1 && r.mint) ?? null;
  if (!winner) return { winner: null, amount: 0n, rollover: pool, reason: 'no eligible agent with a coin: the pool rolls over to the next period' };
  if (pool < minLamports) return { winner, amount: 0n, rollover: pool, reason: 'pool is below the minimum: rolls over' };
  return { winner, amount: pool, rollover: 0n, reason: `agent #1 of the day: ${winner.name} (${winner.pnlPct.toFixed(2)}%)` };
}

// ------------------------------------------------------------------ tiers
export interface TierInput { holdingsUsd: number | null; betaTierId?: string | null; betaMode: boolean }
/**
 * Tier by the USD value of platform tokens on all of the user's wallets, at the current price,
 * no averaging. Beta mode (no CA): the tier the admin assigned, otherwise the base tier.
 */
export function resolveTier(tiers: Tier[], inp: TierInput): Tier {
  if (inp.betaMode) return tiers.find(t => t.id === inp.betaTierId) ?? tiers[0];
  const usd = inp.holdingsUsd ?? 0;
  let best = tiers[0];
  for (const t of tiers) if (usd >= t.minUsd && t.minUsd >= best.minUsd) best = t;
  return best;
}

/** Copy fee for a copied trade (lamports). */
export function copyFee(lamports: bigint, tier: Tier): bigint { return (lamports * BigInt(tier.copyFeeBps)) / 10_000n; }

/** Can the user start copying one more agent? */
export function canCopyMore(tier: Tier, activeCopies: number): boolean { return tier.copyAgents == null || activeCopies < tier.copyAgents; }
