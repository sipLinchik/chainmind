// Acceptance: real attempts (landed on-chain as FAILED txs, visible in the explorer) to change the rules of a
// live agent and to take SOL out of its bank, by its creator and by the platform's own executor key.
// Run: SOLANA_CLUSTER=devnet EXECUTOR_KEYPAIR=... node scripts/attack-devnet.ts <agentId> <creatorKeypair.json> [out.txt]
import { readFileSync, appendFileSync } from 'node:fs';
import { Keypair, PublicKey, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, TransactionInstruction } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import * as pump from '@pump-fun/pump-sdk';
import { config } from '../src/config.ts';
import * as cm from '../src/chain/program.ts';
import { conn, executor, programId, explorerTx } from '../src/chain/conn.ts';
import { readSharingConfig } from '../src/chain/launch.ts';

// mainnet only on purpose (ALLOW_MAINNET=1): every failed attempt costs its network fee (~0.00001 SOL)
if (config.cluster !== 'devnet' && !process.env.ALLOW_MAINNET) throw new Error('devnet only (ALLOW_MAINNET=1 for the mainnet acceptance)');
const [agentId, creatorPath, out] = process.argv.slice(2);
const log = (...a: unknown[]) => { const s = a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '); console.log(s); if (out) appendFileSync(out, s + '\n'); };
const creator = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(creatorPath, 'utf8'))));
const ex = executor();
const c = conn();
const pid = programId();

const a = await (await fetch(`https://api.usechainmind.xyz/v1/agents/${agentId}`)).json() as any;
const mint = new PublicKey(a.onchain.mint);
const pdas = cm.agentPdas(pid, mint);
const snap = async () => { const acc = cm.decodeAgent((await c.getAccountInfo(pdas.agent))!.data); const sc = await readSharingConfig(mint);
  return { rules: acc.rules.toString(), vault: await c.getBalance(pdas.vault), inbox: await c.getBalance(pdas.inbox), shares: JSON.stringify(sc) }; };
const before = await snap();
log(`=== ${new Date().toISOString()} attacks on agent ${a.name} (${agentId}), agent account ${pdas.agent.toBase58()}, bank ${pdas.vault.toBase58()}`);
log('creator (login wallet):', creator.publicKey.toBase58(), '| platform executor:', ex.publicKey.toBase58());
log('before: bank', before.vault, 'lamports, deposit inbox', before.inbox, 'lamports, rules sha256', cm.sha256(before.rules).toString('hex').slice(0, 16), ', fee shares', before.shares);

/** Sends without preflight so the failed tx lands on-chain; returns the program error. */
async function attempt(title: string, ixs: TransactionInstruction[], signer: Keypair) {
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ...ixs] }).compileToV0Message();
  const tx = new VersionedTransaction(msg); tx.sign([signer]);
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const conf = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  const err = conf.value.err as any;
  let st = null;
  for (let i = 0; i < 10 && !st; i++) { st = await c.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }); if (!st) await new Promise(r => setTimeout(r, 1500)); }
  const code = err?.InstructionError?.[1]?.Custom;
  const anchor = st?.meta?.logMessages?.find(l => /Error Code: \w+/.test(l))?.match(/Error Code: (\w+)/)?.[1];
  const why = err ? (anchor ?? (code != null ? (cm.ERRORS[code] ?? `custom ${code}`) : JSON.stringify(err))) : 'NOT REJECTED';
  log(`${err ? 'OK rejected' : 'FAIL accepted'}: ${title} -> ${why} ${explorerTx(sig)}`);
  if (!err) process.exitCode = 1;
}

const evilRules = Buffer.from(JSON.stringify({ evil: true, withdrawTo: creator.publicKey.toBase58() }));
const createArgs = (exec: PublicKey) => ({ programId: pid, executor: exec, id: mint, creator: creator.publicKey, mode: 'holders' as const,
  maxTradeBps: 10000, profitBps: 0, platformFeeBps: 0, maxTradeLamports: 0n, strategyHash: Buffer.alloc(32), rules: evilRules });

// 1. rules
await attempt('creator re-writes the rules of the live agent', [cm.ixCreateAgent(createArgs(creator.publicKey))], creator);
await attempt('platform executor re-writes the rules of the live agent', [cm.ixCreateAgent(createArgs(ex.publicKey))], ex);
// 2. bank
const drain = (to: PublicKey) => SystemProgram.transfer({ fromPubkey: pdas.vault, toPubkey: to, lamports: Math.max(1, Math.floor(before.vault / 2)) });
await attempt('creator moves bank SOL to himself through the program swap', [cm.ixSwap({ programId: pid, executor: creator.publicKey, id: mint, side: 'buy', source: 'vault',
  amountIn: 1n, minOut: 0n, tokenAccount: cm.ata(pdas.vault, mint, cm.TOKEN_2022_PROGRAM), dexIx: drain(creator.publicKey) })], creator);
await attempt('platform executor moves bank SOL to itself through the program swap', [cm.ixSwap({ programId: pid, executor: ex.publicKey, id: mint, side: 'buy', source: 'vault',
  amountIn: 1n, minOut: 0n, tokenAccount: cm.ata(pdas.vault, mint, cm.TOKEN_2022_PROGRAM), dexIx: drain(ex.publicKey) })], ex);
await attempt('platform executor closes the bank WSOL account to itself', [cm.ixCloseTokenAccount(pid, ex.publicKey, mint, 'vault', cm.ata(pdas.vault, cm.WSOL_MINT))], ex);
// 2b. PayGas (network fee refund from the bank): only with a Swap of the same agent, once per tx, hard cap, executor only
if (process.env.PAYGAS) {
  const { pumpBuy } = await import('../src/chain/swaps.ts');
  const realBuy = (await pumpBuy(mint, mint, 1_000_000n, 20, 1_200_000n)).ixs;   // a real 0.001 SOL buy of the agent coin
  const gas = (l: bigint, who = ex) => cm.ixPayGas(pid, who.publicKey, mint, l);
  await attempt('platform executor takes PayGas without a swap', [gas(15_000n)], ex);
  await attempt('platform executor takes PayGas twice next to one swap', [...realBuy, gas(10_000n), gas(10_000n)], ex);
  await attempt('platform executor takes PayGas above the hard cap (20 001 lamports) next to a swap', [...realBuy, gas(cm.MAX_GAS_PER_TX + 1n)], ex);
  await attempt('creator calls PayGas to himself', [gas(15_000n, creator)], creator);
}
// 3. creator fees split
const sc = await readSharingConfig(mint);
if (sc) {
  for (const who of [creator, ex]) {
    const ix = await pump.PUMP_SDK.updateFeeSharesV2({ authority: who.publicKey, mint, currentShareholders: sc.shareholders.map(s => new PublicKey(s.address)),
      newShareholders: [{ address: who.publicKey, shareBps: 10000 }], quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID });
    await attempt(`${who === creator ? 'creator' : 'platform executor'} re-points 100% of creator fees to itself`, [ix], who);
  }
}

const after = await snap();
log('after: bank', after.vault, 'lamports, deposit inbox', after.inbox, '| rules unchanged:', after.rules === before.rules, '| bank not decreased:', after.vault >= before.vault && after.inbox >= before.inbox, '| fee shares unchanged:', after.shares === before.shares);
if (after.rules !== before.rules || after.vault < before.vault || after.inbox < before.inbox || after.shares !== before.shares) process.exitCode = 1;
process.exit(process.exitCode ?? 0);
