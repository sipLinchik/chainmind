// Real transactions through the RPC chain (the same conn() / sendIxs the agents use), no Helius:
//   localnet: RPC_URL=http://127.0.0.1:8899 RPC_FALLBACKS= HELIUS_API_KEY= EXECUTOR_KEYPAIR=<kp> node scripts/rpc-chain-tx-check.ts send
//   mainnet (no spend): node scripts/rpc-chain-tx-check.ts simulate   (simulates a 1-lamport self transfer of the executor)
// "send" also puts a dead first endpoint in front (RPC_FALLBACKS order) to show the failover on a real tx.
import { SystemProgram, TransactionMessage, VersionedTransaction, Keypair, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { conn, executor, sendIxs } from '../src/chain/conn.ts';
import { clusterChain } from '../src/data/helius.ts';

const mode = process.argv[2] ?? 'simulate';
const c = conn();
const ex = executor();
console.log('endpoints', clusterChain.status().endpoints.map(e => e.label).join(' > '));
if (mode === 'send') {
  const bal = await c.getBalance(ex.publicKey);
  if (bal < LAMPORTS_PER_SOL / 10) { const s = await c.requestAirdrop(ex.publicKey, 2 * LAMPORTS_PER_SOL); await c.confirmTransaction(s, 'confirmed'); }
  const to = Keypair.generate().publicKey;
  const t0 = Date.now();
  const sig = await sendIxs([SystemProgram.transfer({ fromPubkey: ex.publicKey, toPubkey: to, lamports: 1_000_000 })], [ex]);
  console.log('sent + confirmed', sig, `${Date.now() - t0} ms`, 'recipient balance', await c.getBalance(to));
} else {
  const { blockhash } = await c.getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({ payerKey: ex.publicKey, recentBlockhash: blockhash, instructions: [SystemProgram.transfer({ fromPubkey: ex.publicKey, toPubkey: ex.publicKey, lamports: 1 })] }).compileToV0Message();
  const tx = new VersionedTransaction(msg); tx.sign([ex]);
  const sim = await c.simulateTransaction(tx, { sigVerify: true });
  console.log('simulate err', JSON.stringify(sim.value.err), 'units', sim.value.unitsConsumed, 'executor balance', (await c.getBalance(ex.publicKey)) / 1e9, 'SOL');
}
console.log('chain', JSON.stringify(clusterChain.status().endpoints.map(e => ({ label: e.label, ok: e.ok, fails: e.fails, cooling: e.coolingSec, reason: e.reason, calls: e.calls }))));
process.exit(0);
