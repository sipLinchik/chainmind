// STAGING ONLY: create N live paper agents with varied strategies (no coin, paper bank) so the agent
// loop runs N agents on real market data. Refuses to run without STAGE=1 or on mainnet.
//   STAGE=1 node scripts/seed-load-agents.ts 40 [bankSol=1]
import { openDb } from '../src/db.ts';
import { config } from '../src/config.ts';
import { createDraft } from '../src/services/agents.ts';
import { openRouter } from '../src/ai/openrouter.ts';

if (process.env.STAGE !== '1' || config.cluster === 'mainnet-beta') { console.error('refusing: STAGE=1 and a devnet config required'); process.exit(1); }
const n = parseInt(process.argv[2] ?? '40');
const bank = Math.round(parseFloat(process.argv[3] ?? '1') * 1e9);
const STRATS = [
  'snipe new pump.fun coins where top 10 holders own less than 30%, liquidity above $5k, buy 0.05 SOL, take profit 40%, stop loss 20%',
  'buy new pump coins with more than 30 holders, 0.02 SOL each, sell at +30% or -15%, max 3 positions',
  'снайпь новые монеты pump.fun, где топ-10 держат меньше 40%, ставка 0.03 SOL, тейк 50%, стоп 25%',
  'trade trending tokens with liquidity over $50k, 0.05 SOL, trailing stop 10%, hold max 30 minutes',
  'buy pump.fun coins younger than 15 minutes with mint authority disabled, 0.01 SOL, take profit 25%, stop 15%, max 4 positions',
  'buy new pump.fun coins with volume 5m above $2k, 0.02 SOL, take profit 35%, stop loss 20%, hold max 20 minutes',
];
const db = openDb(config.dbPath);
const now = Date.now();
for (let i = 0; i < n; i++) {
  const a = await createDraft(db, openRouter, { strategy: STRATS[i % STRATS.length], name: `Stage ${i + 1}`, ticker: `ST${i + 1}`, mode: i % 2 ? 'burn' : 'holders',
    creatorWallet: '11111111111111111111111111111111' });
  db.prepare("UPDATE agents SET status = 'live', run_state = 'running', launched_at = ?, paper_bank = ?, paper_deposited = ?, paper_hwm = ? WHERE id = ?").run(now, bank, bank, bank, a.id);
}
console.log(`seeded ${n} live paper agents, bank ${bank / 1e9} SOL each`);
