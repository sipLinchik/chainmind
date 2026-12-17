// Live check of the launch analysis on real pump.fun coins (mainnet data): RPC chain (free endpoints first,
// Helius last within the budget) + RugCheck, with timings, upstream calls per endpoint and Helius credits.
// usage: node scripts/launch-check.ts [n=6] [mint ...]
//   HELIUS_API_KEY= node scripts/launch-check.ts 8     # free path only (no Helius at all)
import * as jup from '../src/data/jupiter.ts';
import * as helius from '../src/data/helius.ts';
import { analyzeLaunch, rugcheck } from '../src/data/launch.ts';
import { heliusBudgetStatus } from '../src/data/heliusBudget.ts';

const n = parseInt(process.argv[2] ?? '6') || 6;
let mints = process.argv.slice(3);
if (!mints.length) {
  const rec = await jup.recent();
  const now = Date.now();
  mints = rec.filter(t => (t.launchpad ?? '').includes('pump') && (t.holderCount ?? 0) >= 3)
    .filter(t => { const age = now - Date.parse(t.firstPool?.createdAt ?? t.createdAt ?? ''); return age > 15_000; })
    .slice(0, n).map(t => t.id);
}
const deps = { rpc: helius.rpc, parseTxs: helius.parseTxs, fundedBy: helius.fundedByLookup };
const upstream = () => helius.marketChain.status().endpoints.reduce((s, e) => s + Object.values(e.calls).reduce((a, b) => a + b, 0), 0);
console.log(`# Launch analysis live check (${new Date().toISOString()}), Helius ${process.env.HELIUS_API_KEY ? 'last in chain, budgeted' : 'OFF'}\n`);
console.log('| mint | dev | bundle % | snipers % | early (2 slots) % | insiders own % | RugCheck insiders % | RugCheck dev % | early buyers | upstream RPC | Helius credits | ms |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const mint of mints) {
  const t0 = Date.now(); const u0 = upstream(); const c0 = heliusBudgetStatus(null).credits;
  const sup = await helius.rpc<{ value: { amount: string; decimals: number } }>('getTokenSupply', [mint]).catch(() => null);
  const supplyUi = sup ? Number(sup.value.amount) / 10 ** sup.value.decimals : 0;
  const f = supplyUi > 0 ? await analyzeLaunch(deps, mint, supplyUi, true) : null;
  const rc = await rugcheck(mint);
  console.log(`| ${mint.slice(0, 6)}..${mint.slice(-4)} | ${f?.dev?.slice(0, 4) ?? '-'} | ${f?.bundle_pct ?? '-'} | ${f?.sniper_pct ?? '-'} | ${f?.early_buyers_pct ?? '-'} | ${f?.insider_pct ?? '-'} | ${rc?.insider_pct ?? '-'} | ${rc?.creator_pct ?? '-'} | ${f?.earlyBuyers ?? '-'} | ${upstream() - u0} | ${heliusBudgetStatus(null).credits - c0} | ${Date.now() - t0} |`);
}
console.log('\nendpoints', JSON.stringify(helius.marketChain.status().endpoints.map(e => ({ label: e.label, ok: e.ok, fails: e.fails, calls: e.calls }))));
console.log('limiter', JSON.stringify(helius.heliusLimiter.stats()));
process.exit(0);
