// Dashboard numbers: /v1/stats from snapshots/decisions/economy (no placeholders), feed with skips,
// verification links in /v1/platform, leaderboard extras.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, logDecision } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { buildServer } from '../src/api/server.ts';
import { updateSettings } from '../src/platform/settings.ts';
import type { LlmClient } from '../src/ai/openrouter.ts';
import { platformStats, buckets } from '../src/platform/stats.ts';
import { finalize } from '../src/strategy/compile.ts';
import { validateRules } from '../src/strategy/rules.ts';

const noLlm: LlmClient = { available: () => false, complete: async () => { throw new Error('no'); } };
const SOL = 1_000_000_000;
const D = 86_400_000;

function agent(db: DB, id: string, launchedAt: number, hidden = 0) {
  const rules = validateRules({ v: 1, universe: 'pumpfun_new', callers: [], filters: [], sensors: [], sizing: { type: 'fixed_sol', sol: 0.1 },
    exit: { takeProfitPct: 100, stopLossPct: 30, trailingStopPct: null, maxHoldMin: null }, limits: { maxOpenPositions: 2, maxTradesPerHour: null, slippageBps: 500 } });
  db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, mode, strategy_text, compile_json, created_at, launched_at, updated_at, hidden) VALUES (?, 'live', 'C', ?, 'T', 'holders', 't', ?, ?, ?, ?, ?)`)
    .run(id, id, JSON.stringify(finalize('rules', 't', rules, [], [])), launchedAt, launchedAt, launchedAt, hidden);
}

test('stats: empty platform is all zeros, no invented numbers', () => {
  const db = openDb(':memory:');
  const s = platformStats(db, 'week');
  assert.equal(s.agents.live, 0); assert.equal(s.trades.today, 0); assert.equal(s.buyback.allTimeLamports, 0);
  assert.equal(s.pnl.rows.length, 8);
  assert.ok(s.pnl.rows.every(r => r.pnlLamports === 0 && r.trades === 0));
});

test('stats: pnl = equity change minus deposits per bucket; hidden agents and skips counted right', () => {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 11, 17, 15);
  const day = Date.UTC(2026, 11, 17);
  agent(db, 'a', day - 2 * D); agent(db, 'h', day - 2 * D, 1);
  const snap = (id: string, ts: number, eq: number, dep: number) => db.prepare('INSERT INTO agent_snapshots (agent_id, ts, equity, bank, deposits_total) VALUES (?,?,?,?,?)').run(id, ts, eq, eq, dep);
  snap('a', day - 2 * D + 1, 1 * SOL, 1 * SOL);      // launched with 1 SOL
  snap('a', day - D + 1, 1.2 * SOL, 1 * SOL);        // +0.2 yesterday
  snap('a', day + 3_600_000, 1.7 * SOL, 1.3 * SOL);   // +0.5 equity, +0.3 top-up today => +0.2
  snap('h', day + 3_600_000, 9 * SOL, 1 * SOL);       // hidden: ignored
  for (const [act, ts] of [['buy', day + 100], ['sell', day + 200], ['skip', day + 300], ['skip', day + 400], ['buy', day - 100]] as const)
    db.prepare('INSERT INTO decisions (agent_id, ts, action, reason) VALUES (?,?,?,?)').run('a', ts, act, 'r');
  db.prepare("INSERT INTO economy_events (agent_id, ts, kind, lamports) VALUES ('a', ?, 'holders_payout', ?)").run(day + 500, 0.05 * SOL);
  db.prepare("INSERT INTO economy_events (agent_id, ts, kind, lamports) VALUES ('h', ?, 'buyback', ?)").run(day + 500, 5 * SOL);
  const s = platformStats(db, 'week', now);
  assert.equal(s.agents.live, 1);
  assert.equal(s.trades.today, 2); assert.equal(s.trades.yesterday, 1); assert.equal(s.trades.skippedToday, 2);
  assert.equal(s.buyback.todayLamports, 0, 'hidden agent buyback not shown');
  assert.equal(s.buyback.holdersPaidLamports, 0.05 * SOL);
  const today = s.pnl.rows.at(-1)!, yday = s.pnl.rows.at(-2)!;
  assert.equal(today.label, 'Dec 17'); assert.equal(today.pnlLamports, Math.round(0.2 * SOL)); assert.equal(today.trades, 2);
  assert.equal(yday.pnlLamports, Math.round(0.2 * SOL));
  assert.equal(buckets('hours', now).length, 8);
  assert.ok(buckets('month', now).length >= 3);
});

test('api: /v1/stats, feed with skips and sell result, platform verification links', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  agent(db, 'a', Date.now() - 1000);
  logDecision(db, 'a', 'buy', 'r1', { mint: 'M', symbol: 'AAA', details: { lamports: '100000000' } });
  logDecision(db, 'a', 'skip', 'bundle 40%', { mint: 'N', symbol: 'BBB' });
  logDecision(db, 'a', 'sell', 'tp', { mint: 'M', symbol: 'AAA', details: { out: '150000000', cost: '100000000' } });
  const st = await app.inject({ method: 'GET', url: '/v1/stats?period=hours' });
  assert.equal(st.statusCode, 200, st.body);
  assert.equal(st.json().trades.today, 2); assert.equal(st.json().trades.skippedToday, 1);
  const f0 = (await app.inject({ method: 'GET', url: '/v1/feed/trades' })).json().trades;
  assert.equal(f0.length, 2, 'skips only on request');
  const f1 = (await app.inject({ method: 'GET', url: '/v1/feed/trades?skips=1' })).json().trades;
  assert.equal(f1.length, 3);
  assert.equal(f1[0].action, 'sell'); assert.equal(f1[0].pnlPct, 50); assert.equal(f1[0].lamports, 150000000);
  assert.equal(f1[2].lamports, 100000000);
  const p = (await app.inject({ method: 'GET', url: '/v1/platform' })).json();
  assert.match(p.verification.githubUrl, /github\.com\/sipLinchik\/chainmind/);
  assert.match(p.verification.verifiedBuildUrl, /verify\.osec\.io\/status\//);
  assert.deepEqual(p.token, { ca: null, buyUrl: null }, 'beta: no Buy button');
  updateSettings(db, { platformTokenCa: 'So11111111111111111111111111111111111111112' }, 'test');
  const p2 = (await app.inject({ method: 'GET', url: '/v1/platform' })).json();
  assert.equal(p2.token.buyUrl, 'https://pump.fun/coin/So11111111111111111111111111111111111111112');
  updateSettings(db, { platformTokenCa: '' }, 'test');
  const lb = (await app.inject({ method: 'GET', url: '/v1/leaderboard?tab=all' })).json();
  for (const r of lb.rows) { assert.ok(Array.isArray(r.spark)); assert.equal(typeof r.copiers, 'number'); assert.ok(r.mode); }
});
