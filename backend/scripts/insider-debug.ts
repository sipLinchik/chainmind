// Debug: funders of the early buyers of a coin (why insiders = 0?)
import * as helius from '../src/data/helius.ts';
import { curveOf } from '../src/data/launch.ts';
const mint = process.argv[2];
const sigs = await helius.rpc<{ signature: string; slot: number; err: unknown }[]>('getSignaturesForAddress', [mint, { limit: 1000 }]);
const s0 = Math.min(...sigs.map(s => s.slot));
const early = sigs.filter(s => !s.err && s.slot <= s0 + 10).map(s => s.signature).slice(0, 100);
const txs = await helius.parseTxs(early, curveOf(mint)) ?? [];
const curve = curveOf(mint);
const buyers = new Map<string, number>();
for (const t of txs) for (const tt of t.tokenTransfers ?? []) if (tt.mint === mint && tt.fromUserAccount === curve && tt.toUserAccount) buyers.set(tt.toUserAccount, (buyers.get(tt.toUserAccount) ?? 0) + (tt.tokenAmount ?? 0));
console.log('slot0', s0, 'txs', txs.length, 'buyers', buyers.size, 'feePayers', [...new Set(txs.map(t => t.feePayer))].length);
const sample = txs.slice(0, 3).map(t => ({ fp: t.feePayer, tt: (t.tokenTransfers ?? []).filter(x => x.mint === mint).map(x => [x.fromUserAccount, x.toUserAccount, x.tokenAmount]) }));
console.log(JSON.stringify(sample, null, 1));
for (const [w, a] of [...buyers].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
  const r = await fetch(`https://api.helius.xyz/v1/wallet/${w}/funded-by?api-key=${process.env.HELIUS_API_KEY}`);
  console.log(w, Math.round(a / 1e6), 'M', r.status, (await r.text()).slice(0, 200));
}
process.exit(0);
