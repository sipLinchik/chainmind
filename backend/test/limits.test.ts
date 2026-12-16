// External API limits: priority pacer, fail-fast for low lanes, 429 backoff, batching of prices /
// token lookups across agents, retries with backoff, watchdog health view.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Limiter, withRetry, Batcher } from '../src/data/limiter.ts';

test('limiter: trades and exits go before queued feed scans; rate is respected', async () => {
  const l = new Limiter('t', 20, 1); // 20 rps, no burst
  const order: string[] = [];
  const t0 = Date.now();
  const all = [
    ...Array.from({ length: 4 }, (_, i) => l.acquire('entry').then(() => order.push('entry' + i))),
    l.acquire('background').then(() => order.push('bg')),
    l.acquire('exit').then(() => order.push('exit')),
    l.acquire('trade').then(() => order.push('trade')),
  ];
  await Promise.all(all);
  const ms = Date.now() - t0;
  // first token was free (entry0); after that the higher lanes jump the queue
  assert.deepEqual(order.slice(0, 3), ['entry0', 'trade', 'exit']);
  assert.equal(order.at(-1), 'bg');
  assert.ok(ms >= 6 * 50 - 30, `7 requests at 20 rps take >= ~300 ms, took ${ms}`);
  assert.equal(l.stats().sent, 7);
});

test('limiter: a low lane fails fast when the queue is long, a trade still waits', async () => {
  const l = new Limiter('busyprov', 1, 1);
  void l.acquire('entry');
  const waiting = Array.from({ length: 9 }, () => l.acquire('trade').catch(() => null));
  await assert.rejects(l.acquire('background'), /busyprov_busy/); // 9 s ahead > 8 s budget
  assert.equal(l.stats().rejectedBusy, 1);
  assert.equal(l.stats().queued.trade, 9);
  void waiting;
});

test('limiter: pause() after a 429 holds every lane until the window resets', async () => {
  const l = new Limiter('p', 100, 5);
  l.pause(150);
  const t0 = Date.now();
  await l.acquire('trade');
  assert.ok(Date.now() - t0 >= 140, 'waited for the pause');
  assert.equal(l.stats().throttled, 1);
});

test('withRetry: retries transient errors with backoff, never retries a final error', async () => {
  let n = 0;
  assert.equal(await withRetry(async () => { if (++n < 3) throw new Error('helius 429 getSlot'); return 'ok'; }, { baseMs: 5 }), 'ok');
  assert.equal(n, 3);
  let m = 0;
  await assert.rejects(withRetry(async () => { m++; throw new Error('getAccountInfo: invalid param'); }, { baseMs: 5 }), /invalid param/);
  assert.equal(m, 1);
});

test('batcher: 30 agents asking prices of overlapping mints = one request', async () => {
  const calls: string[][] = [];
  const b = new Batcher<number>(async keys => { calls.push(keys); return new Map(keys.map(k => [k, k.length])); }, 50, 20);
  const res = await Promise.all(Array.from({ length: 30 }, (_, i) => b.get('mint' + (i % 12))));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 12);
  assert.equal(res[13], 'mint1'.length);
});

test('jupiter: prices of many agents are batched and cached; 429 waits for the reset and retries', async () => {
  const { config } = await import('../src/config.ts');
  const jup = await import('../src/data/jupiter.ts');
  const realKey = config.jupiterKey; const realFetch = jup.jupNet.fetch;
  (config as { jupiterKey: string }).jupiterKey = 'test';
  const urls: string[] = [];
  let first429 = true;
  jup.jupNet.fetch = async (url: string) => {
    urls.push(url);
    if (first429 && url.includes('/price/')) {
      first429 = false;
      return new Response('{}', { status: 429, headers: { 'x-ratelimit-reset': String(Math.ceil((Date.now() + 300) / 1000)) } });
    }
    const ids = new URL(url).searchParams.get('ids')!.split(',');
    return new Response(JSON.stringify(Object.fromEntries(ids.map(id => [id, { usdPrice: 1 }]))), { status: 200 });
  };
  try {
    const mints = Array.from({ length: 12 }, (_, i) => `M${i}`.padEnd(32, 'x'));
    // 30 agents, each asks for 3 of the 12 mints at the same moment
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => jup.prices([mints[i % 12], mints[(i + 1) % 12], mints[(i + 5) % 12]])));
    assert.equal(Object.keys(res[0]).length, 3);
    assert.equal(urls.length, 2, 'one batched call (+ one retry after 429) instead of 30');
    // within 10 s the same mints come from the cache
    await jup.prices([mints[0], mints[7]]);
    assert.equal(urls.length, 2);
    assert.ok(jup.jupLimiter.stats().throttled >= 1);
  } finally { jup.jupNet.fetch = realFetch; (config as { jupiterKey: string }).jupiterKey = realKey; }
});

test('watchdog view: loop freshness, wallet thresholds from admin settings, limiter stats', async () => {
  const { openDb } = await import('../src/db.ts');
  const { deepHealth } = await import('../src/platform/monitor.ts');
  const { schedulerStats } = await import('../src/engine/runner.ts');
  const { updateSettings } = await import('../src/platform/settings.ts');
  const db = openDb(':memory:');
  updateSettings(db, { alerts: { loopStaleSeconds: 60 } }, 'test');
  Object.assign(schedulerStats, { startedAt: Date.now() - 600_000, lastTickAt: Date.now() - 5_000, lastTickMs: 1200 });
  let h = await deepHealth(db);
  assert.equal(h.loop.ok, true);
  assert.equal(h.db.ok, true);
  assert.ok('jupiter' in h.limits && 'helius' in h.limits);
  schedulerStats.lastTickAt = Date.now() - 120_000; // no finished tick for 2 minutes > 60 s
  h = await deepHealth(db);
  assert.equal(h.loop.ok, false);
  assert.equal(h.ok, false);
});
