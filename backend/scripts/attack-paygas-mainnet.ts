// PayGas attacks on mainnet after the upgrade, by the platform executor against a live agent.
// Every attack tx is sent with skipPreflight so it lands on-chain as a failed tx (proof); a failed tx is atomic:
// the real Swap inside it (0.001 SOL buy) is rolled back, the bank does not change. Costs only the network fee.
// Run in the API container: node scripts/attack-paygas-mainnet.ts <agentId> <swapMint>
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction, type TransactionInstruction, type AddressLookupTableAccount } from '@solana/web3.js';
import { openDb, getAgent } from '../src/db.ts';
import { conn, programId, executor } from '../src/chain/conn.ts';
import * as cm from '../src/chain/program.ts';
import { pumpBuy } from '../src/chain/swaps.ts';

const [agentId, swapMint] = process.argv.slice(2);
const db = openDb(process.env.DB_PATH ?? '/data/chainmind.db');
const a = getAgent(db, agentId);
if (!a?.mint) throw new Error('live agent with a coin required');
const c = conn(); const pid = programId(); const ex = executor();
const id = new PublicKey(a.mint);
const vault = cm.agentPdas(pid, id).vault;
const log = (s: string) => console.log(s);

async function send(title: string, ixs: TransactionInstruction[], alts: AddressLookupTableAccount[] = []) {
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({ payerKey: ex.publicKey, recentBlockhash: blockhash, instructions: [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 }), ...ixs] }).compileToV0Message(alts);
  const tx = new VersionedTransaction(msg); tx.sign([ex]);
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
  const conf = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  const err = conf.value.err as any;
  const code = err?.InstructionError?.[1]?.Custom;
  log(`${err ? 'OK rejected' : 'BUG accepted'}: ${title} -> ${err ? (code != null ? `${cm.ERRORS[code] ?? code} (${code})` : JSON.stringify(err)) : 'ok'} https://solscan.io/tx/${sig}`);
}

const v0 = await c.getBalance(vault);
log(`=== ${new Date().toISOString()} PayGas attacks on mainnet, program ${pid.toBase58()} (verified de1c324), agent ${a.name} (${a.id}), bank ${vault.toBase58()}, signer = platform executor ${ex.publicKey.toBase58()}`);
log(`bank before: ${v0} lamports`);
const gas = (l: bigint) => cm.ixPayGas(pid, ex.publicKey, id, l);
const swap = async () => pumpBuy(id, new PublicKey(swapMint), 1_000_000n, 5, 2_000_000n);
await send('PayGas 15 000 without a Swap', [gas(15_000n)]);
{ const b = await swap(); await send('PayGas twice (10 000 + 10 000) next to one real Swap', [...b.ixs, gas(10_000n), gas(10_000n)], b.alts); }
{ const b = await swap(); await send(`PayGas above the hard cap (${cm.MAX_GAS_PER_TX + 1n}) next to a real Swap`, [...b.ixs, gas(cm.MAX_GAS_PER_TX + 1n)], b.alts); }
await new Promise(r => setTimeout(r, 3000));
const v1 = await c.getBalance(vault);
log(`bank after: ${v1} lamports (unchanged: ${v1 === v0})`);
process.exit(0);
