// Chainmind 6: AI client (proxy / Anthropic, breaker, limits, cost), shared X feed (batching, cache,
// calls count, linked wallets), own launch analysis (bundle / snipers / insiders) without Solana Tracker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AiClient, ROLE_PARSE, ROLE_SENSOR, costUsd } from '../src/ai/client.ts';
import { compileStrategy } from '../src/strategy/compile.ts';
import { XData } from '../src/data/twitter.ts';
import { analyzeLaunch, curveOf, clearLaunchCache } from '../src/data/launch.ts';
import type { ParsedTx } from '../src/data/launch.ts';
import { openDb } from '../src/db.ts';

const json = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('AI proxy: role -> model, OpenAI shape, json mode, tokens counted, no secrets in body', async () => {
  const seen: { url: string; body: any; auth: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).authorization });
    return json(200, { choices: [{ message: { content: '{"answer":"yes"}' } }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } });
  }) as typeof fetch;
  const c = new AiClient({ provider: 'proxy', keys: { proxyKey: 'k1', proxyBase: 'https://proxy.example/v1/' }, fetchImpl: f });
  assert.equal(await c.complete(ROLE_SENSOR, [{ role: 'system', content: 'S' }, { role: 'user', content: 'Q' }], { json: true, maxTokens: 50 }), '{"answer":"yes"}');
  assert.equal(seen[0].url, 'https://proxy.example/v1/chat/completions');
  assert.equal(seen[0].auth, 'Bearer k1');
  assert.equal(seen[0].body.model, 'deepseek-v4.1-flash-1214');
  assert.deepEqual(seen[0].body.response_format, { type: 'json_object' });
  assert.equal(JSON.stringify(seen[0].body).includes('k1'), false);
  await c.complete(ROLE_PARSE, [{ role: 'user', content: 'x' }]);
  assert.equal(seen[1].body.model, 'gpt-6.2-sol');
  assert.equal(c.usage.calls, 2);
  assert.equal(c.usage.inputTokens, 200);
});

test('AI: no credits -> down, deterministic parser used, probe after 30 min brings it back; provider switch', async () => {
  let now = 1_000_000; let credits = false; let calls = 0;
  const f = (async (url: string) => {
    calls++;
    if (url.includes('anthropic.com')) {
      if (!credits) return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } });
      return json(200, { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 100 } });
    }
    return json(502, 'bad gateway');
  }) as typeof fetch;
  const c = new AiClient({ provider: 'anthropic', keys: { anthropic: 'a', proxyKey: 'p', proxyBase: 'https://proxy.example/v1' }, fetchImpl: f, now: () => now });
  const comp = await compileStrategy('snipe new pump.fun coins, top 10 below 30%', { llm: c, sources: { jupiter: true, helius: true, solana_tracker: false, twitter: false, ai: true } });
  assert.equal(comp.engine, 'rules');
  assert.equal(c.state, 'no_credits');
  assert.equal(c.available(), true); // AI blocks stay in strategies; runtime answers "unavailable"
  const before = calls;
  await assert.rejects(c.complete(ROLE_SENSOR, [{ role: 'user', content: 'x' }]), /ai_no_credits/);
  assert.equal(calls, before, 'no request while the breaker is open');
  credits = true; now += 31 * 60_000;
  await c.tick();
  assert.equal(c.state, 'ok');
  assert.ok(Math.abs(c.usage.costUsd - costUsd('claude-haiku-5-5', { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 })) < 1e-9);
  // switch to the proxy: 3 failures in a row => down (5 min probe), never throws into callers unhandled
  c.configure({ provider: 'proxy' });
  assert.equal(c.models.parse, 'gpt-6.2-sol');
  for (let i = 0; i < 3; i++) await assert.rejects(c.complete(ROLE_SENSOR, [{ role: 'user', content: 'x' }]));
  assert.equal(c.state, 'down');
  assert.equal(c.nextProbeAt - now, 5 * 60_000);
});

test('AI limits: calls per hour and daily USD budget', async () => {
  const f = (async () => json(200, { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1_000_000, output_tokens: 0 } })) as typeof fetch;
  const c = new AiClient({ provider: 'anthropic', keys: { anthropic: 'a' }, fetchImpl: f });
  c.configure({ maxCallsPerHour: 100, dailyBudgetUsd: 3 });
  await c.complete('claude-sonnet-5-5', [{ role: 'user', content: 'x' }]); // $2
  await c.complete('claude-sonnet-5-5', [{ role: 'user', content: 'x' }]); // $4 >= 3
  await assert.rejects(c.complete('claude-sonnet-5-5', [{ role: 'user', content: 'x' }]), /ai_daily_budget/);
  const c2 = new AiClient({ provider: 'anthropic', keys: { anthropic: 'a' }, fetchImpl: f });
  c2.configure({ maxCallsPerHour: 1, dailyBudgetUsd: 0 });
  await c2.complete('claude-haiku-5-5', [{ role: 'user', content: 'x' }]);
  await assert.rejects(c2.complete('claude-haiku-5-5', [{ role: 'user', content: 'x' }]), /ai_rate_limited/);
});

const MINT = 'So11111111111111111111111111111111111111112';
const MINT2 = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
const W1 = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

test('X feed: all agents share one batched poll per interval, tweets of wallets vs mints, calls count, cache', async () => {
  let now = 10_000_000; const reqs: string[] = [];
  const handles = Array.from({ length: 14 }, (_, i) => `caller${i}`);
  const f = (async (url: string) => {
    reqs.push(url);
    if (url.includes('/user/info')) return json(200, { data: { userName: 'caller0', createdAt: '2020-01-01T00:00:00Z', followers: 1234, description: `my wallet ${W1}` } });
    const q = decodeURIComponent(url);
    const tweets = q.includes('from:caller0 ') || q.includes('(from:caller0 ') ? [
      { id: '1', text: `aping ${MINT} now`, createdAt: new Date(now - 60_000).toISOString(), author: { userName: 'caller0' } },
      { id: '2', text: 'chart looks good https://t.co/x', entities: { urls: [{ expanded_url: `https://pump.fun/coin/${MINT2}` }] }, createdAt: new Date(now - 30_000).toISOString(), author: { userName: 'caller0' } },
      { id: '3', text: `same here ${MINT}`, createdAt: new Date(now - 20_000).toISOString(), author: { userName: 'caller1' } },
      { id: '4', text: `send to ${W1}`, createdAt: new Date(now - 10_000).toISOString(), author: { userName: 'caller0' } },
    ] : [];
    return json(200, { tweets, has_next_page: false });
  }) as typeof fetch;
  const db = openDb(':memory:');
  const x = new XData({ key: 'k', fetchImpl: f, now: () => now, db, pollSeconds: () => 60,
    classify: async a => Object.fromEntries(a.map(s => [s, s === W1 ? 'wallet' : 'mint'] as const)),
    fundedBy: async w => (w === W1 ? { funder: 'FunderWa11et1111111111111111111111111111111', type: null } : null) });
  for (const h of handles) x.wanted.set(h, now);
  const t0 = await x.recentTweets('caller0', now - 3_600_000);
  assert.ok(!('noData' in t0));
  const searches = reqs.filter(r => r.includes('advanced_search'));
  assert.equal(searches.length, 2, '14 handles => 2 batched requests (12 per request)');
  assert.ok(decodeURIComponent(searches[0]).includes(' OR '));
  // mints from text and from expanded links, wallet-only tweet dropped
  assert.deepEqual((t0 as any[]).map(t => t.mints), [[MINT], [MINT2]]);
  // 20 more agents read inside the interval: no new requests
  for (let i = 0; i < 20; i++) await x.recentTweets(handles[i % 14], now - 3_600_000);
  assert.equal(reqs.filter(r => r.includes('advanced_search')).length, 2);
  assert.equal(x.callsCount(MINT, ['caller0', 'caller1', 'caller5']), 2);
  // profile: age/followers + linked wallets (bio + tweets + one funding hop), cached in the DB across instances
  const acc = await x.account('caller0');
  assert.ok(!('noData' in acc));
  assert.equal((acc as any).followers, 1234);
  assert.deepEqual((acc as any).wallets.sort(), [W1, 'FunderWa11et1111111111111111111111111111111'].sort());
  const x2 = new XData({ key: 'k', fetchImpl: f, now: () => now, db });
  const before = reqs.length;
  const acc2 = await x2.account('CALLER0');
  assert.equal(reqs.length, before, 'profile served from DB cache after restart');
  assert.equal((acc2 as any).followers, 1234);
  // next interval: since_time overlaps the previous poll by 1 minute
  now += 61_000;
  await x.recentTweets('caller0', now - 3_600_000);
  assert.equal(reqs.filter(r => r.includes('advanced_search')).length, 4);
});

test('X without key: honest no data', async () => {
  const x = new XData({ key: '' });
  assert.deepEqual(await x.recentTweets('a', 0), { noData: 'X data source not configured' });
});

test('launch analysis: bundle (launch slot), snipers (next slots), insiders (shared funder / dev funder)', async () => {
  clearLaunchCache();
  const mint = '2n88o8Wzzw3csDAxvm7vAu2e2dANoAAyUeZZoiLepump';
  const curve = curveOf(mint);
  const dev = 'Dev1111111111111111111111111111111111111111';
  const buy = (sig: string, slot: number, who: string, amt: number, payer = who): ParsedTx => ({ signature: sig, slot, feePayer: payer, tokenTransfers: [{ mint, fromUserAccount: curve, toUserAccount: who, tokenAmount: amt }] });
  const txs: ParsedTx[] = [
    buy('c', 100, dev, 50_000_000),           // create + dev buy: 5%
    buy('b1', 100, 'B1', 30_000_000),         // bundle 3%
    buy('b2', 100, 'B2', 20_000_000),         // bundle 2%
    buy('s1', 103, 'S1', 40_000_000),         // sniper 4%
    { signature: 's1sell', slot: 105, feePayer: 'S1', tokenTransfers: [{ mint, fromUserAccount: 'S1', toUserAccount: curve, tokenAmount: 10_000_000 }] },
    buy('late', 140, 'L1', 99_000_000),       // outside the window (not fetched)
  ];
  const sigs = txs.map(t => ({ signature: t.signature, slot: t.slot, err: null })).reverse();
  let fundedCalls = 0;
  const deps = {
    rpc: async <T>() => sigs as T,
    parseTxs: async (s: string[]) => txs.filter(t => s.includes(t.signature)),
    fundedBy: async (w: string) => { fundedCalls++; return ({ B1: { funder: 'F', type: null }, B2: { funder: 'F', type: null }, S1: { funder: 'Binance', type: 'exchange' }, [dev]: { funder: 'DevFunder', type: null } } as Record<string, { funder: string; type: string | null }>)[w] ?? null; },
  };
  const r = await analyzeLaunch(deps, mint, 1_000_000_000, true);
  assert.ok(r);
  assert.equal(r!.dev, dev);
  assert.equal(r!.bundle_pct, 5);
  assert.equal(r!.sniper_pct, 3);           // 4% bought - 1% sold
  assert.equal(r!.early_buyers_pct, 5);     // launch slot + 1, dev excluded
  assert.equal(r!.insider_pct, 5);          // B1 + B2 share funder F; S1 funded by an exchange
  assert.deepEqual(r!.insiders.sort(), ['B1', 'B2']);
  const n = fundedCalls;
  await analyzeLaunch(deps, mint, 1_000_000_000, true);
  assert.equal(fundedCalls, n, 'launch facts cached');
  // too much history => null (no guessing)
  clearLaunchCache();
  const full = Array.from({ length: 1000 }, (_, i) => ({ signature: `x${i}`, slot: 1000 - i, err: null }));
  assert.equal(await analyzeLaunch({ ...deps, rpc: async <T>() => full as T }, mint, 1e9, false), null);
});
