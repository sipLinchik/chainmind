// Diagnostics: build an agent buy exactly like the trader does and simulate it (no send). Prints the full program logs.
//   docker exec -i -w /app chainmind-api node scripts/diag-buy.ts <agentIdKey> <mint> <lamports>
import { PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import * as cm from '../src/chain/program.ts';
import { conn, executor, programId } from '../src/chain/conn.ts';
import { onPumpCurve, pumpBuy, jupiterSwap } from '../src/chain/swaps.ts';

const [idS, mintS, lamS] = process.argv.slice(2);
const id = new PublicKey(idS); const m = new PublicKey(mintS); const lam = BigInt(lamS ?? '10000000');
const c = conn();
const ai = await c.getAccountInfo(m);
const tp = ai?.owner.equals(cm.TOKEN_2022_PROGRAM) ? cm.TOKEN_2022_PROGRAM : cm.TOKEN_PROGRAM;
const curve = await onPumpCurve(m);
console.log('token program', tp.toBase58(), 'on curve', curve);
const cap = BigInt(process.argv[5] ?? '0');
const built = curve ? await pumpBuy(id, m, lam, 10, cap) : await jupiterSwap(id, 'buy', m, tp, lam, 1000);
console.log('route', built.route, 'amountIn', built.amountIn, 'minOut', built.minOut);
const ex = executor();
const gas = cm.ixPayGas(programId(), ex.publicKey, id, 20_000n);
const bh = await c.getLatestBlockhash();
const msg = new TransactionMessage({ payerKey: ex.publicKey, recentBlockhash: bh.blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...built.ixs, gas] }).compileToV0Message(built.alts);
const tx = new VersionedTransaction(msg);
const sim = await c.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
console.log(JSON.stringify(sim.value.err));
for (const l of sim.value.logs ?? []) console.log(l);
