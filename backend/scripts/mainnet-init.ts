// On-chain part of the mainnet switch (runs on the agency host, where the spending wallet key is).
// Dry run by default: reads the cluster, checks the program against the verified build, simulates
// every transaction and prints the cost. --execute sends them.
//
//   SOLANA_CLUSTER=devnet|mainnet-beta HELIUS_API_KEY=.. node scripts/mainnet-init.ts \
//     --payer <spend-wallet.json> --executor <pubkey> --treasury <pubkey> --so <verified chainmind.so> \
//     [--fund-executor 1.5] [--fund-treasury 0.02] [--execute]
//
// Steps: 1) program deployed, executable, hash = verified build  2) config PDA (InitConfig: admin =
// upgrade authority = payer, executor = platform bot)  3) top up executor / treasury from the payer.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Connection, Keypair, PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import type { TransactionInstruction } from '@solana/web3.js';
import { config, rpcUrl } from '../src/config.ts';
import * as cm from '../src/chain/program.ts';

const arg = (k: string, d?: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const execute = process.argv.includes('--execute');
const sol = (l: number | bigint) => `${(Number(l) / LAMPORTS_PER_SOL).toFixed(6)} SOL`;
const c = new Connection(rpcUrl(), 'confirmed');
const pid = new PublicKey(config.programId);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(arg('--payer')!, 'utf8'))));
const executor = new PublicKey(arg('--executor')!);
const treasury = arg('--treasury') ? new PublicKey(arg('--treasury')!) : null;
const fundExec = Math.round(parseFloat(arg('--fund-executor', '0')!) * LAMPORTS_PER_SOL);
const fundTreas = Math.round(parseFloat(arg('--fund-treasury', '0')!) * LAMPORTS_PER_SOL);
let problems = 0;
const say = (ok: boolean | null, msg: string) => { console.log(`${ok === null ? 'INFO' : ok ? 'OK  ' : 'FAIL'} ${msg}`); if (ok === false) problems++; };

const trimHash = (b: Buffer) => { let n = b.length; while (n > 0 && b[n - 1] === 0) n--; return createHash('sha256').update(b.subarray(0, n)).digest('hex'); };

console.log(`# Chainmind on-chain init: cluster ${config.cluster}, program ${pid.toBase58()}, ${execute ? 'EXECUTE' : 'dry run'}`);
const payerBal = await c.getBalance(payer.publicKey);
say(null, `payer (spending wallet) ${payer.publicKey.toBase58()}: ${sol(payerBal)}`);

// 1) program
const so = arg('--so') ? readFileSync(arg('--so')!) : null;
const progAcc = await c.getAccountInfo(pid);
const rentSo = so ? await c.getMinimumBalanceForRentExemption(so.length + 45) : 0;
if (!progAcc) {
  say(false, `program is not deployed on ${config.cluster}. Deploy cost: programdata rent ${sol(rentSo)} for ${so?.length ?? '?'} bytes (+ the same amount held by the buffer during the deploy and returned) + ~${Math.ceil((so?.length ?? 0) / 1000)} write txs`);
} else {
  say(progAcc.executable, `program account exists, executable=${progAcc.executable}`);
  const pd = await c.getAccountInfo(cm.programDataPda(pid));
  if (pd) {
    const authOpt = pd.data[12];
    const authority = authOpt ? new PublicKey(pd.data.subarray(13, 45)).toBase58() : 'none (immutable)';
    say(null, `upgrade authority: ${authority}, programdata ${pd.data.length - 45} bytes`);
    const onchain = trimHash(Buffer.from(pd.data.subarray(45)));
    if (so) say(onchain === trimHash(so), `on-chain hash ${onchain.slice(0, 16)}.. ${onchain === trimHash(so) ? '=' : '!='} verified build ${trimHash(so).slice(0, 16)}..`);
  }
}

// 2) config
const ixs: TransactionInstruction[] = [];
const cfg = await c.getAccountInfo(cm.configPda(pid));
if (cfg) {
  const d = cm.decodeConfig(Buffer.from(cfg.data));
  say(d.executor === executor.toBase58(), `config exists: admin ${d.admin}, executor ${d.executor}${d.executor === executor.toBase58() ? '' : ` (expected ${executor.toBase58()}: SetExecutor needed)`}, paused=${d.paused}`);
} else {
  say(null, `config missing: InitConfig(admin = ${payer.publicKey.toBase58()}, executor = ${executor.toBase58()}), rent ${sol(await c.getMinimumBalanceForRentExemption(72))}`);
  ixs.push(cm.ixInitConfig(pid, payer.publicKey, payer.publicKey, executor));
}

// 3) funding
const exBal = await c.getBalance(executor);
say(null, `executor ${executor.toBase58()}: ${sol(exBal)}${fundExec ? `, top up ${sol(fundExec)}` : ''}`);
if (fundExec) ixs.push(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: executor, lamports: fundExec }));
if (treasury) {
  const tBal = await c.getBalance(treasury);
  say(null, `treasury ${treasury.toBase58()}: ${sol(tBal)}${fundTreas ? `, top up ${sol(fundTreas)}` : ''}`);
  if (fundTreas) ixs.push(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: treasury, lamports: fundTreas }));
}

if (!ixs.length) { say(true, 'nothing to send'); process.exit(problems ? 1 : 0); }
const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash,
  instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }), ...ixs] }).compileToV0Message();
const tx = new VersionedTransaction(msg);
tx.sign([payer]);
const need = fundExec + fundTreas + (cfg ? 0 : await c.getMinimumBalanceForRentExemption(72)) + 5000 + 3000;
say(payerBal >= need, `payer needs ${sol(need)} for this step, has ${sol(payerBal)}`);
const sim = await c.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
say(!sim.value.err, `simulation: ${sim.value.err ? JSON.stringify(sim.value.err) + ' ' + (sim.value.logs ?? []).slice(-3).join(' | ') : `ok, ${sim.value.unitsConsumed} CU`}`);
if (!execute) { console.log(`dry run done, ${problems} problem(s). Re-run with --execute to send.`); process.exit(problems ? 1 : 0); }
if (problems) { console.log('not sending: fix the problems above first'); process.exit(1); }
const sig = await c.sendRawTransaction(tx.serialize());
await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
say(true, `sent ${sig}`);
