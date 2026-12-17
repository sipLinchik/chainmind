// On-chain program tests in LiteSVM: immutability of rules, no withdrawal from the agent bank,
// swap guards against malicious routes, high-water mark profit share, holder payouts, burn.
// Requires `cargo build-sbf` in app/program first (target/deploy/*.so).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Svm, FailedTransactionMetadata } from './helpers/svm.ts';
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { AccountLayout, MintLayout, ACCOUNT_SIZE, MINT_SIZE } from '@solana/spl-token';
import * as cm from '../src/chain/program.ts';

const SO = fileURLToPath(new URL('../../program/target/deploy/chainmind.so', import.meta.url));
const MOCK_SO = fileURLToPath(new URL('../../program/target/deploy/mock_dex.so', import.meta.url));
const SOL = BigInt(LAMPORTS_PER_SOL);

let svm: Svm;
const programId = Keypair.generate().publicKey;
const admin = Keypair.generate();
const executor = Keypair.generate();
const creator = Keypair.generate();
const attacker = Keypair.generate();
const pool = Keypair.generate(); // fake DEX liquidity owner (signs outer tx in tests)
let RENT0 = 0n;

function setProgramUpgradeable(id: PublicKey, elf: Buffer, authority: PublicKey) {
  const pd = cm.programDataPda(id);
  const progData = Buffer.alloc(36); progData.writeUInt32LE(2, 0); pd.toBuffer().copy(progData, 4);
  const hdr = Buffer.alloc(45); hdr.writeUInt32LE(3, 0); hdr.writeBigUInt64LE(0n, 4); hdr[12] = 1; authority.toBuffer().copy(hdr, 13);
  const pdData = Buffer.concat([hdr, elf]);
  // LiteSVM runs the ELF via addProgram; then we overwrite ProgramData with an explicit upgrade authority
  svm.addProgram(id, elf); void progData;
  svm.setAccount(pd, { lamports: Number(10n * SOL), data: pdData, owner: cm.BPF_UPGRADEABLE_LOADER, executable: false });
}

type Res = { ok: boolean; logs: string[]; code?: number; err?: string };
function send(ixs: TransactionInstruction[], signers: Keypair[]): Res {
  const tx = new Transaction();
  tx.recentBlockhash = svm.latestBlockhash();
  tx.feePayer = signers[0].publicKey;
  tx.add(...ixs);
  tx.sign(...signers);
  const r = svm.sendTransaction(tx);
  svm.expireBlockhash();
  if (r instanceof FailedTransactionMetadata) {
    const logs = r.meta().logs();
    const m = logs.join('\n').match(/custom program error: 0x([0-9a-f]+)/);
    return { ok: false, logs, code: m ? parseInt(m[1], 16) : undefined, err: r.toString() };
  }
  return { ok: true, logs: r.logs() };
}
function expectErr(r: Res, code: number | null, msg = '') {
  assert.equal(r.ok, false, `expected failure ${msg}\n${r.logs.join('\n')}`);
  if (code !== null) assert.equal(r.code, code, `expected ${cm.ERRORS[code]} got ${r.code} ${msg}\n${r.logs.slice(-6).join('\n')}`);
}
function expectOk(r: Res, msg = '') { assert.equal(r.ok, true, `${msg}\n${r.err}\n${r.logs.join('\n')}`); }
const lamports = (pk: PublicKey) => BigInt(svm.getAccount(pk)?.lamports ?? 0);
const accData = (pk: PublicKey) => Buffer.from(svm.getAccount(pk)!.data);

function setMint(mint: PublicKey, supply: bigint, tokenProgram = cm.TOKEN_PROGRAM) {
  const d = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, d);
  svm.setAccount(mint, { lamports: Number(SOL), data: d, owner: tokenProgram, executable: false });
}
function setTokenAccount(addr: PublicKey, mint: PublicKey, owner: PublicKey, amount: bigint, tokenProgram = cm.TOKEN_PROGRAM, native = false) {
  const d = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1,
    isNativeOption: native ? 1 : 0, isNative: native ? 2039280n : 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, d);
  svm.setAccount(addr, { lamports: Number(2039280n + (native ? amount : 0n)), data: d, owner: tokenProgram, executable: false });
}
const tokenAmount = (pk: PublicKey) => accData(pk).readBigUInt64LE(64);

function rulesBytes(extra = '') { return Buffer.from(JSON.stringify({ v: 1, f: [['bundle_pct', 'lt', 20], ['top10_pct', 'lt', 30]], tp: 100, sl: 30, x: extra })); }

function createAgent(mode: cm.CoinMode, opts: Partial<cm.CreateAgentArgs> = {}) {
  const id = Keypair.generate().publicKey;
  const rules = opts.rules ?? rulesBytes();
  const res = send([cm.ixCreateAgent({ programId, executor: executor.publicKey, id, creator: creator.publicKey, mode,
    maxTradeBps: 5000, profitBps: 5000, platformFeeBps: 1000, maxTradeLamports: SOL, strategyHash: cm.sha256('strategy text'), rules, ...opts })], [executor]);
  return { id, pdas: cm.agentPdas(programId, id), res, rules };
}

// mock DEX ops (see programs/mock-dex)
const op = {
  sys: (f: number, t: number, amt: bigint) => { const b = Buffer.alloc(11); b[0] = 0; b[1] = f; b[2] = t; b.writeBigUInt64LE(amt, 3); return b; },
  tok: (s: number, d: number, a: number, p: number, amt: bigint) => { const b = Buffer.alloc(13); b[0] = 1; b[1] = s; b[2] = d; b[3] = a; b[4] = p; b.writeBigUInt64LE(amt, 5); return b; },
  assign: (acct: number, owner: number) => Buffer.from([2, acct, owner]),
  approve: (s: number, d: number, a: number, p: number, amt: bigint) => { const b = Buffer.alloc(13); b[0] = 3; b[1] = s; b[2] = d; b[3] = a; b[4] = p; b.writeBigUInt64LE(amt, 5); return b; },
};

before(() => {
  svm = new Svm();
  RENT0 = svm.inner.minimumBalanceForRentExemption(0n);
  if (!svm.getAccount(cm.WSOL_MINT)) setMint(cm.WSOL_MINT, 0n);
  setProgramUpgradeable(programId, readFileSync(SO), admin.publicKey);
  svm.addProgram(cm.JUPITER_V6, readFileSync(MOCK_SO)); // whitelisted address, scripted behaviour
  for (const k of [admin, executor, creator, attacker, pool]) svm.airdrop(k.publicKey, 100n * SOL);
});

test('init config: only the upgrade authority, only once', () => {
  expectErr(send([cm.ixInitConfig(programId, attacker.publicKey, attacker.publicKey, attacker.publicKey)], [attacker]), 6001, 'attacker init');
  expectOk(send([cm.ixInitConfig(programId, admin.publicKey, admin.publicKey, executor.publicKey)], [admin]));
  expectErr(send([cm.ixInitConfig(programId, admin.publicKey, admin.publicKey, attacker.publicKey)], [admin]), 6022, 'second init');
  const c = cm.decodeConfig(accData(cm.configPda(programId)));
  assert.equal(c.executor, executor.publicKey.toBase58());
  assert.equal(c.admin, admin.publicKey.toBase58());
  expectErr(send([cm.ixSetExecutor(programId, attacker.publicKey, attacker.publicKey)], [attacker]), 6001);
  expectErr(send([cm.ixSetPaused(programId, attacker.publicKey, true)], [attacker]), 6001);
});

test('create agent: rules on-chain, hash verified, PDAs funded, only executor', () => {
  const bad = Keypair.generate().publicKey;
  expectErr(send([cm.ixCreateAgent({ programId, executor: attacker.publicKey, id: bad, creator: creator.publicKey, mode: 'burn',
    maxTradeBps: 0, profitBps: 5000, platformFeeBps: 1000, maxTradeLamports: 0n, strategyHash: cm.sha256('x'), rules: rulesBytes() })], [attacker]), 6002);
  const { id, pdas, res, rules } = createAgent('holders');
  expectOk(res);
  const a = cm.decodeAgent(accData(pdas.agent));
  assert.equal(a.mode, 'holders');
  assert.equal(a.creator, creator.publicKey.toBase58());
  assert.equal(a.mint, id.toBase58());
  assert.equal(a.rulesHash, cm.sha256(rules).toString('hex'));
  assert.deepEqual(Buffer.from(a.rules), rules);
  assert.equal(a.strategyHash, cm.sha256('strategy text').toString('hex'));
  for (const p of [pdas.vault, pdas.inbox, pdas.reward]) assert.equal(lamports(p), RENT0);
  // same id again with other rules: rejected
  const again = send([cm.ixCreateAgent({ programId, executor: executor.publicKey, id, creator: attacker.publicKey, mode: 'burn',
    maxTradeBps: 10000, profitBps: 0, platformFeeBps: 0, maxTradeLamports: 0n, strategyHash: cm.sha256('evil'), rules: rulesBytes('evil') })], [executor]);
  expectErr(again, null, 'recreate');
  assert.deepEqual(Buffer.from(cm.decodeAgent(accData(pdas.agent)).rules), rules);
  // bad params
  expectErr(createAgent('burn', { profitBps: 10001 }).res, 6009);
  assert.throws(() => createAgent('burn', { rules: Buffer.alloc(cm.MAX_RULES_LEN + 1, 1) }), /out of range/);
});

test('rules immutability: no instruction rewrites rules, unknown instructions rejected', () => {
  const { id, pdas } = createAgent('holders');
  const snap = () => { const d = accData(pdas.agent); return Buffer.concat([d.subarray(0, cm.IMMUTABLE_END), d.subarray(cm.AGENT_HEADER_LEN)]); };
  const before0 = snap();
  // every tag that is not an instruction fails
  for (let tag = cm.IX.PAY_GAS + 1; tag < 256; tag++) {
    const r = send([new TransactionInstruction({ programId, keys: [{ pubkey: pdas.agent, isSigner: false, isWritable: true }, { pubkey: executor.publicKey, isSigner: true, isWritable: true }], data: Buffer.from([tag, ...rulesBytes('x')]) })], [executor]);
    expectErr(r, 6000, `tag ${tag}`);
  }
  // exercise all mutating instructions
  svm.airdrop(pdas.inbox, SOL);
  expectOk(send([cm.ixSweepInbox(programId, id)], [attacker]));
  expectOk(send([cm.ixLogDecisions(programId, executor.publicKey, id, cm.sha256('batch1'), 10)], [executor]));
  expectErr(send([cm.ixSettleProfit(programId, id)], [attacker]), 6018);
  // instructions of other tags with forged data aimed at the agent account
  for (const tag of [cm.IX.SET_EXECUTOR, cm.IX.SET_ADMIN, cm.IX.SET_PAUSED, cm.IX.INIT_CONFIG, cm.IX.PAY_GAS]) {
    const r = send([new TransactionInstruction({ programId, keys: [{ pubkey: creator.publicKey, isSigner: true, isWritable: true }, { pubkey: pdas.agent, isSigner: false, isWritable: true }, { pubkey: attacker.publicKey, isSigner: false, isWritable: false }], data: Buffer.from([tag, 1]) })], [creator]);
    assert.equal(r.ok, false, `tag ${tag} must fail on agent account`);
  }
  assert.deepEqual(snap(), before0, 'immutable bytes changed');
  const a = cm.decodeAgent(accData(pdas.agent));
  assert.equal(a.logCount, 10n);
  assert.equal(a.hwm, SOL);
  assert.equal(a.totalIn, SOL);
});

// --- swap setup
function swapEnv(mode: cm.CoinMode = 'burn', opts: Partial<cm.CreateAgentArgs> = {}) {
  const ag = createAgent(mode, opts); expectOk(ag.res);
  const mint = mode === 'private' ? Keypair.generate().publicKey : ag.id; // trade the agent coin itself in tests
  setMint(mint, 1_000_000_000n);
  const vaultTok = cm.ata(ag.pdas.vault, mint); setTokenAccount(vaultTok, mint, ag.pdas.vault, 0n);
  const vaultWsol = cm.ata(ag.pdas.vault, cm.WSOL_MINT);
  const poolTa = Keypair.generate().publicKey; setTokenAccount(poolTa, mint, pool.publicKey, 500_000_000n);
  const otherMint = Keypair.generate().publicKey; setMint(otherMint, 1000n);
  const vaultOther = cm.ata(ag.pdas.vault, otherMint); setTokenAccount(vaultOther, otherMint, ag.pdas.vault, 777n);
  const attackerTa = Keypair.generate().publicKey; setTokenAccount(attackerTa, otherMint, attacker.publicKey, 0n);
  svm.airdrop(ag.pdas.inbox, 3n * SOL);
  expectOk(send([cm.ixSweepInbox(programId, ag.id)], [attacker]));
  expectOk(send([cm.ixEnsureAta(programId, executor.publicKey, ag.id, "vault", cm.WSOL_MINT)], [executor]), "ensure wsol ata");
  // dex account list indexes: 0 vault, 1 pool, 2 poolTa, 3 vaultTok, 4 token prog, 5 system, 6 attacker, 7 vaultOther, 8 attackerTa
  const keys = [
    { pubkey: ag.pdas.vault, isSigner: true, isWritable: true }, { pubkey: pool.publicKey, isSigner: true, isWritable: true },
    { pubkey: poolTa, isSigner: false, isWritable: true }, { pubkey: vaultTok, isSigner: false, isWritable: true },
    { pubkey: cm.TOKEN_PROGRAM, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: attacker.publicKey, isSigner: false, isWritable: true }, { pubkey: vaultOther, isSigner: false, isWritable: true },
    { pubkey: attackerTa, isSigner: false, isWritable: true },
  ];
  const dex = (data: Buffer, programIdOverride = cm.JUPITER_V6) => new TransactionInstruction({ programId: programIdOverride, keys, data });
  const swap = (side: 'buy' | 'sell', amountIn: bigint, minOut: bigint, data: Buffer, signer = executor, programIdOverride?: PublicKey) =>
    send([cm.ixSwap({ programId, executor: signer.publicKey, id: ag.id, side, source: 'vault', amountIn, minOut, tokenAccount: vaultTok, dexIx: dex(data, programIdOverride) })], [signer, pool]);
  const swapIx = (side: 'buy' | 'sell', amountIn: bigint, minOut: bigint, data: Buffer) =>
    cm.ixSwap({ programId, executor: executor.publicKey, id: ag.id, side, source: 'vault', amountIn, minOut, tokenAccount: vaultTok, dexIx: dex(data) });
  return { ...ag, mint, vaultTok, vaultWsol, poolTa, vaultOther, attackerTa, swap, swapIx, dex };
}

test('pay gas: refund only with a swap of the same agent, once per tx, hard cap, executor only', () => {
  const e = swapEnv('burn');
  const other = swapEnv('holders');
  const buy = () => e.swapIx('buy', SOL / 100n, 1n, Buffer.concat([op.sys(0, 1, SOL / 100n), op.tok(2, 3, 1, 4, 10n)]));
  const gas = (l: bigint, signer = executor) => cm.ixPayGas(programId, signer.publicKey, e.id, l);
  // honest: swap + refund of its fee
  const v0 = lamports(e.pdas.vault), x0 = lamports(executor.publicKey);
  expectOk(send([buy(), gas(15_000n)], [executor, pool]), 'swap + pay gas');
  assert.equal(lamports(e.pdas.vault), v0 - SOL / 100n - 15_000n);
  assert.equal(lamports(executor.publicKey), x0 + 15_000n - 10_000n); // 2 signatures x 5000 fee paid by the executor
  // attacks
  expectErr(send([gas(15_000n)], [executor]), 6024, 'pay gas without swap');
  expectErr(send([buy(), gas(10_000n), gas(10_000n)], [executor, pool]), 6024, 'pay gas twice in one tx');
  expectErr(send([buy(), gas(cm.MAX_GAS_PER_TX + 1n)], [executor, pool]), 6023, 'above the hard cap');
  expectErr(send([buy(), gas(0n)], [executor, pool]), 6023, 'zero');
  expectErr(send([buy(), gas(10_000n, attacker)], [executor, pool, attacker]), 6002, 'foreign signer');
  const otherBuy = other.swapIx('buy', SOL / 100n, 1n, Buffer.concat([op.sys(0, 1, SOL / 100n), op.tok(2, 3, 1, 4, 10n)]));
  expectErr(send([otherBuy, gas(10_000n)], [executor, pool]), 6024, 'swap of another agent');
  // the refund goes only to the config executor: a different account in slot 0 fails as NotExecutor
  const bad = gas(10_000n); bad.keys[0] = { pubkey: attacker.publicKey, isSigner: true, isWritable: true };
  expectErr(send([buy(), bad], [executor, pool, attacker]), 6002, 'refund to someone else');
  assert.equal(lamports(e.pdas.vault), v0 - SOL / 100n - 15_000n, 'failed attempts moved nothing');
});

test('swap: honest buy and sell pass, bank and tokens move as expected', () => {
  const e = swapEnv('burn');
  const v0 = lamports(e.pdas.vault);
  expectOk(e.swap('buy', SOL / 10n, 1000n, Buffer.concat([op.sys(0, 1, SOL / 10n), op.tok(2, 3, 1, 4, 5000n)])));
  assert.equal(lamports(e.pdas.vault), v0 - SOL / 10n);
  assert.equal(tokenAmount(e.vaultTok), 5000n);
  expectOk(e.swap('sell', 5000n, SOL / 5n, Buffer.concat([op.tok(3, 2, 0, 4, 5000n), op.sys(1, 0, SOL / 5n)])));
  assert.equal(tokenAmount(e.vaultTok), 0n);
  assert.equal(lamports(e.pdas.vault), v0 + SOL / 10n);
});

test('no withdrawal: malicious routes, foreign callers and non-whitelisted programs are rejected', () => {
  const e = swapEnv('burn');
  const v0 = lamports(e.pdas.vault);
  const honestBuy = Buffer.concat([op.sys(0, 1, SOL / 10n), op.tok(2, 3, 1, 4, 5000n)]);
  // creator / attacker cannot call swap
  expectErr(e.swap('buy', SOL / 10n, 1n, honestBuy, creator), 6002, 'creator swap');
  expectErr(e.swap('buy', SOL / 10n, 1n, honestBuy, attacker), 6002, 'attacker swap');
  // DEX not whitelisted (same mock code at a random address)
  const rogue = Keypair.generate().publicKey; svm.addProgram(rogue, readFileSync(MOCK_SO));
  expectErr(e.swap('buy', SOL / 10n, 1n, honestBuy, executor, rogue), 6010, 'rogue dex');
  // route sends extra SOL from the vault to the attacker
  expectErr(e.swap('buy', SOL / 10n, 1n, Buffer.concat([honestBuy, op.sys(0, 6, SOL)])), 6013, 'steal SOL');
  // route drains another token account of the vault
  expectErr(e.swap('buy', SOL / 10n, 1n, Buffer.concat([honestBuy, op.tok(7, 8, 0, 4, 777n)])), 6015, 'steal token');
  // route plants a delegate on the vault token account
  expectErr(e.swap('buy', SOL / 10n, 1n, Buffer.concat([honestBuy, op.approve(3, 6, 0, 4, 5000n)])), 6015, 'approve delegate');
  // route takes SOL and returns nothing
  expectErr(e.swap('buy', SOL / 10n, 1n, op.sys(0, 1, SOL / 10n)), 6014, 'no output');
  // "sell" that takes tokens and pays less than min_out
  expectOk(e.swap('buy', SOL / 10n, 1000n, honestBuy));
  expectErr(e.swap('sell', 5000n, SOL / 5n, Buffer.concat([op.tok(3, 2, 0, 4, 5000n), op.sys(1, 0, 1000n)])), 6014, 'bad sell');
  // assign the vault to another program
  expectErr(e.swap('buy', SOL / 10n, 1n, Buffer.concat([honestBuy, op.assign(0, 6)])), null, 'assign vault');
  // trade size above the on-chain cap from the rules (max 1 SOL, max 50% of bank)
  expectErr(e.swap('buy', 2n * SOL, 1n, Buffer.concat([op.sys(0, 1, 2n * SOL), op.tok(2, 3, 1, 4, 5000n)])), 6012, 'too large');
  // direct transfer out of the vault signed by anyone is impossible: the PDA has no key; a tx
  // that lists the vault as signer cannot be signed. Creator calling every fund-moving ix:
  expectErr(send([cm.ixPayoutHolders(programId, creator.publicKey, e.id, e.mint, [])], [creator]), 6002);
  expectErr(send([cm.ixWrap(programId, creator.publicKey, e.id, 'vault', SOL)], [creator]), 6002);
  expectErr(send([cm.ixCloseTokenAccount(programId, creator.publicKey, e.id, 'vault', e.vaultWsol)], [creator]), 6002);
  assert.equal(lamports(e.pdas.vault), v0 - SOL / 10n, 'only the honest buy changed the bank');
  assert.equal(tokenAmount(e.vaultOther), 777n);
  // emergency pause stops swaps
  expectOk(send([cm.ixSetPaused(programId, admin.publicKey, true)], [admin]));
  expectErr(e.swap('buy', SOL / 10n, 1n, honestBuy), 6003, 'paused');
  expectOk(send([cm.ixSetPaused(programId, admin.publicKey, false)], [admin]));
});

test('wrap / close keep the bank inside the agent', () => {
  const e = swapEnv('burn');
  const bank = () => lamports(e.pdas.vault) + lamports(e.vaultWsol);
  const b0 = bank();
  expectOk(send([cm.ixWrap(programId, executor.publicKey, e.id, 'vault', SOL / 2n)], [executor]));
  assert.equal(bank(), b0);
  assert.equal(tokenAmount(e.vaultWsol), SOL / 2n);
  expectOk(send([cm.ixCloseTokenAccount(programId, executor.publicKey, e.id, 'vault', e.vaultWsol)], [executor]));
  assert.equal(lamports(e.pdas.vault), b0);
  expectOk(send([cm.ixEnsureAta(programId, executor.publicKey, e.id, 'vault', cm.WSOL_MINT)], [executor]));
  assert.equal(lamports(e.pdas.vault) + lamports(e.vaultWsol), b0, 'ATA rent paid by the vault stays in the bank');
});

test('profit share: only above the high-water mark, deposits are not profit', () => {
  const e = swapEnv('burn'); // profitBps 5000, 3 SOL deposited
  const reward0 = lamports(e.pdas.reward);
  expectErr(send([cm.ixSettleProfit(programId, e.id, e.vaultWsol)], [attacker]), 6018, 'no profit after deposit');
  // buy 0.5 SOL of tokens, sell for 1.5 SOL: profit 1 SOL
  expectOk(e.swap('buy', SOL / 2n, 1n, Buffer.concat([op.sys(0, 1, SOL / 2n), op.tok(2, 3, 1, 4, 1000n)])));
  expectErr(send([cm.ixSettleProfit(programId, e.id, e.vaultWsol)], [attacker]), 6018, 'loss: nothing');
  expectOk(e.swap('sell', 1000n, 1n, Buffer.concat([op.tok(3, 2, 0, 4, 1000n), op.sys(1, 0, 3n * SOL / 2n)])));
  expectOk(send([cm.ixSettleProfit(programId, e.id, e.vaultWsol)], [attacker]));
  assert.equal(lamports(e.pdas.reward) - reward0, SOL / 2n, '50% of 1 SOL profit');
  const a = cm.decodeAgent(accData(e.pdas.agent));
  assert.equal(a.profitShared, SOL / 2n);
  // lose 1 SOL then win it back: below the mark, nothing paid
  expectOk(e.swap('buy', SOL, 1n, Buffer.concat([op.sys(0, 1, SOL), op.tok(2, 3, 1, 4, 1000n)])));
  expectOk(e.swap('sell', 1000n, 1n, Buffer.concat([op.tok(3, 2, 0, 4, 1000n), op.sys(1, 0, SOL / 2n)])));
  expectOk(e.swap('buy', SOL / 4n, 1n, Buffer.concat([op.sys(0, 1, SOL / 4n), op.tok(2, 3, 1, 4, 1000n)])));
  expectOk(e.swap('sell', 1000n, 1n, Buffer.concat([op.tok(3, 2, 0, 4, 1000n), op.sys(1, 0, 3n * SOL / 4n)])));
  expectErr(send([cm.ixSettleProfit(programId, e.id, e.vaultWsol)], [attacker]), 6018, 'recovery is not profit');
});

test('holders payout: capped by pro-rata share, no duplicates, executor only', () => {
  const ag = createAgent('holders'); expectOk(ag.res);
  setMint(ag.id, 1000n);
  const A = Keypair.generate().publicKey, B = Keypair.generate().publicKey;
  const ta = Keypair.generate().publicKey, tb = Keypair.generate().publicKey;
  setTokenAccount(ta, ag.id, A, 600n); setTokenAccount(tb, ag.id, B, 400n);
  svm.airdrop(ag.pdas.reward, SOL); // pool = 1 SOL (rent stays)
  const pay = (list: { tokenAccount: PublicKey; wallet: PublicKey; lamports: bigint }[], signer = executor) =>
    send([cm.ixPayoutHolders(programId, signer.publicKey, ag.id, ag.id, list)], [signer]);
  expectErr(pay([{ tokenAccount: ta, wallet: A, lamports: SOL / 2n }], creator), 6002);
  expectErr(pay([{ tokenAccount: tb, wallet: B, lamports: SOL / 2n }]), 6016, '50% to a 40% holder');
  expectErr(pay([{ tokenAccount: ta, wallet: attacker.publicKey, lamports: 1000n }]), 6011, 'wallet is not the token owner');
  expectErr(pay([{ tokenAccount: ta, wallet: A, lamports: SOL / 10n }, { tokenAccount: ta, wallet: A, lamports: SOL / 10n }]), 6017);
  expectOk(pay([{ tokenAccount: ta, wallet: A, lamports: 6n * SOL / 10n }, { tokenAccount: tb, wallet: B, lamports: 4n * SOL / 10n }]));
  assert.equal(lamports(A), 6n * SOL / 10n);
  assert.equal(lamports(B), 4n * SOL / 10n);
  assert.equal(lamports(ag.pdas.reward), RENT0);
  assert.equal(cm.decodeAgent(accData(ag.pdas.agent)).paidOut, SOL);
});

test('burn mode: reward pool buys back the agent coin and anyone can burn it; reward cannot sell', () => {
  const ag = createAgent('burn'); expectOk(ag.res);
  setMint(ag.id, 1_000_000n);
  const rewardTa = cm.ata(ag.pdas.reward, ag.id); setTokenAccount(rewardTa, ag.id, ag.pdas.reward, 250_000n);
  expectOk(send([cm.ixBurn(programId, ag.id, ag.id, cm.TOKEN_PROGRAM)], [attacker]));
  assert.equal(tokenAmount(rewardTa), 0n);
  assert.equal(accData(ag.id).readBigUInt64LE(36), 750_000n);
  const holders = createAgent('holders'); expectOk(holders.res);
  expectErr(send([cm.ixBurn(programId, holders.id, holders.id, cm.TOKEN_PROGRAM)], [attacker]), 6007, 'burn in holders mode');
  // reward pool cannot sell / buy other coins
  const rewardWsol = cm.ata(ag.pdas.reward, cm.WSOL_MINT); setTokenAccount(rewardWsol, cm.WSOL_MINT, ag.pdas.reward, 0n, cm.TOKEN_PROGRAM, true);
  const dexIx = new TransactionInstruction({ programId: cm.JUPITER_V6, keys: [{ pubkey: ag.pdas.reward, isSigner: true, isWritable: true }], data: Buffer.alloc(0) });
  expectErr(send([cm.ixSwap({ programId, executor: executor.publicKey, id: ag.id, side: 'sell', source: 'reward', amountIn: 1n, minOut: 0n, tokenAccount: rewardTa, dexIx, wsolAccount: rewardWsol })], [executor]), 6007);
});

test('decision log is a hash chain', () => {
  const ag = createAgent('private'); expectOk(ag.res);
  const h1 = cm.sha256('b1'), h2 = cm.sha256('b2');
  expectOk(send([cm.ixLogDecisions(programId, executor.publicKey, ag.id, h1, 3)], [executor]));
  expectOk(send([cm.ixLogDecisions(programId, executor.publicKey, ag.id, h2, 4)], [executor]));
  const a = cm.decodeAgent(accData(ag.pdas.agent));
  const expect = cm.sha256(Buffer.concat([cm.sha256(Buffer.concat([Buffer.alloc(32), h1])), h2]));
  assert.equal(a.logHash, expect.toString('hex'));
  assert.equal(a.logCount, 7n);
  assert.equal(a.mint, null);
  expectErr(send([cm.ixLogDecisions(programId, attacker.publicKey, ag.id, h1, 1)], [attacker]), 6002);
});
