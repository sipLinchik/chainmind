// Hidden update "Hive Memory": rug rule on the creator's curve transactions, traders skip marked devs,
// memo documents chain by prev hash, routes off / admin / on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { openDb, getAgent } from '../src/db.ts';
import type { DB, AgentRow } from '../src/db.ts';
import { tickAgent } from '../src/engine/runner.ts';
import type { Market } from '../src/data/market.ts';
import type { Trader, Fill } from '../src/engine/trader.ts';
import type { LlmClient } from '../src/ai/openrouter.ts';
import { finalize } from '../src/strategy/compile.ts';
import { validateRules } from '../src/strategy/rules.ts';
import type { Candidate, TokenSnapshot } from '../src/data/types.ts';
import { updateSettings } from '../src/platform/settings.ts';
import { hashPassword } from '../src/platform/auth.ts';
import { buildServer } from '../src/api/server.ts';
import { curveOf } from '../src/data/launch.ts';
import { creatorFacts, judgeRug, addMark, markDoc, walletView, RUG_RULE } from '../src/hive/hive.ts';
import type { MarkRow } from '../src/hive/hive.ts';
import { sha256Hex, ZERO32 } from '../src/proof/canonical.ts';

process.env.ADMIN_PASSWORD_HASH = hashPassword('pw-for-tests-123');
delete process.env.EXECUTOR_KEYPAIR;
const noLlm: LlmClient = { available: () => false, complete: async () => { throw new Error('no'); } };
const SOL = 1_000_000_000n;
const MINT = 'GQxbmrPQEhfFvjj7NWnYEXSgnzHCDDvhqMSxyrnFpump';
const DEV = Keypair.generate().publicKey.toBase58();

// creator: buys 1 SOL at launch, sells 2.4 SOL 10 min later out of a curve with 3 SOL in it
function fakeRpc(launch: number) {
  const curve = curveOf(MINT);
  const tx = (pre: number, post: number, devPre: string, devPost: string) => ({
    slot: 1, transaction: { message: { accountKeys: [{ pubkey: DEV }, { pubkey: curve }] } },
    meta: { err: null, preBalances: [10e9, pre], postBalances: [10e9, post],
      preTokenBalances: [{ mint: MINT, owner: DEV, uiTokenAmount: { amount: devPre, decimals: 6 } }], postTokenBalances: [{ mint: MINT, owner: DEV, uiTokenAmount: { amount: devPost, decimals: 6 } }] },
  });
  const txs: Record<string, unknown> = { create: tx(0, 1.0015e9, '0', '30000000000000'), sell: tx(3.0015e9, 0.6015e9, '30000000000000', '0') };
  return async <T>(m: string, p: any): Promise<T> => {
    if (m === 'getSignaturesForAddress') return [{ signature: 'sell', err: null, blockTime: (launch + 600_000) / 1000 }, { signature: 'create', err: null, blockTime: launch / 1000 }] as T;
    if (m === 'getTransaction') return txs[p[0]] as T;
    if (m === 'getTokenSupply') return { value: { amount: '1000000000000000' } } as T;
    throw new Error(m);
  };
}

test('rug rule: creator took >= 50% of the curve SOL and >= 0.2 SOL profit within the window', async () => {
  const launch = Date.now() - 3 * 3_600_000;
  const f = (await creatorFacts(fakeRpc(launch), MINT, DEV, launch))!;
  assert.equal(f.sells.length, 1);
  assert.ok(Math.abs(f.solIn - 1.0015) < 1e-6);
  assert.ok(Math.abs(f.solOut - 2.4) < 1e-6);
  assert.equal(Math.round(f.maxCurveSharePct), 80);
  assert.ok(Math.abs(f.sells[0].tokensSoldPct! - 3) < 1e-9);
  const j = judgeRug(f);
  assert.equal(j.rug, true);
  assert.match(j.reason, /one sale took 80% of the SOL in the curve/);
  // small sale / no profit is not a rug
  assert.equal(judgeRug({ ...f, maxCurveSharePct: 30 }).rug, false);
  assert.equal(judgeRug({ ...f, profitSol: 0.05 }).rug, false);
  assert.equal(RUG_RULE.windowMin, 60);
});

test('memo documents chain by prev hash', () => {
  const db = openDb(':memory:');
  addMark(db, { wallet: DEV, kind: 'rug_dev', mint: MINT, symbol: 'RUG', reason: 'r', facts: { profitSol: 1.4, maxCurveSharePct: 80, minutes: 10 }, proofTx: 'sell', source: 'test' });
  const r = db.prepare('SELECT * FROM hive_marks').get() as unknown as MarkRow;
  const d1 = markDoc(r, 1, ZERO32);
  const j = JSON.parse(d1);
  assert.equal(j.prev, ZERO32); assert.equal(j.seq, 1); assert.equal(j.wallet, DEV); assert.equal(j.proof, 'sell');
  const d2 = markDoc(r, 2, sha256Hex(d1));
  assert.equal(JSON.parse(d2).prev, sha256Hex(d1));
  // idempotent per wallet + kind + coin
  assert.equal(addMark(db, { wallet: DEV, kind: 'rug_dev', mint: MINT, symbol: 'RUG', reason: 'r', facts: {}, proofTx: 'sell', source: 'test' }), false);
  assert.equal(walletView(db, DEV).verdict, 'rug_dev');
  assert.equal(walletView(db, Keypair.generate().publicKey.toBase58()).verdict, 'clean');
});

class FakeMarket implements Market {
  cands: Candidate[] = []; snaps = new Map<string, TokenSnapshot>();
  async candidates() { return this.cands; }
  async snapshot(mint: string) { return this.snaps.get(mint)!; }
  async pricesUsd() { return {}; }
  async solUsd() { return 50; }
}
class FakeTrader implements Trader {
  readonly mode = 'paper' as const; bankL = SOL; buys: string[] = [];
  async bank() { return this.bankL; }
  async buy(_a: AgentRow, mint: string, lamports: bigint): Promise<Fill> { this.buys.push(mint); return { qty: 1000n, lamports, tx: null, route: 'fake' }; }
  async sell(): Promise<Fill> { return { qty: 1n, lamports: 1n, tx: null, route: 'fake' }; }
}
function mkAgent(db: DB): AgentRow {
  const rules = validateRules({ v: 1, universe: 'pumpfun_new', callers: [], filters: [{ metric: 'liquidity_usd', op: 'gt', value: 1000 }], sensors: [], sizing: { type: 'fixed_sol', sol: 0.1 },
    exit: { takeProfitPct: 100, stopLossPct: 30, trailingStopPct: null, maxHoldMin: null }, limits: { maxOpenPositions: 3, maxTradesPerHour: null, slippageBps: 500 } });
  const now = Date.now();
  db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, mode, strategy_text, compile_json, created_at, updated_at) VALUES ('h1', 'live', 'C', 'A', 'A', 'burn', 'test', ?, ?, ?)`).run(JSON.stringify(finalize('rules', 'test', rules, [], [])), now, now);
  return getAgent(db, 'h1')!;
}
const snap = (mint: string, dev: string): TokenSnapshot => ({ mint, symbol: mint, name: mint, description: null, launchpad: 'pump.fun', tokenProgram: null, decimals: 6, priceUsd: 0.001, createdAt: Date.now(), dev, metrics: { liquidity_usd: 5000 }, missing: {}, fetchedAt: Date.now() });

test('traders skip coins of a dev in Hive Memory (only while the update is not off)', async () => {
  for (const mode of ['off', 'admin'] as const) {
    const db = openDb(':memory:');
    updateSettings(db, { hiddenFeatures: { hiveMemory: mode } } as any, 'test');
    addMark(db, { wallet: DEV, kind: 'rug_dev', mint: MINT, symbol: 'RUG', reason: 'r', facts: {}, proofTx: 'sell', source: 'test' });
    const a = mkAgent(db);
    const market = new FakeMarket(); const trader = new FakeTrader();
    market.cands = [{ mint: 'NEW1', source: 'pumpfun_new' }, { mint: 'NEW2', source: 'pumpfun_new' }];
    market.snaps.set('NEW1', snap('NEW1', DEV)); market.snaps.set('NEW2', snap('NEW2', Keypair.generate().publicKey.toBase58()));
    await tickAgent(a, { db, market, trader, llm: noLlm, minBank: 1n });
    const d = db.prepare("SELECT action, reason, mint FROM decisions WHERE agent_id = 'h1' ORDER BY id").all() as { action: string; reason: string; mint: string }[];
    if (mode === 'off') assert.deepEqual(trader.buys, ['NEW1', 'NEW2']);
    else {
      assert.deepEqual(trader.buys, ['NEW2']);
      const s = d.find(x => x.mint === 'NEW1')!;
      assert.equal(s.action, 'skip');
      assert.match(s.reason, /^Skipped: dev in Hive Memory \(rugged \$RUG before\)/);
    }
  }
});

test('routes: 404 while off, admin-only, public when on; bad address 400', async () => {
  const db = openDb(':memory:');
  addMark(db, { wallet: DEV, kind: 'rug_dev', mint: MINT, symbol: 'RUG', reason: 'r', facts: {}, proofTx: 'sell', source: 'test' });
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  const get = (u: string, h: Record<string, string> = {}) => app.inject({ method: 'GET', url: u, headers: h });
  assert.equal((await get(`/v1/hive/${DEV}`)).statusCode, 404);
  assert.equal((await get('/v1/hive')).statusCode, 404);
  updateSettings(db, { hiddenFeatures: { hiveMemory: 'admin' } } as any, 'test');
  assert.equal((await get(`/v1/hive/${DEV}`)).statusCode, 404);
  const login = (await app.inject({ method: 'POST', url: '/v1/admin/login', payload: { password: 'pw-for-tests-123' } })).json();
  const H = { authorization: `Bearer ${login.token}` };
  assert.equal((await get(`/v1/hive/${DEV}`, H)).json().verdict, 'rug_dev');
  updateSettings(db, { hiddenFeatures: { hiveMemory: 'on' } } as any, 'test');
  const v = (await get(`/v1/hive/${DEV}`)).json();
  assert.equal(v.inMemory, true); assert.equal(v.marks[0].proofTx, 'sell'); assert.equal(v.marks[0].onchain.status, 'queued');
  assert.equal((await get('/v1/hive/notanaddress000000000000000000000000')).statusCode, 400);
  const o = (await get('/v1/hive')).json();
  assert.equal(o.stats.rugDevs, 1); assert.equal(o.rules.rugDev.id, 'rug-v1');
  assert.equal((await get('/v1/platform')).json().features.hiveMemory, true);
  await app.close();
});
