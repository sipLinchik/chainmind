// Debug: simulate pump.fun create_v2 (+ fee sharing config) on the current cluster without signing (sigVerify off).
// Usage: SOLANA_CLUSTER=mainnet-beta HELIUS_API_KEY=... node scripts/sim-pump-create.ts <payer-pubkey>
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import * as pump from '@pump-fun/pump-sdk';
import { conn } from '../src/chain/conn.ts';

const payer = new PublicKey(process.argv[2]);
const mint = Keypair.generate();
const { PUMP_SDK } = pump;
const createIx = await PUMP_SDK.createV2Instruction({ mint: mint.publicKey, name: 'Sim', symbol: 'SIM', uri: 'https://usechainmind.xyz/x.json', creator: payer, user: payer, mayhemMode: false });
const cfgIx = await PUMP_SDK.createFeeSharingConfig({ creator: payer, mint: mint.publicKey, pool: null });
for (const [label, ixs] of [['create', [createIx]], ['create+cfg', [createIx, cfgIx]]] as const) {
  const { blockhash } = await conn().getLatestBlockhash();
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs] }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  const r = await conn().simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
  console.log(label, JSON.stringify(r.value.err));
  console.log((r.value.logs ?? []).join('\n'));
  if (label === 'create') createIx.keys.forEach((k, i) => console.log(i, k.pubkey.toBase58(), k.isWritable ? 'w' : '', k.isSigner ? 's' : ''));
}
