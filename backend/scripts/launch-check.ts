// Live check of the Solana Tracker replacement on real pump.fun coins (mainnet data):
// own launch analysis (Helius) + RugCheck, with timings and Helius call counts.
// usage: node scripts/launch-check.ts [n=6] [mint ...]
import * as jup from '../src/data/jupiter.ts';
import * as helius from '../src/data/helius.ts';
import { analyzeLaunch, rugcheck } from '../src/data/launch.ts';
import { heliusLimiter } from '../src/data/helius.ts';

const n = parseInt(process.argv[2] ?? '6') || 6;
let mints = process.argv.slice(3);
if (!mints.length) {
  const rec = await jup.recent();
  const now = Date.now();
  mints = rec.filter(t => (t.launchpad ?? '').includes('pump') && (t.holderCount ?? 0) >= 3)
    .filter(t => { const age = now - Date.parse(t.firstPool?.createdAt ?? t.createdAt ?? ''); return age > 20_000; })
    .slice(0, n).map(t => t.id);
}
let calls = 0;
const deps = {
  rpc: <T>(m: string, p: unknown) => { calls++; return helius.rpc<T>(m, p); },
  parseTxs: (s: string[]) => { calls++; return helius.parseTxs(s); },
  fundedBy: (w: string) => { calls++; return helius.fundedByInfo(w); },
};
console.log('| mint | dev | bundle % | snipers % | early (2 slots) % | insiders own % | RugCheck insiders % | RugCheck dev % | early buyers | Helius calls | ms |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const mint of mints) {
  const t0 = Date.now(); calls = 0;
  const sup = await helius.rpc<{ value: { amount: string; decimals: number } }>('getTokenSupply', [mint]);
  const supplyUi = Number(sup.value.amount) / 10 ** sup.value.decimals;
  const f = await analyzeLaunch(deps, mint, supplyUi, true);
  const rc = await rugcheck(mint);
  console.log(`| ${mint.slice(0, 6)}..${mint.slice(-4)} | ${f?.dev?.slice(0, 4) ?? '-'} | ${f?.bundle_pct ?? '-'} | ${f?.sniper_pct ?? '-'} | ${f?.early_buyers_pct ?? '-'} | ${f?.insider_pct ?? '-'} | ${rc?.insider_pct ?? '-'} | ${rc?.creator_pct ?? '-'} | ${f?.earlyBuyers ?? '-'} | ${calls + 1} | ${Date.now() - t0} |`);
}
console.log('\nhelius limiter', JSON.stringify(heliusLimiter.stats?.() ?? {}));
process.exit(0);
