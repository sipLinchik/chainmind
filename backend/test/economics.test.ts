// Unit tests: creator fee split, profit above the high-water mark, holder payouts, daily prize,
// leaderboard eligibility, tiers, admin settings validation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { DEFAULT_SETTINGS, getSettings, updateSettings } from '../src/platform/settings.ts';
import type { Settings } from '../src/platform/settings.ts';
import {
  feeSplitFor, splitAmount, settleHwm, applyDeposit, holderPayouts, splitPlatformIncome, rankDaily, rankAllTime, rankNew,
  dailyPrizeDecision, resolveTier, copyFee, canCopyMore, periodPnl,
} from '../src/platform/economics.ts';
import type { AgentPerf, Holder } from '../src/platform/economics.ts';

const S: Settings = DEFAULT_SETTINGS;
const SOL = 1_000_000_000n;

test('fee split: 50/40/10 by default, tier lowers platform share and the rest goes to the bank', () => {
  assert.deepEqual(feeSplitFor(S, 'burn'), { bankBps: 5000, rewardBps: 4000, platformBps: 1000 });
  assert.deepEqual(feeSplitFor(S, 'holders', 500), { bankBps: 5500, rewardBps: 4000, platformBps: 500 });
  assert.deepEqual(feeSplitFor(S, 'burn', 200), { bankBps: 5800, rewardBps: 4000, platformBps: 200 });
  assert.deepEqual(feeSplitFor(S, 'private'), { bankBps: 9000, rewardBps: 0, platformBps: 1000 });
  const parts = splitAmount(1_000_000_007n, feeSplitFor(S, 'burn'));
  assert.equal(parts.reward, 400_000_002n);
  assert.equal(parts.platform, 100_000_000n);
  assert.equal(parts.bank + parts.reward + parts.platform, 1_000_000_007n, 'nothing lost to rounding');
  // admin changed the split: applies to new agents
  const s2 = { ...S, fees: { bankBps: 6000, rewardBps: 3000, platformBps: 1000 } };
  assert.deepEqual(feeSplitFor(s2, 'holders'), { bankBps: 6000, rewardBps: 3000, platformBps: 1000 });
});

test('high-water mark: only new profit is shared, recovery after a loss pays nothing, deposits are not profit', () => {
  let hwm = applyDeposit(0n, 1n * SOL);          // starting bank 1 SOL
  let bank = 1n * SOL;
  bank = 13n * SOL / 10n;                          // +0.3 SOL profit
  let r = settleHwm(bank, hwm, 5000);
  assert.equal(r.share, 150_000_000n);             // 50% of 0.3
  assert.equal(r.newBank, 1_150_000_000n);
  assert.equal(r.newHwm, 1_150_000_000n);
  hwm = r.newHwm; bank = r.newBank;
  bank = 800_000_000n;                             // loss
  r = settleHwm(bank, hwm, 5000);
  assert.equal(r.share, 0n); assert.equal(r.newHwm, hwm);
  bank = 1_150_000_000n;                           // recovered to the mark: still nothing
  r = settleHwm(bank, hwm, 5000);
  assert.equal(r.share, 0n);
  bank = 1_250_000_000n;                           // 0.1 above the mark
  r = settleHwm(bank, hwm, 5000);
  assert.equal(r.share, 50_000_000n);
  // top-up of 2 SOL raises the mark, so it is not profit
  hwm = applyDeposit(r.newHwm, 2n * SOL); bank = r.newBank + 2n * SOL;
  assert.equal(settleHwm(bank, hwm, 5000).share, 0n);
  // profit share configurable
  assert.equal(settleHwm(2n * SOL, 1n * SOL, 2500).share, 250_000_000n);
});

test('holder payouts: pro-rata of supply, min share and dust filters, excluded curve/pool, cap never exceeded', () => {
  const supply = 1_000_000_000_000_000n;           // pump.fun: 1e9 tokens * 1e6
  const pool = 2n * SOL;
  const holders: Holder[] = [
    { wallet: 'CURVE', tokenAccount: 'curveTA', amount: supply * 70n / 100n },
    { wallet: 'A', tokenAccount: 'ta1', amount: supply * 10n / 100n },
    { wallet: 'B', tokenAccount: 'ta2', amount: supply * 5n / 100n },
    { wallet: 'C', tokenAccount: 'ta3', amount: supply / 2000n },        // 0.05% < min share 0.1%
    { wallet: 'D', tokenAccount: 'ta4', amount: supply * 2n / 1000n },   // 0.2%
    { wallet: 'A', tokenAccount: 'ta5', amount: supply / 100n },         // duplicate wallet: skipped
  ];
  const p = holderPayouts(pool, supply, holders, { minShareBps: 10, minPayoutLamports: 1_000_000, exclude: new Set(['CURVE']) });
  assert.deepEqual(p.map(x => [x.wallet, x.lamports]), [['A', 200_000_000n], ['B', 100_000_000n], ['D', 4_000_000n]]);
  for (const x of p) {
    const h = holders.find(y => y.tokenAccount === x.tokenAccount)!;
    assert.ok(x.lamports * supply <= pool * h.amount, 'on-chain OverShare cap holds');
  }
  assert.ok(p.reduce((s, x) => s + x.lamports, 0n) <= pool);
  // dust threshold drops small payouts
  const p2 = holderPayouts(pool, supply, holders, { minShareBps: 10, minPayoutLamports: 50_000_000, exclude: new Set(['CURVE']) });
  assert.deepEqual(p2.map(x => x.wallet), ['A', 'B']);
  assert.deepEqual(holderPayouts(0n, supply, holders, { minShareBps: 0, minPayoutLamports: 0 }), []);
});

test('platform income: 50% platform token burn / 50% daily prize; configurable', () => {
  assert.deepEqual(splitPlatformIncome(1_000_000_001n, S), { platformTokenBurn: 500_000_001n, prizePool: 500_000_000n });
  assert.deepEqual(splitPlatformIncome(1000n, { ...S, platformSplit: { platformTokenBurnBps: 3000, dailyPrizeBps: 7000 } }), { platformTokenBurn: 300n, prizePool: 700n });
});

const perf = (id: string, o: Partial<AgentPerf>): AgentPerf => ({ id, name: id, ticker: id, mint: `mint_${id}`, createdAt: 1, launchedAt: 1,
  equityNow: SOL, equityStart: SOL, depositsInPeriod: 0n, depositsTotal: SOL, bank: SOL, tradesInPeriod: 5, ...o });

test('leaderboard: daily PnL %, thresholds from admin, deposits are not PnL; all-time and new tabs', () => {
  assert.equal(periodPnl({ equityNow: 15n * SOL / 10n, equityStart: SOL, depositsInPeriod: 0n }).pnlPct, 50);
  assert.equal(periodPnl({ equityNow: 2n * SOL, equityStart: SOL, depositsInPeriod: SOL }).pnlPct, 0, 'top-up is not profit');
  const agents = [
    perf('a', { equityNow: 12n * SOL / 10n }),                                      // +20%
    perf('b', { equityNow: 15n * SOL / 10n }),                                      // +50%
    perf('c', { equityNow: 30n * SOL / 10n, tradesInPeriod: 2 }),                   // +200% but 2 trades
    perf('d', { equityNow: 2n * SOL / 10n, bank: 2n * SOL / 10n, equityStart: SOL / 10n }), // bank 0.2 < 0.3
    perf('e', { equityNow: 9n * SOL / 10n }),                                       // -10%
    perf('h', { equityNow: 9n * SOL, hidden: true }),
  ];
  const r = rankDaily(agents, S.leaderboard);
  assert.deepEqual(r.filter(x => x.eligible).map(x => [x.id, x.rank]), [['b', 1], ['a', 2], ['e', 3]]);
  assert.match(r.find(x => x.id === 'c')!.reason!, /fewer than 3 trades/);
  assert.match(r.find(x => x.id === 'd')!.reason!, /bank below 0.3 SOL/);
  assert.ok(!r.some(x => x.id === 'h'), 'hidden agents never shown');
  // admin lowers thresholds: c becomes #1
  const r2 = rankDaily(agents, { ...S.leaderboard, minTradesDay: 1 });
  assert.equal(r2[0].id, 'c'); assert.equal(r2[0].rank, 1);
  const all = rankAllTime([perf('x', { equityNow: 3n * SOL, depositsTotal: 2n * SOL }), perf('y', { equityNow: SOL, depositsTotal: 0n })]);
  assert.equal(all[0].pnlPct, 50); assert.equal(all[1].eligible, false);
  const now = 100 * 3_600_000;
  const nw = rankNew([perf('old', { launchedAt: now - 30 * 3_600_000 }), perf('n1', { launchedAt: now - 3_600_000 }), perf('n2', { launchedAt: now - 60_000 })], S.leaderboard, now);
  assert.deepEqual(nw.map(x => x.id), ['n2', 'n1']);
});

test('daily prize: whole pool buys back agent #1 coin; no winner rolls over', () => {
  const ranked = rankDaily([perf('a', { equityNow: 12n * SOL / 10n }), perf('b', { equityNow: 15n * SOL / 10n })], S.leaderboard);
  const d = dailyPrizeDecision(ranked, 300_000_000n);
  assert.equal(d.winner!.id, 'b'); assert.equal(d.amount, 300_000_000n); assert.equal(d.rollover, 0n);
  const none = dailyPrizeDecision(rankDaily([perf('a', { tradesInPeriod: 0 })], S.leaderboard), 300_000_000n);
  assert.equal(none.winner, null); assert.equal(none.rollover, 300_000_000n);
  const small = dailyPrizeDecision(ranked, 10n);
  assert.equal(small.amount, 0n); assert.equal(small.rollover, 10n);
  // #1 without a coin (private agent) cannot be bought back
  const priv = dailyPrizeDecision(rankDaily([perf('p', { mint: null, equityNow: 2n * SOL })], S.leaderboard), SOL);
  assert.equal(priv.winner, null);
});

test('tiers: by USD on wallets at current price; beta mode = admin-assigned tier; limits and copy fee', () => {
  const t = S.tiers;
  assert.equal(resolveTier(t, { holdingsUsd: 0, betaMode: false }).id, 'all');
  assert.equal(resolveTier(t, { holdingsUsd: 99.99, betaMode: false }).id, 'all');
  assert.equal(resolveTier(t, { holdingsUsd: 100, betaMode: false }).id, 'holder');
  assert.equal(resolveTier(t, { holdingsUsd: 5000, betaMode: false }).id, 'pro');
  assert.equal(resolveTier(t, { holdingsUsd: null, betaMode: false }).id, 'all');
  assert.equal(resolveTier(t, { holdingsUsd: 5000, betaMode: true }).id, 'all', 'beta ignores balances');
  assert.equal(resolveTier(t, { holdingsUsd: 0, betaMode: true, betaTierId: 'pro' }).id, 'pro');
  assert.equal(copyFee(SOL, t[0]), 5_000_000n);   // 0.5%
  assert.equal(copyFee(SOL, t[1]), 2_500_000n);   // 0.25%
  assert.equal(copyFee(SOL, t[2]), 0n);
  assert.equal(canCopyMore(t[0], 0), true); assert.equal(canCopyMore(t[0], 1), false);
  assert.equal(canCopyMore(t[1], 4), true); assert.equal(canCopyMore(t[1], 5), false);
  assert.equal(canCopyMore(t[2], 1000), true);
  // thresholds changed in admin
  const t2 = [{ ...t[0] }, { ...t[1], minUsd: 50 }, { ...t[2], minUsd: 500 }];
  assert.equal(resolveTier(t2, { holdingsUsd: 60, betaMode: false }).id, 'holder');
});

test('admin settings: validated, stored without redeploy, audited', () => {
  const db = openDb(':memory:');
  assert.equal(getSettings(db).fees.platformBps, 1000);
  const s = updateSettings(db, { holders: { minShareBps: 25 }, platformTokenCa: 'So11111111111111111111111111111111111111112' }, 'admin');
  assert.equal(s.holders.minShareBps, 25);
  assert.equal(s.holders.minPayoutLamports, DEFAULT_SETTINGS.holders.minPayoutLamports, 'deep merge keeps other fields');
  assert.equal(getSettings(db).platformTokenCa, 'So11111111111111111111111111111111111111112');
  assert.throws(() => updateSettings(db, { fees: { bankBps: 6000 } }, 'admin'), /100%/);
  assert.throws(() => updateSettings(db, { tiers: [{ ...DEFAULT_SETTINGS.tiers[0], minUsd: 5 }] }, 'admin'), /base tier/);
  assert.throws(() => updateSettings(db, { unknownKey: 1 }, 'admin'));
  const log = db.prepare('SELECT action, details_json FROM admin_audit').all() as { action: string; details_json: string }[];
  assert.equal(log.length, 1);
  assert.match(log[0].details_json, /holders.minShareBps/);
});
