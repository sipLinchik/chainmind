// Helius quota incident (2026-12-17): RPC chain with failover (free endpoints first, Helius last),
// Helius daily credit budget with alerts, launch facts / funders cached forever in the DB, and the
// engine asking for on-chain data only for coins that passed the cheap rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RpcChain } from '../src/chain/rpc.ts';
import { initHeliusBudget, setHeliusBudget, heliusBudgetStatus, flushHelius, _resetHeliusBudget, heliusAllowed } from '../src/data/heliusBudget.ts';
import { openDb } from '../src/db.ts';
import type { DB, AgentRow } from '../src/db.ts';
import { analyzeLaunch, clearLaunchCache, curveOf, setLaunchDb } from '../src/data/launch.ts';
import type { ParsedTx } from '../src/data/launch.ts';
import { txFromRpc, fundedByRpc } from '../src/data/helius.ts';
import { tickAgent } from '../src/engine/runner.ts';
import type { Market } from '../src/data/market.ts';
import type { Trader, Fill } from '../src/engine/trader.ts';
import { finalize } from '../src/strategy/compile.ts';
import { validateRules } from '../src/strategy/rules.ts';
import type { TokenSnapshot } from '../src/data/types.ts';

type Handler = (body: any) => { status: number; body: unknown; headers?: Record<string, string> };
async function server(h: Handler) {
  const hits: string[] = [];
  const s = createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      hits.push(body.method);
      const r = h(body);
      res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) });
      res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
    });
  });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, hits, close: () => s.close() };
}
const ok = (result: unknown) => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result } });

test('rpc chain: quota 429 ("max usage") on the first endpoint fails over and cools it for 15 min; 403 skips without cooldown', async () => {
  const db = openDb(':memory:'); _resetHeliusBudget(); initHeliusBudget(db, { dailyCredits: 1000, alertPct: 80 });
  const a = await server(() => ({ status: 429, body: '{"jsonrpc":"2.0","error":{"code":-32429,"message":"max usage reached"}}' }));
  const b = await server(b => (b.method === 'getProgramAccounts' ? { status: 403, body: 'forbidden' } : ok(42)));
  const c = await server(() => ok(7));
  try {
    const chain = new RpcChain('t', [a.url, b.url, c.url]);
    chain.waitMaxMs = 500;
    assert.equal(await chain.call('getSlot', []), 42);
    const st = chain.status();
    assert.equal(st.endpoints[0].reason, 'quota');
    assert.ok(st.endpoints[0].coolingSec > 800, 'quota cooldown ~15 min');
    // the cooled endpoint is not asked again
    assert.equal(await chain.call('getBlockHeight', []), 42);
    assert.equal(a.hits.length, 1);
    // method closed at b (403): goes to c, b stays usable for other methods
    assert.equal(await chain.call('getProgramAccounts', ['x']), 7);
    assert.equal(chain.status().endpoints[1].coolingSec, 0);
    // read cache: same balance request twice = one upstream call; sending a tx drops it
    const before = b.hits.length;
    await chain.call('getBalance', ['W']); await chain.call('getBalance', ['W']);
    assert.equal(b.hits.length, before + 1);
    await chain.call('sendTransaction', ['tx']);
    await chain.call('getBalance', ['W']);
    assert.equal(b.hits.filter(m => m === 'getBalance').length, 2);
  } finally { a.close(); b.close(); c.close(); }
});

test('helius budget: Helius is the last endpoint, counted in credits per method, skipped over budget, alerts at 80% and 100%', async () => {
  const db = openDb(':memory:'); _resetHeliusBudget(); initHeliusBudget(db, { dailyCredits: 25, alertPct: 80 });
  const free = await server(() => ({ status: 500, body: 'down' }));
  const hel = await server(b => ok(b.method));
  try {
    const chain = new RpcChain('t', [free.url, `${hel.url}/helius`]);
    chain.waitMaxMs = 300;
    assert.equal(await chain.call('getSignaturesForAddress', ['m']), 'getSignaturesForAddress'); // 10 credits
    chain._reset();
    assert.equal(await chain.call('getSignaturesForAddress', ['m2']), 'getSignaturesForAddress'); // 20
    chain._reset();
    let st = heliusBudgetStatus(db);
    assert.equal(st.credits, 20);
    assert.ok(db.prepare("SELECT 1 FROM alerts WHERE key LIKE 'helius_budget_80_%'").get(), '80% alert recorded');
    // next 10-credit call would exceed 25: Helius skipped, honest error instead of a call
    assert.equal(heliusAllowed('getSignaturesForAddress'), false);
    await assert.rejects(chain.call('getSignaturesForAddress', ['m3']));
    assert.equal(hel.hits.length, 2);
    // cheap 1-credit calls still fit until the budget is used up
    chain._reset();
    for (let i = 0; i < 5; i++) { await chain.call('getBalance', [`w${i}`]); chain._reset(); }
    st = heliusBudgetStatus(db);
    assert.equal(st.credits, 25);
    assert.equal(st.exhausted, true);
    assert.ok(db.prepare("SELECT 1 FROM alerts WHERE key LIKE 'helius_budget_100_%'").get(), '100% alert recorded');
    const rows = st.byMethod as { method: string; credits: number }[];
    assert.equal(rows.find(r => r.method === 'getSignaturesForAddress')!.credits, 20);
    // a restart keeps today's spend
    flushHelius(db); _resetHeliusBudget(); initHeliusBudget(db);
    assert.equal(heliusBudgetStatus(db).credits, 25);
    setHeliusBudget({ dailyCredits: 0 });
    assert.equal(heliusAllowed('getBalance'), false, '0 = Helius off');
  } finally { free.close(); hel.close(); setHeliusBudget({ dailyCredits: 30_000 }); }
});

test('launch facts: stored forever in the DB once final; transient failures and open snipe windows are not', async () => {
  const db = openDb(':memory:'); setLaunchDb(db);
  const mint = 'So11111111111111111111111111111111111111112';
  const curve = curveOf(mint);
  const old = Math.floor(Date.now() / 1000) - 3600;
  const txs: ParsedTx[] = [
    { signature: 'c', slot: 100, feePayer: 'DEV', isCreate: true, tokenTransfers: [{ mint, fromUserAccount: curve, toUserAccount: 'DEV', tokenAmount: 10_000_000 }] },
    { signature: 'b', slot: 100, feePayer: 'B', tokenTransfers: [{ mint, fromUserAccount: curve, toUserAccount: 'B', tokenAmount: 50_000_000 }] },
  ];
  let calls = 0;
  const sigs = (t: number) => txs.map(x => ({ signature: x.signature, slot: x.slot, err: null, blockTime: t }));
  const deps = (t: number, parse = true) => ({
    rpc: async <T>() => { calls++; return sigs(t) as T; },
    parseTxs: async () => (parse ? txs : null),
    fundedBy: async () => null,
  });
  // transient: parser unavailable => null, not stored
  assert.equal(await analyzeLaunch(deps(old, false), mint, 1e9, false), null);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM launch_facts').get() as { n: number }).n, 0);
  clearLaunchCache();
  // fresh coin (window may still be open): computed, kept in memory only
  const fresh = await analyzeLaunch(deps(Math.floor(Date.now() / 1000)), mint, 1e9, false);
  assert.equal(fresh!.bundle_pct, 5);
  assert.equal(fresh!.dev, 'DEV');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM launch_facts').get() as { n: number }).n, 0);
  clearLaunchCache();
  // final: stored; after a "restart" (memory cleared) no RPC call at all
  await analyzeLaunch(deps(old), mint, 1e9, false);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM launch_facts').get() as { n: number }).n, 1);
  clearLaunchCache();
  const n = calls;
  const again = await analyzeLaunch(deps(old), mint, 1e9, false);
  assert.equal(calls, n, 'served from the DB');
  assert.equal(again!.bundle_pct, 5);
  setLaunchDb(null);
});

test('free parsers: getTransaction balance deltas give Enhanced-like transfers; funded-by from the first tx of a short history', async () => {
  const curve = 'CURVE';
  const t = txFromRpc('s', {
    slot: 5,
    transaction: { message: { accountKeys: [{ pubkey: 'DEV' }], instructions: [] } },
    meta: { err: null,
      preTokenBalances: [],
      postTokenBalances: [{ mint: 'M', owner: curve, uiTokenAmount: { amount: '990000000000000', decimals: 6 } }, { mint: 'M', owner: 'DEV', uiTokenAmount: { amount: '10000000000000', decimals: 6 } }] },
  }, curve);
  assert.equal(t.feePayer, 'DEV');
  assert.equal(t.isCreate, true);
  assert.deepEqual(t.tokenTransfers, [{ mint: 'M', fromUserAccount: curve, toUserAccount: 'DEV', tokenAmount: 10_000_000 }]);
  const call = async <T>(m: string): Promise<T> => (m === 'getSignaturesForAddress'
    ? [{ signature: 'new', err: null }, { signature: 'first', err: null }]
    : { slot: 1, transaction: { message: { accountKeys: [], instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source: 'FUNDER', destination: 'W', lamports: 1 } } }] } }, meta: { err: null } }) as T;
  assert.deepEqual(await fundedByRpc('W', call), { funder: 'FUNDER', type: null });
  const long = async <T>(): Promise<T> => Array.from({ length: 1000 }, (_, i) => ({ signature: `s${i}`, err: null })) as T;
  assert.equal(await fundedByRpc('W', long), undefined, 'long history: unknown, not guessed');
});

test('engine: on-chain metrics are fetched only for coins that passed the cheap rules', async () => {
  const db: DB = openDb(':memory:');
  const rules = validateRules({ v: 1, universe: 'pumpfun_new', callers: [], filters: [{ metric: 'bundle_pct', op: 'lt', value: 20 }, { metric: 'liquidity_usd', op: 'gt', value: 5000 }],
    sensors: [], sizing: { type: 'fixed_sol', sol: 0.1 }, exit: { takeProfitPct: 100, stopLossPct: 30, trailingStopPct: null, maxHoldMin: null },
    limits: { maxOpenPositions: 2, maxTradesPerHour: null, slippageBps: 500 } });
  const comp = finalize('rules', 'test', rules, [], []);
  db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, mode, strategy_text, compile_json, created_at, updated_at) VALUES ('ag1', 'live', 'C', 'A', 'A', 'burn', 'test', ?, 1, 1)`).run(JSON.stringify(comp));
  const agent = db.prepare("SELECT * FROM agents WHERE id = 'ag1'").get() as unknown as AgentRow;
  const asked: { mint: string; needed: string[] }[] = [];
  const liq: Record<string, number> = { POOR: 100, RICH: 9000 };
  const market: Market = {
    async candidates() { return [{ mint: 'POOR', source: 'pumpfun_new' }, { mint: 'RICH', source: 'pumpfun_new' }]; },
    async snapshot(mint, needed) {
      asked.push({ mint, needed: [...needed].sort() });
      const metrics: Record<string, number | null> = { liquidity_usd: liq[mint], token_age_min: 600 };
      if (needed.has('bundle_pct')) metrics.bundle_pct = 3;
      return { mint, symbol: mint, name: mint, description: null, launchpad: 'pump.fun', tokenProgram: null, decimals: 6, priceUsd: 0.001, createdAt: Date.now() - 36e6, dev: null, metrics, missing: {}, fetchedAt: Date.now() } as TokenSnapshot;
    },
    async pricesUsd() { return {}; }, async solUsd() { return 50; },
  };
  const buys: string[] = [];
  const trader: Trader = { mode: 'paper', async bank() { return 10n ** 9n; },
    async buy(_a, mint, lamports): Promise<Fill> { buys.push(mint); return { qty: 1000n, lamports, tx: null, route: 'fake' }; },
    async sell(): Promise<Fill> { throw new Error('no'); } };
  await tickAgent(agent, { db, market, trader, llm: { available: () => false, complete: async () => { throw new Error('no'); } }, minBank: 1n });
  assert.deepEqual(asked.filter(a => a.mint === 'POOR').map(a => a.needed), [['liquidity_usd']], 'failed the cheap rule: no launch analysis');
  assert.deepEqual(asked.filter(a => a.mint === 'RICH').map(a => a.needed), [['liquidity_usd'], ['bundle_pct', 'liquidity_usd']]);
  assert.deepEqual(buys, ['RICH']);
  const skip = db.prepare("SELECT reason FROM decisions WHERE agent_id = 'ag1' AND mint = 'POOR'").get() as { reason: string };
  assert.match(skip.reason, /Liquidity/);
});
