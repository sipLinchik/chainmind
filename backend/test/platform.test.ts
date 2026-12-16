// Platform: wallet sign-in, portfolio keys encrypted / export with confirmation, admin login
// with brute-force lockout, settings without redeploy, beta tiers and CA switch, copy trading
// with tier limits and fees, daily prize settlement, agent creation by a signed-in user.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { sign as edSign, createPrivateKey } from 'node:crypto';
import { openDb } from '../src/db.ts';
import type { DB, AgentRow } from '../src/db.ts';
import { buildServer } from '../src/api/server.ts';
import type { LlmClient } from '../src/ai/openrouter.ts';
import { hashPassword, LoginGuard } from '../src/platform/auth.ts';
import { tokenDeps } from '../src/platform/token.ts';
import { Copier } from '../src/platform/copytrade.ts';
import type { CopyExec } from '../src/platform/copytrade.ts';
import { settlePrize, recordFeeIncome, bucketBalance, resetTreasuryKey } from '../src/platform/treasury.ts';
import type { BuybackDeps } from '../src/platform/treasury.ts';
import { decryptSecret } from '../src/platform/keystore.ts';
import { finalize } from '../src/strategy/compile.ts';
import { validateRules } from '../src/strategy/rules.ts';

const noLlm: LlmClient = { available: () => false, complete: async () => { throw new Error('no'); } };
const SOL = 1_000_000_000;
process.env.ADMIN_PASSWORD_HASH = hashPassword('correct horse battery staple');
process.env.PLATFORM_KEYPAIR = '';
delete process.env.EXECUTOR_KEYPAIR;

function signMsg(kp: Keypair, msg: string): string {
  // PKCS8 for ed25519 = prefix + 32-byte seed
  const pk = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  return bs58.encode(edSign(null, Buffer.from(msg), pk));
}
async function login(app: Awaited<ReturnType<typeof buildServer>>, kp: Keypair): Promise<string> {
  const n = await app.inject({ method: 'POST', url: '/v1/auth/nonce', payload: { wallet: kp.publicKey.toBase58() } });
  assert.equal(n.statusCode, 200, n.body);
  const r = await app.inject({ method: 'POST', url: '/v1/auth/siws', payload: { wallet: kp.publicKey.toBase58(), message: n.json().message, signature: signMsg(kp, n.json().message) } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().token;
}
const H = (t: string) => ({ authorization: `Bearer ${t}` });

function liveAgent(db: DB, id: string, name: string, mint: string | null = null): AgentRow {
  const rules = validateRules({ v: 1, universe: 'pumpfun_new', callers: [], filters: [], sensors: [], sizing: { type: 'fixed_sol', sol: 0.1 },
    exit: { takeProfitPct: 100, stopLossPct: 30, trailingStopPct: null, maxHoldMin: null }, limits: { maxOpenPositions: 2, maxTradesPerHour: null, slippageBps: 500 } });
  const now = Date.now();
  db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, mode, strategy_text, compile_json, mint, created_at, launched_at, updated_at) VALUES (?, 'live', 'C', ?, ?, 'burn', 't', ?, ?, ?, ?, ?)`)
    .run(id, name, name.slice(0, 4).toUpperCase(), JSON.stringify(finalize('rules', 't', rules, [], [])), mint, now, now, now);
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as unknown as AgentRow;
}

test('sign-in with a Solana wallet: valid signature only, nonce single-use', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  const kp = Keypair.generate(); const other = Keypair.generate();
  const cfg = await app.inject({ method: 'GET', url: '/v1/auth/config' });
  assert.equal(cfg.json().mode, 'siws');
  const n = await app.inject({ method: 'POST', url: '/v1/auth/nonce', payload: { wallet: kp.publicKey.toBase58() } });
  const msg = n.json().message as string;
  const forged = await app.inject({ method: 'POST', url: '/v1/auth/siws', payload: { wallet: kp.publicKey.toBase58(), message: msg, signature: signMsg(other, msg) } });
  assert.equal(forged.statusCode, 401);
  const ok = await app.inject({ method: 'POST', url: '/v1/auth/siws', payload: { wallet: kp.publicKey.toBase58(), message: msg, signature: signMsg(kp, msg) } });
  assert.equal(ok.statusCode, 200);
  const replay = await app.inject({ method: 'POST', url: '/v1/auth/siws', payload: { wallet: kp.publicKey.toBase58(), message: msg, signature: signMsg(kp, msg) } });
  assert.equal(replay.statusCode, 401, 'nonce cannot be reused');
  const me = await app.inject({ method: 'GET', url: '/v1/me', headers: H(ok.json().token) });
  assert.equal(me.json().wallet, kp.publicKey.toBase58());
  assert.equal(me.json().tier.tier.id, 'all');
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me' })).statusCode, 401);
  await app.close();
});

test('portfolio: generate, import, keys encrypted at rest, export needs the address typed back', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  const t = await login(app, Keypair.generate());
  const g = await app.inject({ method: 'POST', url: '/v1/portfolio/wallets', headers: H(t), payload: { label: 'Main' } });
  assert.equal(g.statusCode, 201, g.body);
  const imported = Keypair.generate();
  const i = await app.inject({ method: 'POST', url: '/v1/portfolio/wallets/import', headers: H(t), payload: { privateKey: bs58.encode(imported.secretKey) } });
  assert.equal(i.statusCode, 201, i.body);
  assert.equal(i.json().address, imported.publicKey.toBase58());
  const arr = await app.inject({ method: 'POST', url: '/v1/portfolio/wallets/import', headers: H(t), payload: { privateKey: JSON.stringify(Array.from(Keypair.generate().secretKey)) } });
  assert.equal(arr.statusCode, 201, 'byte-array format accepted');
  const bad = await app.inject({ method: 'POST', url: '/v1/portfolio/wallets/import', headers: H(t), payload: { privateKey: 'x'.repeat(50) } });
  assert.equal(bad.statusCode, 400);
  const row = db.prepare('SELECT enc_secret FROM wallets WHERE address = ?').get(imported.publicKey.toBase58()) as { enc_secret: string };
  assert.ok(!row.enc_secret.includes(bs58.encode(imported.secretKey)), 'not stored in clear');
  assert.deepEqual(Buffer.from(decryptSecret(row.enc_secret, imported.publicKey.toBase58())), Buffer.from(imported.secretKey));
  assert.throws(() => decryptSecret(row.enc_secret, Keypair.generate().publicKey.toBase58()), 'bound to its address');
  const noConfirm = await app.inject({ method: 'POST', url: `/v1/portfolio/wallets/${i.json().id}/export`, headers: H(t), payload: { confirmAddress: g.json().address } });
  assert.equal(noConfirm.statusCode, 400);
  const ex = await app.inject({ method: 'POST', url: `/v1/portfolio/wallets/${i.json().id}/export`, headers: H(t), payload: { confirmAddress: imported.publicKey.toBase58() } });
  assert.equal(ex.json().privateKey, bs58.encode(imported.secretKey));
  assert.equal((db.prepare("SELECT COUNT(*) n FROM wallet_events WHERE kind = 'export'").get() as { n: number }).n, 1, 'export is logged');
  // another user cannot see or export it
  const t2 = await login(app, Keypair.generate());
  const steal = await app.inject({ method: 'POST', url: `/v1/portfolio/wallets/${i.json().id}/export`, headers: H(t2), payload: { confirmAddress: imported.publicKey.toBase58() } });
  assert.equal(steal.statusCode, 404);
  const dup = await app.inject({ method: 'POST', url: '/v1/portfolio/wallets/import', headers: H(t2), payload: { privateKey: bs58.encode(imported.secretKey) } });
  assert.equal(dup.statusCode, 409);
  await app.close();
});

test('admin: password login with lockout, settings and CA without redeploy, audit journal, beta tier', async () => {
  const db = openDb(':memory:');
  let clock = 1_000_000;
  const guard = new LoginGuard(5, 15 * 60_000, 30, () => clock);
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t', adminGuard: guard });
  for (let i = 0; i < 5; i++) assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/login', payload: { password: 'guess' + i } })).statusCode, 401);
  const locked = await app.inject({ method: 'POST', url: '/v1/admin/login', payload: { password: 'correct horse battery staple' } });
  assert.equal(locked.statusCode, 429, 'locked even with the right password');
  clock += 16 * 60_000;
  const ok = await app.inject({ method: 'POST', url: '/v1/admin/login', payload: { password: 'correct horse battery staple' } });
  assert.equal(ok.statusCode, 200);
  const at = ok.json().token;
  assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/settings' })).statusCode, 401);
  const userT = await login(app, Keypair.generate());
  assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/settings', headers: H(userT) })).statusCode, 401, 'user session is not admin');
  const upd = await app.inject({ method: 'PUT', url: '/v1/admin/settings', headers: H(at), payload: { leaderboard: { minTradesDay: 1 }, fees: { bankBps: 6000, rewardBps: 3000, platformBps: 1000 } } });
  assert.equal(upd.statusCode, 200, upd.body);
  assert.equal(upd.json().leaderboard.minTradesDay, 1);
  const badFees = await app.inject({ method: 'PUT', url: '/v1/admin/settings', headers: H(at), payload: { fees: { bankBps: 9000 } } });
  assert.equal(badFees.statusCode, 400);
  // beta: admin sets the tier
  const me0 = await app.inject({ method: 'GET', url: '/v1/me', headers: H(userT) });
  assert.equal(me0.json().tier.betaMode, true);
  const users = await app.inject({ method: 'GET', url: '/v1/admin/users', headers: H(at) });
  const uid = users.json().users[0].id;
  assert.equal((await app.inject({ method: 'POST', url: `/v1/admin/users/${uid}/tier`, headers: H(at), payload: { tier: 'pro' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: H(userT) })).json().tier.tier.id, 'pro');
  // CA pasted: price + balances + tiers switch on at once (no redeploy). Price/balance sources stubbed.
  const ca = Keypair.generate().publicKey.toBase58();
  tokenDeps.price = async () => ({ usd: 0.002, source: 'stub', decimals: 6 });
  tokenDeps.balance = async () => 60_000_000_000n; // 60,000 tokens * $0.002 = $120
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/admin/settings', headers: H(at), payload: { platformTokenCa: 'not-an-address' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/admin/settings', headers: H(at), payload: { platformTokenCa: ca } })).statusCode, 200);
  const tok = await app.inject({ method: 'GET', url: '/v1/token' });
  assert.equal(tok.json().betaMode, false); assert.equal(tok.json().price.usd, 0.002);
  const me1 = (await app.inject({ method: 'GET', url: '/v1/me', headers: H(userT) })).json();
  assert.equal(me1.tier.betaMode, false);
  assert.equal(me1.tier.tier.id, 'holder', 'by balance now, the admin beta tier no longer applies');
  assert.ok(Math.abs(me1.tier.holdingsUsd - 120) < 1e-6);
  // CA cleared: back to beta
  await app.inject({ method: 'PUT', url: '/v1/admin/settings', headers: H(at), payload: { platformTokenCa: '' } });
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: H(userT) })).json().tier.tier.id, 'pro');
  const log = (await app.inject({ method: 'GET', url: '/v1/admin/audit', headers: H(at) })).json().entries.map((e: { action: string }) => e.action);
  for (const a of ['admin.login_failed', 'admin.login', 'settings.update', 'user.tier']) assert.ok(log.includes(a), `audit has ${a}`);
  await app.close();
});

test('copy trading: tier limit on agents, per-trade size, total limit, tier fee, sells mirror the copied position', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  const t = await login(app, Keypair.generate());
  const w = (await app.inject({ method: 'POST', url: '/v1/portfolio/wallets', headers: H(t), payload: {} })).json();
  const a1 = liveAgent(db, 'agent1', 'Alpha'); liveAgent(db, 'agent2', 'Beta');
  const c1 = await app.inject({ method: 'POST', url: '/v1/copies', headers: H(t), payload: { agentId: 'agent1', walletId: w.id, perTradeLamports: 0.1 * SOL, totalLimitLamports: 0.25 * SOL } });
  assert.equal(c1.statusCode, 201, c1.body);
  const c2 = await app.inject({ method: 'POST', url: '/v1/copies', headers: H(t), payload: { agentId: 'agent2', walletId: w.id, perTradeLamports: 0.1 * SOL, totalLimitLamports: 1 * SOL } });
  assert.equal(c2.statusCode, 403, 'base tier copies 1 agent');
  assert.match(c2.json().error, /1 agent/);
  const calls: string[] = [];
  const exec: CopyExec = {
    mode: 'paper',
    async buy(_w, mint, lamports) { calls.push(`buy ${mint} ${lamports}`); return { qty: lamports * 10n, tx: null }; },
    async sell(_w, mint, qty) { calls.push(`sell ${mint} ${qty}`); return { lamports: qty / 5n, tx: null }; },
    async chargeFee() { return null; },
  };
  const copier = new Copier(db, exec);
  const ev = (side: 'buy' | 'sell', mint: string) => ({ agent: a1, side, mint, symbol: 'T', lamports: 100n, qty: 1n, tx: null });
  copier.onTrade(ev('buy', 'M1')); copier.onTrade(ev('buy', 'M2')); copier.onTrade(ev('sell', 'M1')); copier.onTrade(ev('buy', 'M3')); copier.onTrade(ev('buy', 'M4'));
  await copier.idle();
  // 0.1 SOL per trade, 0.5% fee => 0.0995 SOL swapped; third buy gets the remaining 0.05 SOL; then the limit is reached
  assert.deepEqual(calls, ['buy M1 99500000', 'buy M2 99500000', 'sell M1 995000000', 'buy M3 49750000']);
  const trades = db.prepare('SELECT side, mint, lamports, fee_lamports, fee_bps FROM copy_trades ORDER BY id').all() as { side: string; fee_lamports: number; fee_bps: number }[];
  assert.equal(trades[0].fee_lamports, 500_000); assert.equal(trades[0].fee_bps, 50);
  assert.equal(trades[2].side, 'sell'); assert.equal(trades[2].fee_lamports, Math.floor(199_000_000 * 0.005));
  const copy = (await app.inject({ method: 'GET', url: '/v1/copies', headers: H(t) })).json().copies[0];
  assert.equal(copy.status, 'limit_reached'); assert.equal(copy.spentLamports, 0.25 * SOL);
  // a missed exit (agent sold while the server restarted) is caught up by reconcile: M2 is held by the copy, agent has no open M2
  calls.length = 0;
  assert.equal(copier.reconcile(), 2, 'M2 and M3 are held by the copy, the agent holds neither');
  await copier.idle();
  assert.deepEqual(calls.sort(), ['sell M2 995000000', 'sell M3 497500000']);
  assert.equal(copier.reconcile(), 0, 'nothing left to catch up');
  // stop: no more copies
  const c3 = await app.inject({ method: 'POST', url: '/v1/copies', headers: H(t), payload: { agentId: 'agent2', walletId: w.id, perTradeLamports: 0.1 * SOL, totalLimitLamports: 1 * SOL } });
  assert.equal(c3.statusCode, 201, 'previous copy finished, slot is free');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/copies/${c3.json().id}/stop`, headers: H(t) })).json().status, 'stopped');
  await app.close();
});

test('daily prize: platform income split into buckets, pool buys back agent #1 coin and burns it, idempotent per day', async () => {
  const db = openDb(':memory:');
  process.env.PLATFORM_KEYPAIR = '';
  const hours = 24; const day = hours * 3_600_000;
  const t0 = Math.floor(Date.UTC(2026, 11, 16) / day) * day; // period start
  liveAgent(db, 'win', 'Winner', 'MintWinner11111111111111111111111111111111');
  liveAgent(db, 'lose', 'Loser', 'MintLoser111111111111111111111111111111111');
  const snap = db.prepare('INSERT INTO agent_snapshots (agent_id, ts, equity, bank, deposits_total) VALUES (?,?,?,?,?)');
  snap.run('win', t0, SOL, SOL, SOL); snap.run('win', t0 + day - 1000, 1.5 * SOL, 1.5 * SOL, SOL);
  snap.run('lose', t0, SOL, SOL, SOL); snap.run('lose', t0 + day - 1000, 0.9 * SOL, 0.9 * SOL, SOL);
  const dec = db.prepare("INSERT INTO decisions (agent_id, ts, action, reason) VALUES (?, ?, 'buy', 'x')");
  for (let i = 0; i < 3; i++) { dec.run('win', t0 + 1000 + i); dec.run('lose', t0 + 1000 + i); }
  recordFeeIncome(db, 'win', 400_000_000n, 'sigX');
  assert.equal(bucketBalance(db, 'prize'), 200_000_000n);
  assert.equal(bucketBalance(db, 'platform_burn'), 200_000_000n);
  // no treasury key configured: recorded as failed, pool kept
  let r = await settlePrize(db, t0 + day + 60_000);
  assert.equal(r.status, 'failed');
  assert.equal(bucketBalance(db, 'prize'), 200_000_000n);
  // with a treasury (stubbed buy/burn)
  const kp = Keypair.generate();
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const dir = mkdtempSync((process.env.TMPDIR ?? '/tmp') + '/cm-');
  writeFileSync(dir + '/t.json', JSON.stringify(Array.from(kp.secretKey)));
  process.env.PLATFORM_KEYPAIR = dir + '/t.json';
  resetTreasuryKey();
  const mod = { settlePrize };
  const spent: string[] = [];
  const deps: BuybackDeps = { async buy(_k, mint, l) { spent.push(`${mint}:${l}`); return { tx: 'buyTx', tokens: 12345n }; }, async burn() { return 'burnTx'; }, async balance() { return 10n * BigInt(SOL); } };
  r = await mod.settlePrize(db, t0 + day + 120_000, deps);
  assert.equal(r.status, 'paid', JSON.stringify(r));
  assert.equal(r.winner, 'Winner');
  assert.deepEqual(spent, ['MintWinner11111111111111111111111111111111:200000000']);
  assert.equal(bucketBalance(db, 'prize'), 0n);
  const again = await mod.settlePrize(db, t0 + day + 180_000, deps);
  assert.equal(again.already, true, 'one prize per period');
  const p = db.prepare('SELECT * FROM prizes').get() as { buy_tx: string; burn_tx: string; agent_name: string; spent_lamports: number };
  assert.equal(p.buy_tx, 'buyTx'); assert.equal(p.burn_tx, 'burnTx'); assert.equal(p.spent_lamports, 200_000_000);
  // public endpoint shows the winner and the tx
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  const pub = (await app.inject({ method: 'GET', url: '/v1/prize' })).json();
  assert.equal(pub.history[0].agent_name, 'Winner');
  assert.match(pub.history[0].buyExplorer, /buyTx/);
  await app.close();
  process.env.PLATFORM_KEYPAIR = '';
});

test('migration: agents created before the paper high-water mark start with hwm = deposits (no fake profit)', async () => {
  const { mkdtempSync } = await import('node:fs');
  const file = mkdtempSync((process.env.TMPDIR ?? '/tmp') + '/cm-') + '/db.sqlite';
  const db = openDb(file);
  liveAgent(db, 'old', 'Old');
  db.prepare('UPDATE agents SET paper_bank = 12000000, paper_deposited = 60000000, paper_hwm = 0 WHERE id = ?').run('old');
  db.close();
  const db2 = openDb(file);
  const a = db2.prepare('SELECT * FROM agents WHERE id = ?').get('old') as unknown as AgentRow;
  assert.equal(a.paper_hwm, 60_000_000);
  const { settleProfit } = await import('../src/platform/economy.ts');
  assert.match(await settleProfit(db2, a), /no profit/);
  db2.close();
});

test('agents: creation needs a signed-in user, creator = login wallet, platform fee from tier; private mode hidden while off', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  const body = { strategy: 'snipe new pump.fun coins, top 10 below 30%', name: 'Sniper', ticker: 'snp', mode: 'burn' };
  assert.equal((await app.inject({ method: 'POST', url: '/v1/agents', payload: body })).statusCode, 401);
  const kp = Keypair.generate();
  const t = await login(app, kp);
  const r = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(t), payload: body });
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().creatorWallet, kp.publicKey.toBase58());
  assert.deepEqual(r.json().economics.feeSplit, { bankBps: 5000, rewardBps: 4000, platformBps: 1000 });
  const priv = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(t), payload: { ...body, mode: 'private' } });
  assert.equal(priv.statusCode, 400);
  const other = await login(app, Keypair.generate());
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/agents/${r.json().id}`, headers: H(other), payload: { name: 'Hijack' } })).statusCode, 403);
  const noBody = await app.inject({ method: 'POST', url: `/v1/agents/${r.json().id}/launch`, headers: H(t) });
  assert.equal(noBody.statusCode, 400);
  const mine = await app.inject({ method: 'GET', url: '/v1/agents/mine', headers: H(t) });
  assert.equal(mine.json().agents.length, 1);
  await app.close();
});

test('admin alerts: the cooldown survives a restart (no Telegram spam after each deploy)', async () => {

  const { alertAdmin } = await import('../src/platform/usage.ts');
  const db = openDb(':memory:');
  db.prepare('INSERT INTO alerts (ts, level, key, message) VALUES (?,?,?,?)').run(Date.now() - 60_000, 'warn', 'low_treasury', 'sent before the restart');
  assert.equal(await alertAdmin(db, 'low_treasury', 'again', 'warn', 6 * 3_600_000), false);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM alerts WHERE key = 'low_treasury'").get() as { n: number }).n, 1);
});
