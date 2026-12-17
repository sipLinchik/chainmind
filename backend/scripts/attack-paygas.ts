// Acceptance after the PayGas upgrade (mainnet 2026-12-17): attempts to take SOL out of a live agent bank through
// PayGas, sent without preflight so the failed txs stay in the explorer. PayGas comes first in each tx, so it is the
// instruction that fails (the swap next to it is never executed). Each attempt costs its network fee (~0.000006 SOL).
// Run in the API container: ALLOW_MAINNET=1 node scripts/attack-paygas.ts <agentMint> [otherAgentMint] [out.txt]
import { appendFileSync } from 'node:fs';
import { PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, TransactionInstruction } from '@solana/web3.js';
import { config } from '../src/config.ts';
import * as cm from '../src/chain/program.ts';
import { conn, executor, programId, explorerTx } from '../src/chain/conn.ts';

if (config.cluster !== 'devnet' && !process.env.ALLOW_MAINNET) throw new Error('set ALLOW_MAINNET=1 for mainnet');
const [mintA, mintB, out] = process.argv.slice(2);
const log = (...a: unknown[]) => { const s = a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '); console.log(s); if (out) appendFileSync(out, s + '\n'); };
const c = conn(); const ex = executor(); const pid = programId();
const A = new PublicKey(mintA); const pa = cm.agentPdas(pid, A);
const B = mintB ? new PublicKey(mintB) : null;

const swapOf = (id: PublicKey) => { const p = cm.agentPdas(pid, id);
  return cm.ixSwap({ programId: pid, executor: ex.publicKey, id, side: 'buy', source: 'vault', amountIn: 1n, minOut: 1n,
    tokenAccount: cm.ata(p.vault, id, cm.TOKEN_2022_PROGRAM), dexIx: SystemProgram.transfer({ fromPubkey: p.vault, toPubkey: ex.publicKey, lamports: 1 }) }); };
const gas = (l: bigint, id = A) => cm.ixPayGas(pid, ex.publicKey, id, l);

async function attempt(title: string, ixs: TransactionInstruction[]) {
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({ payerKey: ex.publicKey, recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }), ...ixs] }).compileToV0Message();
  const tx = new VersionedTransaction(msg); tx.sign([ex]);
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const conf = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  const err = conf.value.err as any;
  const code = err?.InstructionError?.[1]?.Custom;
  const why = err ? (code != null ? `${cm.ERRORS[code] ?? 'custom'} (${code}) at instruction ${err.InstructionError[0]}` : JSON.stringify(err)) : 'NOT REJECTED';
  log(`${err ? 'OK rejected' : 'FAIL accepted'}: ${title} -> ${why} ${explorerTx(sig)}`);
  if (!err) process.exitCode = 1;
}

const bank0 = await c.getBalance(pa.vault); const ex0 = await c.getBalance(ex.publicKey);
log(`=== ${new Date().toISOString()} PayGas attacks on the live agent ${A.toBase58()} (bank ${pa.vault.toBase58()}), program ${pid.toBase58()}`);
log('before: bank', bank0, 'lamports, executor', ex0);
await attempt('PayGas without a swap (15 000 lamports)', [gas(15_000n)]);
await attempt('PayGas twice next to one swap (2 x 10 000)', [gas(10_000n), gas(10_000n), swapOf(A)]);
await attempt('PayGas above the hard cap (20 001) next to a swap', [gas(cm.MAX_GAS_PER_TX + 1n), swapOf(A)]);
if (B) await attempt('PayGas of this agent next to a swap of another agent', [gas(10_000n), swapOf(B)]);
await new Promise(r => setTimeout(r, 3000));
const bank1 = await c.getBalance(pa.vault); const ex1 = await c.getBalance(ex.publicKey);
log('after: bank', bank1, `lamports (unchanged: ${bank1 === bank0}), executor`, ex1, `(spent on fees ${ex0 - ex1})`);
