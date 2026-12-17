// Recovery for a buy that landed while the engine read "no tokens received" (lagging RPC right after the tx):
// the tokens sit in the agent bank without an open position, so nobody would ever sell them.
// Records the position from the buy tx itself; from then on the engine exits it by the agent's rules.
// Run in the API container: node scripts/adopt-position.ts <agentId> <mint> <buyTx>
import { PublicKey } from '@solana/web3.js';
import { openDb, getAgent, logDecision } from '../src/db.ts';
import { conn, programId } from '../src/chain/conn.ts';
import * as cm from '../src/chain/program.ts';
import { receivedInTx } from '../src/engine/trader.ts';
import { liveMarket } from '../src/data/market.ts';

const [agentId, mint, sig] = process.argv.slice(2);
const db = openDb(process.env.DB_PATH ?? '/data/chainmind.db');
const a = getAgent(db, agentId);
if (!a) throw new Error('agent not found');
if (db.prepare("SELECT 1 FROM positions WHERE agent_id = ? AND mint = ? AND status = 'open'").get(a.id, mint)) { console.log('already open'); process.exit(0); }
const id = new PublicKey(a.mint ?? a.id);
const qty = await receivedInTx(sig, id, new PublicKey(mint));
if (!qty) throw new Error('the tx did not bring tokens of this mint to the bank');
// SOL that left the bank (vault + its WSOL account) in that tx = the position cost
const t = await conn().getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
const pdas = cm.agentPdas(programId(), id);
const keys = t!.transaction.message.getAccountKeys({ accountKeysFromLookups: t!.meta!.loadedAddresses }).staticAccountKeys
  .concat(t!.meta!.loadedAddresses?.writable ?? [], t!.meta!.loadedAddresses?.readonly ?? []);
let cost = 0;
for (const acc of [pdas.vault, cm.ata(pdas.vault, cm.WSOL_MINT)]) {
  const i = keys.findIndex(k => k.equals(acc));
  if (i >= 0) cost += t!.meta!.preBalances[i] - t!.meta!.postBalances[i];
}
const solUsd = await liveMarket.solUsd();
const decimals = 6;
const entry = (cost / 1e9 * solUsd) / (Number(qty) / 10 ** decimals);
db.prepare("INSERT INTO positions (agent_id, mint, symbol, qty, cost_lamports, entry_price_usd, peak_price_usd, last_price_usd, opened_at, status, open_tx) VALUES (?,?,?,?,?,?,?,?,?,'open',?)")
  .run(a.id, mint, null, qty.toString(), cost, entry, entry, entry, (t!.blockTime ?? Math.floor(Date.now() / 1000)) * 1000, sig);
logDecision(db, a.id, 'buy', `Recovered position from tx (engine read 0 tokens right after the buy). Bought for ${(cost / 1e9).toFixed(4)} SOL`, { mint, tx: sig, details: { qty: qty.toString(), recovered: true } });
console.log('adopted', { qty: qty.toString(), cost, entry });
process.exit(0);
