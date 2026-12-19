// Hidden update "Self-learning traders": corridors in the rules written onchain, plain statistics over the
// agent's own closed trades, versions chained by prev hash, engine trades by the latest confirmed version only,
// routes off / admin / on, nobody can edit a version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, getAgent } from '../src/db.ts';
import type { DB, AgentRow } from '../src/db.ts';
import type { LlmClient } from '../src/ai/openrouter.ts';
import { finalize } from '../src/strategy/compile.ts';
import { validateRules, canonicalRules, onchainLimits, learnOf } from '../src/strategy/rules.ts';
import type { Rules } from '../src/strategy/rules.ts';
import { updateSettings } from '../src/platform/settings.ts';
import { hashPassword } from '../src/platform/auth.ts';
import { buildServer } from '../src/api/server.ts';
import { withLearn, learnBlockFor, learningCompile, propose, assertInsideCorridors, statsOf, ensureGenesis, reviewAll, versionDoc, loadActive, effectiveRules, closedTrades } from '../src/learn/learn.ts';
import type { ClosedTrade, VersionRow } from '../src/learn/learn.ts';
import { rulesOf } from '../src/engine/runner.ts';
import { sha256Hex, ZERO32 } from '../src/proof/canonical.ts';
import { MAX_CREATE_RULES } from '../src/learn/learn.ts';

process.env.ADMIN_PASSWORD_HASH = hashPassword('pw-for-tests-123');
delete process.env.EXECUTOR_KEYPAIR;
const noLlm: LlmClient = { available: () => false, complete: async () => { throw new Error('no'); } };

const base = (): Rules => validateRules({ v: 1, universe: 'pumpfun_new', callers: [], sensors: [],
  filters: [{ metric: 'bundle_pct', op: 'lte', value: 20 }, { metric: 'holders', op: 'gte', value: 40 }, { metric: 'token_age_min', op: 'lte', value: 30 }, { metric: 'liquidity_usd', op: 'gt', value: 5000 }],
  sizing: { type: 'fixed_sol', sol: 0.1 }, exit: { takeProfitPct: 100, stopLossPct: 30, trailingStopPct: null, maxHoldMin: 60 },
  limits: { maxOpenPositions: 3, maxTradesPerHour: null, slippageBps: 500 } });

test('corridors: learnable filters only, stop never looser, size never above the creator\'s (= onchain cap)', () => {
  const r = withLearn(base());
  const l = learnOf(r)!;
  assert.deepEqual(l.filters.map(f => f.metric), ['bundle_pct', 'holders', 'token_age_min'], 'liquidity is not learnable');
  assert.deepEqual(l.filters[0], { metric: 'bundle_pct', op: 'lte', min: 10, max: 30 });
  assert.deepEqual(l.stopLossPct, { min: 15, max: 30 });
  assert.deepEqual(l.takeProfitPct, { min: 50, max: 200 });
  assert.deepEqual(l.size, { min: 0.05, max: 0.1 });
  const small = withLearn(validateRules({ ...base(), sizing: { type: 'fixed_sol', sol: 0.01 } }));
  assert.deepEqual(learnOf(small)!.size, { min: 0.005, max: 0.01 }, 'small sizes keep a real range');
  assert.deepEqual(onchainLimits(r), onchainLimits(base()), 'onchain cap unchanged');
  // the learn block is part of the rules written onchain (different hash, fits the account)
  const c = learningCompile(finalize('rules', 's', base(), [], []), 's');
  assert.notEqual(c.onchain.rulesHash, finalize('rules', 's', base(), [], []).onchain.rulesHash);
  assert.ok(c.onchain.rulesBytes <= MAX_CREATE_RULES, `${c.onchain.rulesBytes} bytes`);
  assert.ok(c.understood.some(x => /^Self-learning/.test(x)));
  assert.ok(c.understood.some(x => /^Never changed/.test(x)));
  // agents without the block never change: same canonical rules as before the update
  assert.equal(canonicalRules(base()).includes('learn'), false);
});

const tr = (pnlPct: number, exit: ClosedTrade['exit'], metrics: Record<string, number> = {}, peakPct: number | null = null): ClosedTrade => ({ pnlPct, exit, metrics, peakPct });

test('proposal: plain statistics, at most 3 changes, every number inside its corridor', () => {
  const r = withLearn(base());
  // losing sample, mostly stops, losers had high bundle
  const trades = [tr(-30, 'sl', { bundle_pct: 18, holders: 60 }), tr(-31, 'sl', { bundle_pct: 19, holders: 80 }), tr(-30, 'sl', { bundle_pct: 17, holders: 70 }),
    tr(-29, 'sl', { bundle_pct: 16, holders: 90 }), tr(12, 'hold', { bundle_pct: 3, holders: 75 }), tr(8, 'hold', { bundle_pct: 4, holders: 65 }), tr(5, 'hold', { bundle_pct: 2, holders: 85 }), tr(-2, 'hold', { bundle_pct: 5, holders: 55 })];
  const p = propose(r, learnOf(r)!, trades);
  assert.ok(p.changes.length >= 1 && p.changes.length <= 3);
  const sl = p.changes.find(c => c.key === 'exit.stopLossPct')!;
  assert.equal(sl.from, 30); assert.equal(sl.to, 24);
  const b = p.changes.find(c => c.key === 'filters.bundle_pct.lte')!;
  assert.ok(b.to < 20 && b.to >= 15, `bundle ${b.to}`);
  assertInsideCorridors(r, p.rules);
  // too few trades: no change
  assert.equal(propose(r, learnOf(r)!, trades.slice(0, 3)).changes.length, 0);
  // winning sample, take profit hit often: TP up, size up but capped at the creator's size
  const wins = Array.from({ length: 8 }, (_, i) => tr(i < 5 ? 100 : 20, i < 5 ? 'tp' : 'hold'));
  const w = propose(r, learnOf(r)!, wins);
  assert.equal(w.changes.find(c => c.key === 'exit.takeProfitPct')?.to, 125);
  assert.equal(w.changes.find(c => c.key === 'sizing.sol'), undefined, 'size already at its max');
  assert.equal(statsOf(wins).winRatePct, 100);
});

test('corridor guard rejects anything else', () => {
  const r = withLearn(base());
  const bad = (f: (x: Rules) => void) => { const x: Rules = JSON.parse(JSON.stringify(r)); f(x); return () => assertInsideCorridors(r, validateRules(x)); };
  assert.throws(bad(x => { x.exit.stopLossPct = 40; }), /stop loss/);
  assert.throws(bad(x => { (x.sizing as { sol: number }).sol = 0.2; }), /size/);
  assert.throws(bad(x => { x.limits.maxOpenPositions = 10; }), /only learnable/);
  assert.throws(bad(x => { x.filters[3].value = 1; }), /outside its corridor/);
  assert.throws(bad(x => { x.exit.maxHoldMin = 5; }), /only learnable/);
  assert.doesNotThrow(bad(x => { x.filters[0].value = 12; x.exit.takeProfitPct = 180; }));
});

function mkAgent(db: DB, learn: boolean): AgentRow {
  const comp = finalize('rules', 'test', base(), [], []);
  const c = learn ? learningCompile(comp, 'test') : comp;
  const now = Date.now() - 3_600_000;
  db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, mode, strategy_text, compile_json, agent_pda, launched_at, created_at, updated_at) VALUES (?, 'live', 'C', 'A', 'A', 'burn', 'test', ?, 'PDA111', ?, ?, ?)`)
    .run(learn ? 'L1' : 'P1', JSON.stringify(c), now, now, now);
  if (learn) db.prepare("UPDATE agents SET learning = 1, hidden = 1 WHERE id = 'L1'").run();
  return getAgent(db, learn ? 'L1' : 'P1')!;
}
function closePositions(db: DB, id: string, list: { pnl: number; reason: string; bundle: number }[]) {
  let t = Date.now() - 1_800_000;
  for (const [i, p] of list.entries()) {
    t += 1000;
    db.prepare("INSERT INTO positions (agent_id, mint, symbol, qty, cost_lamports, opened_at, closed_at, exit_lamports, status, open_tx, close_reason) VALUES (?,?,?,?,?,?,?,?,'closed',?,?)")
      .run(id, `M${i}`, 'S', '1', 100_000_000, t - 500, t, Math.round(100_000_000 * (1 + p.pnl / 100)), `buy${i}`, p.reason);
    db.prepare("INSERT INTO decisions (agent_id, ts, action, mint, reason, details_json, tx) VALUES (?,?,?,?,?,?,?)")
      .run(id, t - 500, 'buy', `M${i}`, 'ok', JSON.stringify({ checks: [{ metric: 'bundle_pct', value: p.bundle, ok: true }, { metric: 'holders', value: 50, ok: true }] }), `buy${i}`);
  }
}

test('versions: genesis = creator rules, new version only after its memo is confirmed, chained by prev', async () => {
  const db = openDb(':memory:');
  updateSettings(db, { hiddenFeatures: { selfLearning: 'admin' } } as any, 'test');
  const a = mkAgent(db, true); mkAgent(db, false);
  ensureGenesis(db);
  const vs = db.prepare('SELECT * FROM learn_versions').all() as unknown as VersionRow[];
  assert.equal(vs.length, 1, 'only the self-learning agent gets versions');
  assert.equal(vs[0].rules_hash, JSON.parse(a.compile_json).onchain.rulesHash);
  // not confirmed yet: no review
  closePositions(db, 'L1', [...Array(5)].map(() => ({ pnl: -30, reason: 'Stop loss: -30%', bundle: 19 })).concat([...Array(3)].map(() => ({ pnl: 10, reason: 'Max hold 60 min reached', bundle: 3 }))));
  assert.equal(closedTrades(db, 'L1', 0).length, 8);
  assert.equal(closedTrades(db, 'L1', 0)[0].metrics.bundle_pct, 19);
  assert.deepEqual((await reviewAll(db, noLlm)).length, 0);
  // simulate the genesis memo landing
  const d1 = versionDoc(a, vs[0], ZERO32);
  db.prepare("UPDATE learn_versions SET status = 'confirmed', prev = ?, doc = ?, entry = ?, memo_tx = 'tx1' WHERE version = 1").run(ZERO32, d1, sha256Hex(d1));
  const out = await reviewAll(db, noLlm);
  assert.equal((out[0] as any).version, 2);
  const v2 = db.prepare('SELECT * FROM learn_versions WHERE version = 2').get() as unknown as VersionRow;
  assert.equal(v2.status, 'queued');
  // queued is not used for trading
  loadActive(db);
  assert.equal(rulesOf(a).exit.stopLossPct, 30);
  const d2 = versionDoc(a, v2, sha256Hex(d1));
  const j = JSON.parse(d2);
  assert.equal(j.v, 'cm-learn/1'); assert.equal(j.prev, sha256Hex(d1)); assert.equal(j.rules, v2.rules_hash); assert.equal(j.version, 2);
  assert.ok(Buffer.byteLength(d2) < 700, `${Buffer.byteLength(d2)} bytes memo`);
  db.prepare("UPDATE learn_versions SET status = 'confirmed', prev = ?, doc = ?, entry = ?, memo_tx = 'tx2' WHERE version = 2").run(sha256Hex(d1), d2, sha256Hex(d2));
  loadActive(db);
  const eff = rulesOf(a);
  assert.equal(eff.exit.stopLossPct, 24);
  assert.equal(sha256Hex(canonicalRules(eff)), v2.rules_hash);
  // replay: base rules + changes of v2 = rules of v2
  const replay: Rules = JSON.parse(JSON.stringify(validateRules(JSON.parse(a.compile_json).rules)));
  for (const [k, , to] of j.changes as [string, number, number][]) {
    if (k === 'exit.stopLossPct') replay.exit.stopLossPct = to; else if (k === 'exit.takeProfitPct') replay.exit.takeProfitPct = to;
    else if (k === 'sizing.sol') (replay.sizing as { sol: number }).sol = to;
    else { const [, m, op] = k.split('.'); replay.filters.find(f => f.metric === m && f.op === op)!.value = to; }
  }
  assert.equal(sha256Hex(canonicalRules(validateRules(replay))), v2.rules_hash);
  // a non-learning agent is never touched
  const b0 = base(); assert.equal(effectiveRules(getAgent(db, 'P1')!, b0), b0);
  // reviews: counter resets, nothing due right after a version
  assert.equal(((await reviewAll(db, noLlm))[0] as any).due, false);
});

test('routes: 404 while off, admin-only, public when on; create with the switch; no edit route', async () => {
  const db = openDb(':memory:');
  mkAgent(db, true); loadActive(db);
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  const get = (u: string, h: Record<string, string> = {}) => app.inject({ method: 'GET', url: u, headers: h });
  assert.equal((await get('/v1/agents/L1/learning')).statusCode, 404);
  assert.equal((await get('/v1/agents/L1')).json().learning, undefined);
  const text = 'Snipe new pump.fun coins where bundle is less than 20%. 0.1 SOL per trade, take profit at 2x, stop loss 30%';
  const plain = (await app.inject({ method: 'POST', url: '/v1/strategy/compile', payload: { text, selfLearning: true } })).json();
  assert.equal(plain.rules.learn, undefined, 'switch ignored while the update is off');
  updateSettings(db, { hiddenFeatures: { selfLearning: 'admin' } } as any, 'test');
  const login = (await app.inject({ method: 'POST', url: '/v1/admin/login', payload: { password: 'pw-for-tests-123' } })).json();
  const H = { authorization: `Bearer ${login.token}` };
  assert.equal((await get('/v1/agents/L1/learning')).statusCode, 404);
  assert.equal((await get('/v1/agents/L1')).statusCode, 404, 'agent page hidden from the public while admin-only');
  assert.equal((await get('/v1/agents')).json().agents.some((x: any) => x.id === 'L1'), false);
  assert.equal((await get('/v1/agents/L1', H)).statusCode, 200);
  const v = (await get('/v1/agents/L1/learning', H)).json();
  assert.equal(v.enabled, true); assert.equal(v.corridors.stopLossPct.max, 30); assert.ok(v.fixed.length >= 5);
  const learned = (await app.inject({ method: 'POST', url: '/v1/strategy/compile', headers: H, payload: { text, selfLearning: true } })).json();
  assert.ok(learned.rules.learn); assert.notEqual(learned.onchain.rulesHash, plain.onchain.rulesHash);
  updateSettings(db, { hiddenFeatures: { selfLearning: 'on' } } as any, 'test');
  assert.equal((await get('/v1/agents/L1')).json().learning.version, 1);
  assert.ok((await get('/v1/agents')).json().agents.some((x: any) => x.id === 'L1'), 'listed once the update is on');
  assert.equal((await get('/v1/platform')).json().features.selfLearning, true);
  for (const m of ['PUT', 'PATCH', 'POST', 'DELETE'] as const) assert.equal((await app.inject({ method: m, url: '/v1/agents/L1/learning', payload: {} })).statusCode, 404, m);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/learning/run', payload: {} })).statusCode, 401);
  await app.close();
});
