// End-to-end live check of what an x_calls agent sees: candidates from the shared X feed, then the
// snapshot with X metrics (caller age, followers, calls count, linked wallets) and launch metrics
// (bundle, snipers, insiders) computed without Solana Tracker. usage: node scripts/market-x-check.ts h1,h2
import { liveMarket } from '../src/data/market.ts';
import { initTwitter } from '../src/data/twitter.ts';
import { classifyAddrs, fundedByInfo } from '../src/data/helius.ts';
import { validateRules } from '../src/strategy/rules.ts';

const callers = (process.argv[2] ?? 'SolTokenScan,TheGoblinRadar,AiSolanaKols,solana_scout').split(',');
const x = initTwitter({ classify: a => classifyAddrs(a), fundedBy: w => fundedByInfo(w), pollSeconds: () => 90 });
x.lastPollAt = Date.now() - 2 * 3_600_000; // as if the feed had been running: look back 2 h on the first poll
const rules = validateRules({ v: 1, universe: 'x_calls', callers, filters: [], sensors: [], sizing: { type: 'pct_bank', pct: 10 }, exit: { takeProfitPct: null, stopLossPct: null, trailingStopPct: null, maxHoldMin: 60 }, limits: { maxOpenPositions: 3, maxTradesPerHour: null, slippageBps: 500 } });
const t0 = Date.now();
const cands = await liveMarket.candidates(rules, Date.now() - 2 * 3_600_000);
console.log(`candidates: ${cands.length} in ${Date.now() - t0} ms, X requests ${x.stats.requests}`);
const needed = new Set(['caller_account_age_days', 'caller_followers', 'calls_count', 'linked_wallets_bought', 'bundle_pct', 'sniper_pct', 'insider_pct', 'dev_hold_pct', 'top10_pct']);
const seen = new Set<string>();
for (const c of cands.reverse()) {
  if (seen.has(c.mint) || seen.size >= 5) continue; seen.add(c.mint);
  const t1 = Date.now();
  const s = await liveMarket.snapshot(c.mint, needed, c);
  const m = Object.fromEntries([...needed].map(k => [k, s.metrics[k] == null ? `n/a (${s.missing[k] ?? '-'})` : Math.round(Number(s.metrics[k]) * 100) / 100]));
  console.log(`\n@${c.tweet?.author} called ${s.symbol ?? '?'} ${c.mint} (${Date.now() - t1} ms)\n  ${JSON.stringify(m)}`);
}
console.log(`\nX ${JSON.stringify(x.view())}`);
process.exit(0);
