// PayGas rehearsal on a local solana-test-validator with real transactions (no devnet SOL available):
// the old verified program is loaded upgradeable, then upgraded through a buffer to the new verified build
// (solana CLI, separately), then: honest swap + PayGas, and attacks that must fail on-chain
// (PayGas without a swap, PayGas twice next to one swap, above the hard cap, foreign signer, swap of another agent).
// The DEX is the mock DEX loaded at the whitelisted Jupiter address (same as the LiteSVM tests).
// Run: RPC_URL=http://127.0.0.1:8899 node scripts/localnet-paygas.ts <phase: init|attack> <authority.json> [out.txt]
import { readFileSync, appendFileSync, writeFileSync, existsSync } from 'node:fs';
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createMint, createAccount, mintTo, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import * as cm from '../src/chain/program.ts';

const [phase, authPath, out] = process.argv.slice(2);
const c = new Connection(process.env.RPC_URL ?? 'http://127.0.0.1:8899', 'confirmed');
const pid = new PublicKey('CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk');
const log = (...a: unknown[]) => { const s = a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '); console.log(s); if (out) appendFileSync(out, s + '\n'); };
const kp = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8'))));
const STATE = (authPath.replace(/[^/]+$/, '')) + 'localnet-state.json';
const SOL = BigInt(LAMPORTS_PER_SOL);
const auth = kp(authPath);

async function fund(pk: PublicKey, sol = 10) { const s = await c.requestAirdrop(pk, sol * LAMPORTS_PER_SOL); await c.confirmTransaction(s, 'confirmed'); }
async function send(title: string, ixs: TransactionInstruction[], signers: Keypair[], expectFail = false) {
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({ payerKey: signers[0].publicKey, recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs] }).compileToV0Message();
  const tx = new VersionedTransaction(msg); tx.sign(signers);
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true });   // failed txs land on-chain too
  const conf = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  const err = conf.value.err as any;
  const code = err?.InstructionError?.[1]?.Custom;
  const res = err ? `FAILED ${code != null ? `${cm.ERRORS[code] ?? code} (${code})` : JSON.stringify(err)}` : 'ok';
  log(`${expectFail ? (err ? 'OK rejected' : 'BUG accepted') : (err ? 'BUG failed' : 'OK')}: ${title} -> ${res} tx ${sig}`);
  return { sig, err, code };
}
const op = {
  sys: (f: number, t: number, amt: bigint) => { const b = Buffer.alloc(11); b[0] = 0; b[1] = f; b[2] = t; b.writeBigUInt64LE(amt, 3); return b; },
  tok: (s: number, d: number, a: number, p: number, amt: bigint) => { const b = Buffer.alloc(13); b[0] = 1; b[1] = s; b[2] = d; b[3] = a; b[4] = p; b.writeBigUInt64LE(amt, 5); return b; },
};

if (phase === 'init') {
  const executor = Keypair.generate(), creator = Keypair.generate(), pool = Keypair.generate(), attacker = Keypair.generate();
  for (const k of [auth, executor, creator, pool, attacker]) await fund(k.publicKey);
  log(`=== ${new Date().toISOString()} localnet rehearsal, program ${pid.toBase58()} (old verified build loaded upgradeable, authority ${auth.publicKey.toBase58()})`);
  await send('init config by the upgrade authority', [cm.ixInitConfig(pid, auth.publicKey, auth.publicKey, executor.publicKey)], [auth]);
  // PayGas does not exist in the old build
  await send('PayGas on the OLD build (instruction unknown)', [new TransactionInstruction({ programId: pid, keys: [], data: Buffer.from([cm.IX.PAY_GAS, 0, 0, 0, 0, 0, 0, 0, 0]) })], [executor], true);
  writeFileSync(STATE, JSON.stringify({ executor: [...executor.secretKey], creator: [...creator.secretKey], pool: [...pool.secretKey], attacker: [...attacker.secretKey] }));
  process.exit(0);
}

// attack phase (after the upgrade)
if (!existsSync(STATE)) throw new Error('run init first');
const st = JSON.parse(readFileSync(STATE, 'utf8'));
const [executor, creator, pool, attacker] = ['executor', 'creator', 'pool', 'attacker'].map(k => Keypair.fromSecretKey(Uint8Array.from(st[k])));

async function agentEnv(mode: cm.CoinMode) {
  const idKp = Keypair.generate();
  const id = idKp.publicKey;
  await send(`create agent (${mode})`, [cm.ixCreateAgent({ programId: pid, executor: executor.publicKey, id, creator: creator.publicKey, mode,
    maxTradeBps: 5000, profitBps: 5000, platformFeeBps: 1000, maxTradeLamports: SOL, strategyHash: cm.sha256('localnet'), rules: Buffer.from('{"v":1,"localnet":true}') })], [executor]);
  // the agent coin = a real SPL mint at the agent id; the mock DEX pool holds its supply
  await createMint(c, pool, pool.publicKey, null, 6, idKp, { commitment: 'confirmed' }, TOKEN_PROGRAM_ID);
  const pdas = cm.agentPdas(pid, id);
  const s = await c.requestAirdrop(pdas.inbox, 1 * LAMPORTS_PER_SOL); await c.confirmTransaction(s, 'confirmed');
  await send('deposit swept into the bank', [cm.ixSweepInbox(pid, id)], [attacker]);
  // token accounts of the bank are paid by the bank itself (so it must be funded first)
  await send('bank token account', [cm.ixEnsureAta(pid, executor.publicKey, id, 'vault', id)], [executor]);
  await send('bank WSOL account', [cm.ixEnsureAta(pid, executor.publicKey, id, 'vault', cm.WSOL_MINT)], [executor]);
  const poolTa = await createAccount(c, pool, id, pool.publicKey, Keypair.generate(), { commitment: 'confirmed' });
  await mintTo(c, pool, id, poolTa, pool, 500_000_000n, [], { commitment: 'confirmed' });
  const vaultTok = cm.ata(pdas.vault, id);
  const keys = [
    { pubkey: pdas.vault, isSigner: true, isWritable: true }, { pubkey: pool.publicKey, isSigner: true, isWritable: true },
    { pubkey: poolTa, isSigner: false, isWritable: true }, { pubkey: vaultTok, isSigner: false, isWritable: true },
    { pubkey: cm.TOKEN_PROGRAM, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
  // buy: 0.01 SOL bank -> pool, 10 tokens pool -> bank
  const buy = () => cm.ixSwap({ programId: pid, executor: executor.publicKey, id, side: 'buy', source: 'vault', amountIn: SOL / 100n, minOut: 1n, tokenAccount: vaultTok,
    dexIx: new TransactionInstruction({ programId: cm.JUPITER_V6, keys, data: Buffer.concat([op.sys(0, 1, SOL / 100n), op.tok(2, 3, 1, 4, 10n)]) }) });
  return { id, pdas, buy };
}

log(`--- ${new Date().toISOString()} after the upgrade`);
const e = await agentEnv('burn');
const other = await agentEnv('holders');
const gas = (l: bigint, who = executor, id = e.id) => cm.ixPayGas(pid, who.publicKey, id, l);
const v0 = await c.getBalance(e.pdas.vault);
await send('honest: swap + PayGas 15 000 lamports (network fee of this trade)', [e.buy(), gas(15_000n)], [executor, pool]);
const v1 = await c.getBalance(e.pdas.vault);
log(`bank ${v0} -> ${v1} (= -0.01 SOL trade -15 000 gas: ${v0 - v1 === LAMPORTS_PER_SOL / 100 + 15_000})`);
await send('ATTACK PayGas without a swap', [gas(15_000n)], [executor], true);
await send('ATTACK PayGas twice next to one swap', [e.buy(), gas(10_000n), gas(10_000n)], [executor, pool], true);
await send('ATTACK PayGas above the hard cap (20 001) next to a swap', [e.buy(), gas(cm.MAX_GAS_PER_TX + 1n)], [executor, pool], true);
await send('ATTACK PayGas signed by someone else (creator)', [e.buy(), gas(10_000n, creator)], [executor, pool, creator], true);
await send('ATTACK PayGas of agent A next to a swap of agent B', [other.buy(), gas(10_000n)], [executor, pool], true);
const v2 = await c.getBalance(e.pdas.vault);
log(`bank after the attacks ${v2} (unchanged: ${v2 === v1})`);
process.exit(0);
