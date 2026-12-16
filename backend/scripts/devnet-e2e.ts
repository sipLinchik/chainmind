// Devnet end-to-end proof of the core (real program, real pump.fun devnet deployment):
// init config -> strategy -> agent with frozen rules -> coin on pump.fun with fee sharing to
// program PDAs (admin revoked) -> deposit -> buy/sell through the program -> fee distribution
// -> attempts to change rules / fee shares / withdraw are rejected.
// Run: SOLANA_CLUSTER=devnet EXECUTOR_KEYPAIR=... ADMIN_KEYPAIR=... node scripts/devnet-e2e.ts
import { readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import * as pump from '@pump-fun/pump-sdk';
import { config } from '../src/config.ts';
import * as cm from '../src/chain/program.ts';
import { conn, executor, programId, sendIxs, decodeProgramError, explorerTx, explorerAddr } from '../src/chain/conn.ts';
import { createAgentOnchain, launchCoin, feeSplit, readSharingConfig, distributeFees } from '../src/chain/launch.ts';
import { pumpBuy, pumpSell } from '../src/chain/swaps.ts';
import { compileStrategy } from '../src/strategy/compile.ts';

if (config.cluster !== 'devnet') throw new Error('devnet only');
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8'))));
const admin = load(process.env.ADMIN_KEYPAIR!);
const ex = executor();
const c = conn();
const pid = programId();
const lines: string[] = [];
mkdirSync(new URL('../proofs/', import.meta.url), { recursive: true });
const OUT = new URL(`../proofs/devnet-e2e-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`, import.meta.url);
const log = (...a: unknown[]) => { const s = a.map(x => typeof x === 'string' ? x : JSON.stringify(x, (_k, v) => typeof v === 'bigint' ? v.toString() : v)).join(' '); console.log(s); lines.push(s); appendFileSync(OUT, s + '\n'); };
const sol = (l: number | bigint) => (Number(l) / LAMPORTS_PER_SOL).toFixed(6);
async function expectFail(label: string, fn: () => Promise<unknown>) {
  try { await fn(); log(`!! ${label}: UNEXPECTEDLY SUCCEEDED`); process.exitCode = 1; }
  catch (e) { log(`OK rejected: ${label} -> ${decodeProgramError(e)}`); }
}

log(`# Chainmind devnet e2e ${new Date().toISOString()}`);
log(`program ${pid.toBase58()} ${explorerAddr(pid.toBase58())}`);
log(`admin (upgrade authority) ${admin.publicKey.toBase58()} | executor ${ex.publicKey.toBase58()}`);

// 0. fund executor
const exBal = await c.getBalance(ex.publicKey);
if (exBal < 0.15 * LAMPORTS_PER_SOL) {
  const s = await sendIxs([SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: ex.publicKey, lamports: Math.round(0.25 * LAMPORTS_PER_SOL) })], [admin], { cuLimit: 10_000 });
  log('funded executor 0.25 SOL', explorerTx(s));
}

// 1. config
const cfgAddr = cm.configPda(pid);
if (!(await c.getAccountInfo(cfgAddr))) {
  const s = await sendIxs([cm.ixInitConfig(pid, admin.publicKey, admin.publicKey, ex.publicKey)], [admin], { cuLimit: 50_000 });
  log('config initialised', explorerTx(s));
}
log('config', cm.decodeConfig((await c.getAccountInfo(cfgAddr))!.data));

// 2. strategy -> rules
const text = 'Snipe new pump.fun coins where bundle is less than 20% and top 10 hold less than 30%. 0.01 SOL per trade, take profit at 2x, stop loss 30%, max 3 positions';
const comp = await compileStrategy(text);
log('strategy:', text);
log('understood:', comp.understood);
log('not executable now:', comp.unsupported);
log('rules on-chain bytes', comp.onchain.rulesBytes, 'hash', comp.onchain.rulesHash);

// 3. agent with frozen rules
const mint = Keypair.generate();
const creator = admin.publicKey; // test creator wallet
const agent = await createAgentOnchain({ mint, creator, mode: 'burn', rulesJson: comp.onchain.rulesJson, strategyHash: Buffer.from(comp.onchain.strategyHash, 'hex'),
  maxTradeLamports: BigInt(comp.onchain.maxTradeLamports), maxTradeBps: comp.onchain.maxTradeBps, profitBps: 5000, platformFeeBps: 1000 });
log('agent created', explorerTx(agent.sig));
log('agent account', agent.pdas.agent.toBase58(), explorerAddr(agent.pdas.agent.toBase58()));
log('bank vault', agent.pdas.vault.toBase58(), '| deposit (inbox)', agent.pdas.inbox.toBase58(), '| reward pool', agent.pdas.reward.toBase58());
const onchain = cm.decodeAgent((await c.getAccountInfo(agent.pdas.agent))!.data);
log('on-chain rules == compiled rules:', onchain.rules.toString() === comp.onchain.rulesJson, '| rulesHash on-chain', onchain.rulesHash, '== sha256(rules):', onchain.rulesHash === comp.onchain.rulesHash);

// 4. coin on pump.fun + fee sharing to program PDAs
const split = feeSplit(1000, 'burn');
const platform = admin.publicKey;
const launch = await launchCoin(mint, { name: 'Chainmind Devnet Agent', symbol: 'CMDEV', uri: 'https://usechainmind.xyz/meta/devnet.json' }, agent.pdas, platform, split);
log('coin launched on pump.fun (devnet) mint', mint.publicKey.toBase58(), explorerTx(launch.createSig));
log('fee shares fixed', explorerTx(launch.feeSig));
const sc = await readSharingConfig(mint.publicKey);
log('sharing config', launch.sharingConfig, sc);

// 5. attempts to change things
await expectFail('executor tries to change fee shares back to itself', async () => sendIxs([await pump.PUMP_SDK.updateFeeSharesV2({ authority: ex.publicKey, mint: mint.publicKey,
  currentShareholders: sc!.shareholders.map(s => new PublicKey(s.address)), newShareholders: [{ address: ex.publicKey, shareBps: 10000 }], quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID })], [ex], { cuLimit: 200_000 }));
await expectFail('re-create agent with other rules (same id)', () => createAgentOnchain({ mint, creator: ex.publicKey, mode: 'holders', rulesJson: '{"evil":1}', strategyHash: Buffer.alloc(32),
  maxTradeLamports: 0n, maxTradeBps: 10000, profitBps: 0, platformFeeBps: 0 }));
await expectFail('creator calls swap (wants to move the bank)', async () => {
  const fake = await pumpBuy(mint.publicKey, mint.publicKey, 1_000_000n, 10, 0n);
  const ix = fake.ixs[2]; ix.keys[0] = { pubkey: creator, isSigner: true, isWritable: false };
  return sendIxs([ix], [admin], { cuLimit: 300_000 });
});

// 6. deposit + sweep
const dep = await sendIxs([SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: agent.pdas.inbox, lamports: Math.round(0.03 * LAMPORTS_PER_SOL) })], [admin], { cuLimit: 10_000 });
log('deposit 0.03 SOL to inbox', explorerTx(dep));
const sw = await sendIxs([cm.ixSweepInbox(pid, mint.publicKey)], [ex], { cuLimit: 30_000 });
log('sweep inbox -> bank', explorerTx(sw), 'vault', sol(await c.getBalance(agent.pdas.vault)), 'SOL');

// 7. buy the coin through the program (pump.fun curve), then sell
const buy = await pumpBuy(mint.publicKey, mint.publicKey, 10_000_000n, 10, BigInt(comp.onchain.maxTradeLamports));
const buySig = await sendIxs(buy.ixs, [ex], { cuLimit: 400_000 });
const vaultTok = cm.ata(agent.pdas.vault, mint.publicKey, cm.TOKEN_2022_PROGRAM);
const tokBal = BigInt((await c.getTokenAccountBalance(vaultTok)).value.amount);
log('agent BUY 0.01 SOL via program -> pump.fun', explorerTx(buySig), 'tokens received', tokBal.toString(), 'min_out', buy.minOut.toString());
await expectFail('buy above the on-chain size cap from the rules (0.5 SOL)', async () => {
  const big = await pumpBuy(mint.publicKey, mint.publicKey, 500_000_000n, 10, 0n);
  return sendIxs(big.ixs, [ex], { cuLimit: 400_000 });
});
const sell = await pumpSell(mint.publicKey, mint.publicKey, tokBal, 15);
const sellSig = await sendIxs(sell.ixs, [ex], { cuLimit: 400_000 });
log('agent SELL all via program', explorerTx(sellSig), 'vault now', sol(await c.getBalance(agent.pdas.vault)), 'SOL');

// 8. creator fees: sweep + distribute (permissionless crank)
const before = { inbox: await c.getBalance(agent.pdas.inbox), reward: await c.getBalance(agent.pdas.reward), platform: await c.getBalance(platform) };
try {
  const dsig = await distributeFees(mint.publicKey);
  const after = { inbox: await c.getBalance(agent.pdas.inbox), reward: await c.getBalance(agent.pdas.reward), platform: await c.getBalance(platform) };
  log('creator fees distributed', dsig ? explorerTx(dsig) : '-', 'inbox +', after.inbox - before.inbox, 'reward +', after.reward - before.reward, 'lamports');
} catch (e) { log('distribute:', decodeProgramError(e)); }

const final = cm.decodeAgent((await c.getAccountInfo(agent.pdas.agent))!.data);
log('final agent state: hwm', sol(final.hwm), 'SOL, total in', sol(final.totalIn), 'SOL, rules unchanged:', final.rules.toString() === comp.onchain.rulesJson);
log('proof written', OUT.pathname);
log('done'); process.exit(process.exitCode ?? 0);
