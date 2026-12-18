// Hidden update "$CHAINMIND trader": the platform's own agent (id = $CHAINMIND mint, burn, 80% profit
// share, funded by the team by hand). Switch off / admin / on, no daily prize, no fork, waits for its bank.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { openDb } from '../src/db.ts';
import type { DB, AgentRow } from '../src/db.ts';
import { buildServer } from '../src/api/server.ts';
import type { LlmClient } from '../src/ai/openrouter.ts';
import { hashPassword } from '../src/platform/auth.ts';
import { updateSettings } from '../src/platform/settings.ts';
import { finalize } from '../src/strategy/compile.ts';
import { validateRules } from '../src/strategy/rules.ts';
import { rankDaily, dailyPrizeDecision, OFFICIAL_NOT_RANKED } from '../src/platform/economics.ts';
import type { AgentPerf } from '../src/platform/economics.ts';
import { officialAddresses, OFFICIAL_STRATEGY } from '../src/services/official.ts';
import { tickAgent, canPassLater, FIRST_LOOK_RETRY_MS } from '../src/engine/runner.ts';
import * as cm from '../src/chain/program.ts';
import { config } from '../src/config.ts';

const noLlm: LlmClient = { available: () => false, complete: async () => { throw new Error('no'); } };
process.env.ADMIN_PASSWORD_HASH = hashPassword('pw-for-tests-123');
process.env.PLATFORM_KEYPAIR = '';
delete process.env.EXECUTOR_KEYPAIR;
const CA = 'A3NcMiNvYR5JUz64J1WBhLFYS59roh7cS9zhyTttpump';

function signMsg(kp: Keypair, msg: string): string {
  const pk = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  return bs58.encode(edSign(null, Buffer.from(msg), pk));
}
type App = Awaited<ReturnType<typeof buildServer>>;
async function login(app: App, kp: Keypair): Promise<string> {
  const n = await app.inject({ method: 'POST', url: '/v1/auth/nonce', payload: { wallet: kp.publicKey.toBase58() } });
  const r = await app.inject({ method: 'POST', url: '/v1/auth/siws', payload: { wallet: kp.publicKey.toBase58(), message: n.json().message, signature: signMsg(kp, n.json().message) } });
  return r.json().token;
}
async function adminLogin(app: App): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/v1/admin/login', payload: { password: 'pw-for-tests-123' } });
  return r.json().token;
}
const H = (t: string, admin?: string) => ({ authorization: `Bearer ${t}`, ...(admin ? { 'x-admin-token': admin } : {}) });
const RULES = validateRules({ v: 1, universe: 'pumpfun_new', callers: [], filters: [], sensors: [], sizing: { type: 'pct_bank', pct: 10 },
  exit: { takeProfitPct: 20, stopLossPct: 12, trailingStopPct: null, maxHoldMin: 180 }, limits: { maxOpenPositions: 3, maxTradesPerHour: null, slippageBps: 1000 } });

function officialRow(db: DB) {
  const now = Date.now();
  const ad = officialAddresses(CA);
  db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, mode, strategy_text, compile_json, mint, agent_pda, vault, inbox, reward, platform_fee_bps, profit_bps, reward_bps, official, hidden, created_at, launched_at, updated_at)
    VALUES ('off1', 'live', '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', 'Chainmind Trader', 'CHAINMIND', 'burn', ?, ?, ?, ?, ?, ?, ?, 0, 8000, 0, 1, 1, ?, ?, ?)`)
    .run(OFFICIAL_STRATEGY, JSON.stringify(finalize('rules', 't', RULES, [], [])), CA, ad.agent, ad.bank, ad.depositAddress, ad.buybackPool, now, now, now);
}

test('$CHAINMIND trader: addresses are PDAs of the $CHAINMIND mint', () => {
  const a = officialAddresses(CA);
  const p = cm.agentPdas(new PublicKey(config.programId), new PublicKey(CA));
  assert.equal(a.agent, p.agent.toBase58());
  assert.equal(a.depositAddress, p.inbox.toBase58());
  assert.equal(a.bank, p.vault.toBase58());
  assert.equal(a.buybackPool, p.reward.toBase58());
  assert.notEqual(a.depositAddress, a.bank);
});

test('$CHAINMIND trader: off / admin / on, page, lists, leaderboard without the prize, no fork', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  updateSettings(db, { platformTokenCa: CA }, 'test');
  officialRow(db);
  const user = await login(app, Keypair.generate());
  const admin = await adminLogin(app);
  const get = (url: string, h?: Record<string, string>) => app.inject({ method: 'GET', url, headers: h });

  // off: nobody sees it, not even the admin
  assert.equal((await get('/v1/agents/off1', H(user, admin))).statusCode, 404);
  assert.equal((await get(`/v1/agents/${CA}`, H(user, admin))).statusCode, 404);
  assert.equal((await get('/v1/platform', H(admin))).json().chainmindTrader, undefined);
  assert.equal((await get('/v1/platform', H(admin))).json().features.chainmindTrader, false);
  assert.ok(!(await get('/v1/agents')).json().agents.some((x: { id: string }) => x.id === 'off1'));
  assert.ok(!(await get('/docs/json', H(admin))).json().paths['/v1/admin/chainmind-trader'], 'not in OpenAPI while off');
  assert.ok(!(await get('/v1/docs')).json().pages.some((p: { slug: string }) => p.slug === 'chainmind-trader'));

  // admin: page + platform info for an admin session only, still off the public lists
  updateSettings(db, { hiddenFeatures: { chainmindTrader: 'admin' } }, 'test');
  assert.equal((await get('/v1/agents/off1', H(user))).statusCode, 404);
  const ag = (await get('/v1/agents/off1', H(user, admin))).json();
  assert.equal(ag.official.kind, 'chainmind-trader');
  assert.equal(ag.official.depositAddress, officialAddresses(CA).depositAddress);
  assert.equal(ag.official.profitBurnBps, 8000);
  assert.equal(ag.official.dailyPrize, false);
  assert.equal(ag.fork, undefined, 'the official trader is not forkable');
  assert.equal((await get('/v1/agents/off1/decisions', H(user, admin))).statusCode, 200);
  assert.equal((await get('/v1/agents/off1/economy', H(user, admin))).statusCode, 200);
  assert.equal((await get('/v1/agents/off1/economy', H(user))).statusCode, 404);
  // trades feed (for posting each trade): buy, sell with PnL, buyback, burn
  db.prepare("INSERT INTO decisions (agent_id, ts, action, mint, symbol, reason, details_json, tx) VALUES ('off1', 1000, 'buy', 'Mx', 'XX', 'ok', ?, 'sigb')").run(JSON.stringify({ lamports: '100000000' }));
  db.prepare("INSERT INTO decisions (agent_id, ts, action, mint, symbol, reason, details_json, tx) VALUES ('off1', 2000, 'sell', 'Mx', 'XX', 'Take profit', ?, 'sigs')").run(JSON.stringify({ out: '120000000', cost: '100000000' }));
  db.prepare("INSERT INTO decisions (agent_id, ts, action, mint, symbol, reason, details_json) VALUES ('off1', 2500, 'skip', 'My', 'YY', 'no', '{}')").run();
  db.prepare("INSERT INTO economy_events (agent_id, ts, kind, lamports, tokens, tx, note) VALUES ('off1', 3000, 'burn', 0, '5000000', 'sigburn', 'burned')").run();
  assert.equal((await get('/v1/agents/off1/trades', H(user))).statusCode, 404);
  const tr = (await get('/v1/agents/off1/trades', H(user, admin))).json();
  assert.deepEqual(tr.items.map((i: { type: string }) => i.type), ['burn', 'sell', 'buy']);
  const sell = tr.items[1];
  assert.equal(sell.sol, 0.12); assert.equal(sell.pnlSol, 0.02); assert.equal(sell.pnlPct, 20); assert.equal(sell.tx, 'sigs'); assert.equal(sell.token.ticker, 'XX');
  assert.equal(tr.items[0].tokens, 5);
  assert.equal(tr.agent.page, 'https://app.usechainmind.xyz/trader');
  assert.deepEqual((await get(`/v1/agents/off1/trades?after=${sell.id}`, H(user, admin))).json().items.map((i: { type: string }) => i.type), ['burn']);
  const p = (await get('/v1/platform', H(user, admin))).json();
  assert.equal(p.chainmindTrader.id, 'off1');
  assert.equal(p.chainmindTrader.depositAddress, officialAddresses(CA).depositAddress);
  assert.ok(!(await get('/v1/agents')).json().agents.some((x: { id: string }) => x.id === 'off1'));
  assert.ok((await get('/v1/docs', H(admin))).json().pages.some((x: { slug: string }) => x.slug === 'chainmind-trader'));

  // on: everyone, lists and leaderboard (listed, never ranked)
  updateSettings(db, { hiddenFeatures: { chainmindTrader: 'on', forkRoyalties: 'on' } }, 'test');
  assert.equal((await get('/v1/agents/off1')).statusCode, 200);
  assert.ok((await get('/v1/agents')).json().agents.some((x: { id: string }) => x.id === 'off1'));
  const day = (await get('/v1/leaderboard?tab=day')).json();
  const row = day.rows.find((r: { id: string }) => r.id === 'off1');
  assert.equal(row.official, true);
  assert.equal(row.rank, null);
  assert.equal(row.reason, OFFICIAL_NOT_RANKED);
  const fork = await app.inject({ method: 'POST', url: '/v1/agents/off1/fork', headers: H(user), payload: { name: 'F', ticker: 'F', mode: 'burn' } });
  assert.equal(fork.statusCode, 400, fork.body);
  // back to admin: hidden again from the lists
  updateSettings(db, { hiddenFeatures: { chainmindTrader: 'admin' } }, 'test');
  assert.equal((db.prepare("SELECT hidden FROM agents WHERE id = 'off1'").get() as { hidden: number }).hidden, 1);

  // dry run: the owner's strategy through the same parser as every agent
  const dry = await app.inject({ method: 'POST', url: '/v1/admin/chainmind-trader', headers: H(admin), payload: { dryRun: true } });
  assert.equal(dry.statusCode, 200, dry.body);
  const d = dry.json();
  assert.equal(d.addresses.depositAddress, officialAddresses(CA).depositAddress);
  assert.equal(d.rules.universe, 'pumpfun_new');
  assert.equal(d.rules.exit.takeProfitPct, 20);
  assert.equal(d.rules.exit.stopLossPct, 12);
  assert.deepEqual(d.rules.sizing, { type: 'pct_bank', pct: 10 });
  for (const m of ['bundle_pct', 'top10_pct', 'dev_hold_pct', 'insider_pct', 'mint_authority_disabled', 'freeze_authority_disabled']) assert.ok(d.rules.filters.some((f: { metric: string }) => f.metric === m), m);
  await app.close();
});

test('a brand-new coin far below a holders rule gets one more look after 5 minutes, then is dropped', () => {
  const rules = validateRules({ ...RULES, filters: [{ metric: 'token_age_min', op: 'lt', value: 60 }, { metric: 'holders', op: 'gte', value: 25 }] });
  const low = [{ metric: 'holders', value: 3, ok: false }];
  assert.equal(canPassLater(rules, low, true), FIRST_LOOK_RETRY_MS);
  assert.equal(canPassLater(rules, low, false), null, 'still far below on the second look: dropped');
  assert.equal(canPassLater(rules, [{ metric: 'holders', value: 10, ok: false }], false), 120_000, 'near the threshold: keeps looking');
  const short = validateRules({ ...RULES, filters: [{ metric: 'token_age_min', op: 'lt', value: 8 }, { metric: 'holders', op: 'gte', value: 25 }] });
  assert.equal(canPassLater(short, low, true), null, 'age window too short for a second look');
});

test('$CHAINMIND trader never wins the daily prize', () => {
  const lb = { minBankLamports: 0, minTradesDay: 0, newAgentHours: 24 };
  const perf = (id: string, eq: bigint, official = false): AgentPerf => ({ id, name: id, ticker: id, mint: `M${id}`, createdAt: 1, launchedAt: 1, equityNow: eq, equityStart: 100n, depositsInPeriod: 0n, depositsTotal: 100n, bank: eq, tradesInPeriod: 5, official });
  const ranked = rankDaily([perf('off', 1000n, true), perf('a', 150n)], lb);
  assert.equal(ranked.find(r => r.id === 'off')!.rank, null);
  assert.equal(dailyPrizeDecision(ranked, 10_000_000n).winner?.id, 'a');
});

test('$CHAINMIND trader waits for its bank at its own threshold and does not fall over', async () => {
  const db = openDb(':memory:');
  officialRow(db);
  updateSettings(db, { chainmindTrader: { minBankLamports: 100_000_000 } }, 'test');
  const a = db.prepare("SELECT * FROM agents WHERE id = 'off1'").get() as unknown as AgentRow;
  let marketCalls = 0;
  const trader = { mode: 'live' as const, bank: async () => 50_000_000n, buy: async () => { throw new Error('must not buy'); }, sell: async () => { throw new Error('no'); } };
  const market = { candidates: async () => { marketCalls++; return []; } } as never;
  await tickAgent(a, { db, market, trader: trader as never, llm: noLlm });
  await tickAgent(a, { db, market, trader: trader as never, llm: noLlm });
  assert.equal(marketCalls, 0);
  assert.equal((db.prepare("SELECT run_state FROM agents WHERE id = 'off1'").get() as { run_state: string }).run_state, 'waiting_funds');
  const waits = db.prepare("SELECT reason FROM decisions WHERE agent_id = 'off1' AND action = 'wait'").all() as { reason: string }[];
  assert.equal(waits.length, 1, 'one wait line, not one per tick');
  assert.match(waits[0].reason, /below 0\.1000 SOL: waiting for \$CHAINMIND creator fees/);
  // bank reaches the threshold: it starts looking for coins
  const rich = { ...trader, bank: async () => 120_000_000n };
  await tickAgent(a, { db, market, trader: rich as never, llm: noLlm });
  assert.equal(marketCalls, 1);
  assert.equal((db.prepare("SELECT run_state FROM agents WHERE id = 'off1'").get() as { run_state: string }).run_state, 'running');
});
