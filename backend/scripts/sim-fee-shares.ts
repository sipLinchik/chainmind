// Debug: simulate pump_fees updateFeeSharesV2 for an existing coin (sigVerify off) and print logs + accounts.
// Usage: SOLANA_CLUSTER=... HELIUS_API_KEY=... node scripts/sim-fee-shares.ts <mint> <authority> <inbox> <reward> <platform>
import { PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import * as pump from '@pump-fun/pump-sdk';
import { conn } from '../src/chain/conn.ts';

const [mint, auth, inbox, reward, platform] = process.argv.slice(2).map(s => new PublicKey(s));
const { PUMP_SDK } = pump;
const ix = await PUMP_SDK.updateFeeSharesV2({ authority: auth, mint, currentShareholders: [auth],
  newShareholders: [{ address: inbox, shareBps: 5000 }, { address: reward, shareBps: 4000 }, { address: platform, shareBps: 1000 }],
  quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID });
const sweep = await PUMP_SDK.sweepCreatorFeeInstruction({ payer: auth, mint, creator: process.env.SWEEP === 'cfg' ? pump.feeSharingConfigPda(mint) : auth, quoteMint: NATIVE_MINT }).catch(e => { console.log('sweep ix error', String(e)); return null; });
const { blockhash } = await conn().getLatestBlockhash();
const msg = new TransactionMessage({ payerKey: auth, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...(process.env.SWEEP && sweep ? [sweep] : []), ix] }).compileToV0Message();
const r = await conn().simulateTransaction(new VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true });
console.log(JSON.stringify(r.value.err));
console.log((r.value.logs ?? []).join('\n'));
for (const [i, k] of ix.keys.entries()) {
  const ai = await conn().getAccountInfo(k.pubkey);
  console.log(i, k.pubkey.toBase58(), k.isWritable ? 'w' : '-', k.isSigner ? 's' : '-', ai ? `owner ${ai.owner.toBase58().slice(0, 8)} len ${ai.data.length}` : 'MISSING');
}
