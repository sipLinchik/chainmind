// Self-learning traders (hidden update). An agent launched with the "self-learning" switch carries a
// `learn` block inside its rules: which numbers it may tune and the corridor of each one. That block is
// part of the rules JSON written into the agent account at launch, so the corridors are fixed onchain with
// the rules and nobody (creator, platform) can widen them later.
//
// What it may tune, inside its corridors: entry filter thresholds (bundle %, holders, coin age and the other
// share-type filters the creator set), take profit, stop loss (only tighter than the creator's), position
// size (only up to the creator's size, which is also the onchain per-trade cap).
// What it never touches: max position size, stop looser than the creator's, max open positions, trades per
// hour, slippage, trailing stop, max hold, mode (burn / holders), profit share, fees, withdrawals.
//
// How often: after every `everyTrades` closed trades, or after `everyHours` with at least `minSample` new
// closed trades. Logic = plain statistics of its own closed trades (see propose()). An AI model only writes
// a short plain-language explanation of the change; it never picks the numbers.
//
// Every change is a new version: the new rules hash, the diff and the reason are written onchain as an SPL
// Memo signed by the platform executor, chained by the hash of the previous version (prev / entry). A
// version is used for trading only after its memo is confirmed. Version 1 = the creator's rules as written
// in the agent account. Old versions are never deleted.
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { logDecision, kvGet, kvSet } from '../db.ts';
import { validateRules, canonicalRules } from '../strategy/rules.ts';
import type { Rules, Learn } from '../strategy/rules.ts';
import { learnOf, compactLearn } from '../strategy/rules.ts';
import { METRICS } from '../strategy/catalog.ts';
import { canonical, sha256Hex, ZERO32 } from '../proof/canonical.ts';
import { conn, executor, hasExecutor, sendIxs, explorerTx, decodeProgramError } from '../chain/conn.ts';
import { getSettings } from '../platform/settings.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { ROLE_SENSOR } from '../ai/client.ts';
import { finalize } from '../strategy/compile.ts';
import type { CompileResult } from '../strategy/compile.ts';
/** The create_agent transaction carries the whole rules JSON: above ~660 bytes it exceeds the 1232-byte transaction limit (measured). */
export const MAX_CREATE_RULES = 650;
import { HttpError } from '../services/agents.ts';

export const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
export const LEARN_MEMO_PREFIX = 'chainmind self-learning v1 ';

export const LEARN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS learn_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    version INTEGER NOT NULL,          -- 1 = creator's rules
    rules_json TEXT NOT NULL,          -- canonical rules of this version (what the agent trades by)
    rules_hash TEXT NOT NULL,
    changes_json TEXT NOT NULL,        -- [{key,label,from,to,why}]
    why TEXT NOT NULL,                 -- deterministic reason (statistics)
    explain TEXT,                      -- AI plain-language explanation (or null)
    stats_json TEXT NOT NULL,
    prev TEXT, doc TEXT, entry TEXT,   -- memo document, entry = sha256(doc); next version carries it as prev
    status TEXT NOT NULL,              -- queued | pending | confirmed
    memo_tx TEXT, ts INTEGER NOT NULL, confirmed_at INTEGER, error TEXT,
    UNIQUE (agent_id, version)
  )`,
  'CREATE INDEX IF NOT EXISTS learn_versions_agent ON learn_versions(agent_id, version)',
  // reviews that changed nothing (not onchain): they reset the trade counter
  `CREATE TABLE IF NOT EXISTS learn_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, ts INTEGER NOT NULL, trades INTEGER NOT NULL, note TEXT NOT NULL, stats_json TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS learn_reviews_agent ON learn_reviews(agent_id, id)',
];
export function learnMigrate(db: DB) { for (const s of LEARN_SCHEMA) db.exec(s); }
export const learnOn = (db: DB) => getSettings(db).hiddenFeatures.selfLearning !== 'off';

// ------------------------------------------------------------------ corridors (fixed at launch)

/** Filters a trader may tune: thresholds of "share / count / age" type the creator set with < <= > >=. */
export const LEARNABLE = ['bundle_pct', 'holders', 'token_age_min', 'top10_pct', 'dev_hold_pct', 'sniper_pct', 'early_buyers_pct', 'insider_pct'];
export const DEFAULT_CADENCE = { everyTrades: 8, everyHours: 6, minSample: 6 };
const r2 = (x: number) => Math.round(x * 100) / 100;
/** sizes in SOL can be 0.01: keep 4 decimals */
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
const roundFor = (metric: string, x: number) => (METRICS[metric]?.unit === 'count' || METRICS[metric]?.unit === 'min' ? Math.round(x) : r2(x));

/** The learn block for a strategy: corridors around the creator's numbers. Risk caps are the creator's own values. */
export function learnBlockFor(r: Rules): Learn {
  const filters: Learn['filters'] = [];
  for (const f of r.filters) {
    if (!LEARNABLE.includes(f.metric) || f.op === 'eq' || !(f.value > 0)) continue;
    if (filters.some(x => x.metric === f.metric && x.op === f.op)) continue;
    const pct = METRICS[f.metric]?.unit === '%';
    let min = roundFor(f.metric, f.value * 0.5), max = roundFor(f.metric, f.value * 1.5);
    if (pct) max = Math.min(100, max);
    if (min === max) continue;
    filters.push({ metric: f.metric, op: f.op, min, max });
  }
  const tp = r.exit.takeProfitPct, sl = r.exit.stopLossPct;
  const size = r.sizing.type === 'fixed_sol' ? r.sizing.sol : r.sizing.pct;
  return {
    ...DEFAULT_CADENCE, filters,
    takeProfitPct: tp ? { min: r2(tp * 0.5), max: r2(tp * 2) } : null,
    // the stop can only get tighter than the creator's (risk limit)
    stopLossPct: sl ? { min: r2(Math.max(1, sl * 0.5)), max: sl } : null,
    // size: at most the creator's size (= the onchain per-trade cap), at least half of it
    size: { min: r4(size * 0.5) || size, max: size },
  };
}

/** Rules with the learn block added (the creator turned the switch on). */
export function withLearn(r: Rules): Rules {
  const { learn: _drop, ...base } = r;
  return validateRules({ ...base, learn: compactLearn(learnBlockFor(base as Rules)) });
}

export { describeLearn } from '../strategy/rules.ts';

/** The compile result of a self-learning strategy: same rules plus the learn block (new rules hash). */
export function learningCompile(c: CompileResult, text: string): CompileResult {
  const out = finalize(c.engine, text, withLearn(c.rules), c.unsupported, c.defaults);
  if (out.onchain.rulesBytes > MAX_CREATE_RULES) throw new HttpError(400, `rules with self-learning take ${out.onchain.rulesBytes} bytes, max ${MAX_CREATE_RULES}: use fewer rules or turn self-learning off`);
  return out;
}

// ------------------------------------------------------------------ active rules (engine hot path)

interface Active { version: number; rules: Rules; hash: string; baseHash: string }
const active = new Map<string, Active>();

/** Loads the latest confirmed version of every self-learning agent into memory. */
export function loadActive(db: DB) {
  try {
    const rows = db.prepare(`SELECT v.agent_id, v.version, v.rules_json, v.rules_hash FROM learn_versions v
      WHERE v.status = 'confirmed' AND v.version = (SELECT MAX(version) FROM learn_versions w WHERE w.agent_id = v.agent_id AND w.status = 'confirmed')`).all() as { agent_id: string; version: number; rules_json: string; rules_hash: string }[];
    active.clear();
    for (const r of rows) {
      const base = db.prepare('SELECT compile_json FROM agents WHERE id = ?').get(r.agent_id) as { compile_json: string } | undefined;
      if (!base) continue;
      active.set(r.agent_id, { version: r.version, rules: validateRules(JSON.parse(r.rules_json)), hash: r.rules_hash, baseHash: JSON.parse(base.compile_json).onchain.rulesHash });
    }
  } catch { /* table not there yet */ }
}

/** Rules the agent trades by now: the latest confirmed version, else the rules written at launch. */
export function effectiveRules(a: AgentRow, base: Rules): Rules {
  if (!base.learn) return base;
  return active.get(a.id)?.rules ?? base;
}
export function activeVersion(agentId: string): Active | null { return active.get(agentId) ?? null; }

// ------------------------------------------------------------------ statistics and proposal (pure)

export interface ClosedTrade { pnlPct: number; peakPct: number | null; exit: 'tp' | 'sl' | 'trail' | 'hold' | 'other'; metrics: Record<string, number> }
export interface Change { key: string; label: string; from: number; to: number; why: string }

export function exitKind(reason: string | null): ClosedTrade['exit'] {
  const r = reason ?? '';
  if (/^Take profit/.test(r)) return 'tp';
  if (/^Stop loss/.test(r)) return 'sl';
  if (/^Trailing/.test(r)) return 'trail';
  if (/^Max hold/.test(r)) return 'hold';
  return 'other';
}

export function statsOf(t: ClosedTrade[]) {
  const n = t.length;
  const wins = t.filter(x => x.pnlPct > 0).length;
  const avg = n ? t.reduce((s, x) => s + x.pnlPct, 0) / n : 0;
  const cnt = (k: ClosedTrade['exit']) => t.filter(x => x.exit === k).length;
  return { trades: n, winRatePct: n ? r2(wins / n * 100) : 0, avgPnlPct: r2(avg), tp: cnt('tp'), sl: cnt('sl'), trail: cnt('trail'), hold: cnt('hold'), other: cnt('other') };
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const avgOf = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

/**
 * Plain rules over the agent's own closed trades since the last version. At most 3 changes, every number
 * clamped to its corridor. Returns the new rules and the list of changes (empty = keep everything).
 */
export function propose(cur: Rules, learn: Learn, trades: ClosedTrade[]): { rules: Rules; changes: Change[] } {
  const s = statsOf(trades);
  const changes: Change[] = [];
  const next: Rules = JSON.parse(JSON.stringify(cur));
  const n = s.trades;
  if (n < learn.minSample) return { rules: cur, changes };
  const push = (c: Change) => { if (c.from !== c.to && changes.length < 3) changes.push(c); };

  // stop loss: losses mostly came from stops -> cut losers earlier; stops rare and winning -> give back room (never past the creator's)
  if (learn.stopLossPct && next.exit.stopLossPct) {
    const from = next.exit.stopLossPct;
    if (s.sl / n >= 0.4 && s.avgPnlPct < 0) {
      const to = r2(clamp(from * 0.8, learn.stopLossPct.min, learn.stopLossPct.max));
      push({ key: 'exit.stopLossPct', label: 'Stop loss', from, to, why: `${s.sl} of ${n} trades closed on the stop, average result ${s.avgPnlPct}%: cut losers earlier` });
      next.exit.stopLossPct = to;
    } else if (s.sl / n <= 0.1 && s.winRatePct >= 50 && from < learn.stopLossPct.max) {
      const to = r2(clamp(from * 1.1, learn.stopLossPct.min, learn.stopLossPct.max));
      push({ key: 'exit.stopLossPct', label: 'Stop loss', from, to, why: `only ${s.sl} of ${n} trades hit the stop and ${s.winRatePct}% won: a little more room` });
      next.exit.stopLossPct = to;
    }
  }
  // take profit: winners hit it often -> let them run; it is almost never reached -> take profit earlier
  if (learn.takeProfitPct && next.exit.takeProfitPct) {
    const from = next.exit.takeProfitPct;
    const peaks = trades.map(t => t.peakPct).filter((x): x is number => x != null);
    if (s.tp / n >= 0.4) {
      const to = r2(clamp(from * 1.25, learn.takeProfitPct.min, learn.takeProfitPct.max));
      push({ key: 'exit.takeProfitPct', label: 'Take profit', from, to, why: `${s.tp} of ${n} trades reached take profit: let winners run further` });
      next.exit.takeProfitPct = to;
    } else if (s.tp / n <= 0.1 && peaks.length >= learn.minSample && median(peaks) < from * 0.5) {
      const to = r2(clamp(Math.max(from * 0.8, median(peaks) * 1.2), learn.takeProfitPct.min, learn.takeProfitPct.max));
      push({ key: 'exit.takeProfitPct', label: 'Take profit', from, to, why: `${s.tp} of ${n} trades reached +${from}%, the median peak was +${r2(median(peaks))}%: take profit earlier` });
      next.exit.takeProfitPct = to;
    }
  }
  // entry filters: trades near the threshold lost while the rest did better -> move the threshold to the median
  for (const lf of learn.filters) {
    if (changes.length >= 3) break;
    const f = next.filters.find(x => x.metric === lf.metric && x.op === lf.op);
    if (!f) continue;
    const vals = trades.filter(t => Number.isFinite(t.metrics[lf.metric])).map(t => ({ v: t.metrics[lf.metric], p: t.pnlPct }));
    if (vals.length < learn.minSample) continue;
    const med = median(vals.map(x => x.v));
    const upper = lf.op === 'lt' || lf.op === 'lte'; // rule is "value <= threshold": near = high values
    const near = vals.filter(x => (upper ? x.v > med : x.v < med)), far = vals.filter(x => (upper ? x.v <= med : x.v >= med));
    if (near.length < 2 || far.length < 2) continue;
    const an = avgOf(near.map(x => x.p)), af = avgOf(far.map(x => x.p));
    const label = `${METRICS[lf.metric]?.label ?? lf.metric} threshold`;
    const from = f.value;
    if (an < 0 && af - an >= 5) {
      // tighten: towards the median, at most 25% per step
      const step = upper ? Math.max(med, from * 0.75) : Math.min(med, from * 1.25);
      const to = roundFor(lf.metric, clamp(step, lf.min, lf.max));
      push({ key: `filters.${lf.metric}.${lf.op}`, label, from, to, why: `trades closest to the limit averaged ${r2(an)}% vs ${r2(af)}% for the rest: stricter entry` });
      f.value = to;
    } else if (an > 0 && near.filter(x => x.p > 0).length / near.length >= 0.6 && an >= af) {
      const to = roundFor(lf.metric, clamp(upper ? from * 1.1 : from * 0.9, lf.min, lf.max));
      push({ key: `filters.${lf.metric}.${lf.op}`, label, from, to, why: `trades closest to the limit won (${r2(an)}% on average): allow a little more` });
      f.value = to;
    }
  }
  // size: profitable sample -> a bit bigger (never above the creator's); losing sample -> smaller
  if (changes.length < 3) {
    const from = next.sizing.type === 'fixed_sol' ? next.sizing.sol : next.sizing.pct;
    let to = from, why = '';
    if (s.avgPnlPct < 0) { to = r4(clamp(from * 0.8, learn.size.min, learn.size.max)); why = `average result ${s.avgPnlPct}% over ${n} trades: smaller positions`; }
    else if (s.avgPnlPct > 0 && s.winRatePct >= 50) { to = r4(clamp(from * 1.15, learn.size.min, learn.size.max)); why = `average result +${s.avgPnlPct}% and ${s.winRatePct}% wins over ${n} trades: bigger positions`; }
    if (to !== from) {
      push({ key: next.sizing.type === 'fixed_sol' ? 'sizing.sol' : 'sizing.pct', label: next.sizing.type === 'fixed_sol' ? 'Size, SOL' : 'Size, % of bank', from, to, why });
      if (next.sizing.type === 'fixed_sol') next.sizing.sol = to; else next.sizing.pct = to;
    }
  }
  return { rules: changes.length ? validateRules(next) : cur, changes };
}

/** Every number of `next` that differs from `base` must be a learnable one, inside its corridor. */
export function assertInsideCorridors(base: Rules, next: Rules): void {
  const l = learnOf(base);
  if (!l) throw new Error('agent is not self-learning');
  const strip = (r: Rules) => ({ ...r, filters: r.filters.map(f => ({ metric: f.metric, op: f.op })), sizing: { type: r.sizing.type },
    exit: { ...r.exit, takeProfitPct: r.exit.takeProfitPct != null, stopLossPct: r.exit.stopLossPct != null } });
  if (canonicalRules(strip(base) as unknown as Rules) !== canonicalRules(strip(next) as unknown as Rules)) throw new Error('only learnable numbers may change');
  const inR = (x: number, c: { min: number; max: number }) => x >= c.min - 1e-9 && x <= c.max + 1e-9;
  for (const [i, f] of next.filters.entries()) {
    if (f.value === base.filters[i].value) continue;
    const c = l.filters.find(x => x.metric === f.metric && x.op === f.op);
    if (!c || !inR(f.value, c)) throw new Error(`${f.metric} outside its corridor`);
  }
  if (next.exit.takeProfitPct !== base.exit.takeProfitPct && (!l.takeProfitPct || !inR(next.exit.takeProfitPct!, l.takeProfitPct))) throw new Error('take profit outside its corridor');
  if (next.exit.stopLossPct !== base.exit.stopLossPct && (!l.stopLossPct || !inR(next.exit.stopLossPct!, l.stopLossPct))) throw new Error('stop loss outside its corridor');
  const sz = (r: Rules) => (r.sizing.type === 'fixed_sol' ? r.sizing.sol : r.sizing.pct);
  if (!inR(sz(next), l.size)) throw new Error('size outside its corridor');
}

// ------------------------------------------------------------------ versions

export interface VersionRow { id: number; agent_id: string; version: number; rules_json: string; rules_hash: string; changes_json: string; why: string; explain: string | null;
  stats_json: string; prev: string | null; doc: string | null; entry: string | null; status: string; memo_tx: string | null; ts: number; confirmed_at: number | null; error: string | null }

/** The memo document of a version. entry = sha256(doc). The full rules are not in the memo: replay the diffs over the rules in the agent account. */
export function versionDoc(a: Pick<AgentRow, 'id' | 'agent_pda'>, v: Pick<VersionRow, 'version' | 'rules_hash' | 'changes_json' | 'why' | 'explain' | 'stats_json'>, prev: string) {
  const changes = (JSON.parse(v.changes_json) as Change[]).map(c => [c.key, c.from, c.to]);
  const st = JSON.parse(v.stats_json);
  return canonical({ v: 'cm-learn/1', agent: a.agent_pda, version: v.version, prev, rules: v.rules_hash, changes,
    stats: { trades: st.trades ?? 0, winRatePct: st.winRatePct ?? 0, avgPnlPct: st.avgPnlPct ?? 0 },
    why: v.why.slice(0, 240), explain: v.explain ? sha256Hex(v.explain) : null });
}

const baseOf = (a: AgentRow): Rules => validateRules(JSON.parse(a.compile_json).rules);
const learningAgents = (db: DB) => (db.prepare("SELECT * FROM agents WHERE status IN ('live','paused','stopped') AND agent_pda IS NOT NULL").all() as unknown as AgentRow[])
  .filter(a => { try { return !!baseOf(a).learn; } catch { return false; } });

/** Version 1 (the creator's rules) for every self-learning agent that has none yet. */
export function ensureGenesis(db: DB) {
  for (const a of learningAgents(db)) {
    if (db.prepare('SELECT 1 FROM learn_versions WHERE agent_id = ? AND version = 1').get(a.id)) continue;
    const comp = JSON.parse(a.compile_json);
    db.prepare("INSERT INTO learn_versions (agent_id, version, rules_json, rules_hash, changes_json, why, explain, stats_json, status, ts) VALUES (?,1,?,?,'[]',?,NULL,'{}','queued',?)")
      .run(a.id, comp.onchain.rulesJson, comp.onchain.rulesHash, "Creator's strategy as written in the agent account at launch", Date.now());
  }
}

/** Closed trades of an agent since `since` (ms), with the filter values the buy was decided on. */
export function closedTrades(db: DB, agentId: string, since: number): ClosedTrade[] {
  const rows = db.prepare("SELECT * FROM positions WHERE agent_id = ? AND status = 'closed' AND closed_at > ? AND cost_lamports > 0 ORDER BY closed_at").all(agentId, since) as {
    mint: string; cost_lamports: number; exit_lamports: number | null; peak_value_lamports: number | null; close_reason: string | null; open_tx: string | null; opened_at: number }[];
  return rows.filter(p => !/stopped by the owner/i.test(p.close_reason ?? '')).map(p => {
    const d = (p.open_tx ? db.prepare("SELECT details_json FROM decisions WHERE agent_id = ? AND action = 'buy' AND tx = ? LIMIT 1").get(agentId, p.open_tx) : undefined)
      ?? db.prepare("SELECT details_json FROM decisions WHERE agent_id = ? AND action = 'buy' AND mint = ? AND ts BETWEEN ? AND ? ORDER BY id DESC LIMIT 1").get(agentId, p.mint, p.opened_at - 120_000, p.opened_at + 120_000);
    const metrics: Record<string, number> = {};
    try { for (const c of (JSON.parse((d as { details_json: string } | undefined)?.details_json ?? '{}').checks ?? []) as { metric: string; value: number | null }[]) if (c.value != null) metrics[c.metric] = c.value; } catch { /* no checks */ }
    return { pnlPct: ((p.exit_lamports ?? 0) / p.cost_lamports - 1) * 100, peakPct: p.peak_value_lamports ? (p.peak_value_lamports / p.cost_lamports - 1) * 100 : null, exit: exitKind(p.close_reason), metrics };
  });
}

async function explainWithAi(llm: LlmClient | null, changes: Change[], stats: ReturnType<typeof statsOf>): Promise<string | null> {
  if (!llm?.available()) return null;
  try {
    const out = await llm.complete(ROLE_SENSOR, [
      { role: 'system', content: 'You explain, in at most 2 short plain sentences for a crypto trader, why an automated trading agent changed its own settings. Use only the facts given. No hype, no advice, no emojis.' },
      { role: 'user', content: JSON.stringify({ statsOfLastTrades: stats, changes: changes.map(c => ({ setting: c.label, from: c.from, to: c.to, rule: c.why })) }) },
    ], { maxTokens: 160, timeoutMs: 20_000 });
    const t = out.replace(/\s+/g, ' ').trim().slice(0, 400);
    return t || null;
  } catch { return null; }
}

/**
 * One review round for every self-learning agent: when it is due, compute the statistics of its own closed
 * trades and either queue a new version (changes inside the corridors) or record a review without changes.
 */
export async function reviewAll(db: DB, llm: LlmClient | null, now = Date.now()) {
  const out: Record<string, unknown>[] = [];
  for (const a of learningAgents(db).filter(x => x.status === 'live')) {
    const base = baseOf(a);
    const l = learnOf(base)!;
    const last = db.prepare('SELECT * FROM learn_versions WHERE agent_id = ? ORDER BY version DESC LIMIT 1').get(a.id) as VersionRow | undefined;
    if (!last || last.status !== 'confirmed') continue; // the chain needs the previous version onchain first
    const lastReview = db.prepare('SELECT ts FROM learn_reviews WHERE agent_id = ? ORDER BY id DESC LIMIT 1').get(a.id) as { ts: number } | undefined;
    const since = Math.max(last.version === 1 ? (a.launched_at ?? last.ts) : last.ts, lastReview?.ts ?? 0);
    const trades = closedTrades(db, a.id, since);
    const hours = (now - since) / 3_600_000;
    const due = trades.length >= l.everyTrades || (hours >= l.everyHours && trades.length >= l.minSample);
    if (!due) { out.push({ agent: a.id, due: false, trades: trades.length }); continue; }
    const cur = validateRules(JSON.parse(last.rules_json));
    const { rules, changes } = propose(cur, l, trades);
    const stats = statsOf(trades);
    if (!changes.length) {
      db.prepare('INSERT INTO learn_reviews (agent_id, ts, trades, note, stats_json) VALUES (?,?,?,?,?)').run(a.id, now, trades.length,
        `Reviewed ${trades.length} trades (${stats.winRatePct}% wins, average ${stats.avgPnlPct}%): no change needed`, JSON.stringify(stats));
      out.push({ agent: a.id, due: true, changes: 0 });
      continue;
    }
    assertInsideCorridors(base, rules);
    const rulesJson = canonicalRules(rules);
    const explain = await explainWithAi(llm, changes, stats);
    db.prepare("INSERT INTO learn_versions (agent_id, version, rules_json, rules_hash, changes_json, why, explain, stats_json, status, ts) VALUES (?,?,?,?,?,?,?,?,'queued',?)")
      .run(a.id, last.version + 1, rulesJson, sha256Hex(rulesJson), JSON.stringify(changes), changes.map(c => `${c.label} ${c.from} to ${c.to}: ${c.why}`).join('; '), explain, JSON.stringify(stats), now);
    out.push({ agent: a.id, due: true, changes: changes.length, version: last.version + 1 });
  }
  return out;
}

/** Writes queued versions onchain (one memo each, chained by prev). A version is used only after its memo is confirmed. */
export async function commitVersions(db: DB, max = 10): Promise<Record<string, unknown>> {
  if (!hasExecutor()) return { skipped: 'no executor' };
  // pending: settle by signature status
  for (const p of db.prepare("SELECT * FROM learn_versions WHERE status = 'pending'").all() as unknown as VersionRow[]) {
    const st = await conn().getSignatureStatuses([p.memo_tx!], { searchTransactionHistory: true }).then(r => r.value[0]).catch(() => undefined);
    if (st && !st.err && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) confirmVersion(db, p.id, p.memo_tx!);
    else if (st?.err || Date.now() - p.ts > 180_000) db.prepare("UPDATE learn_versions SET status = 'queued', prev = NULL, doc = NULL, entry = NULL, memo_tx = NULL, error = 'did not land' WHERE id = ?").run(p.id);
  }
  let sent = 0, failed = 0;
  const ex = executor();
  for (const r of db.prepare("SELECT * FROM learn_versions WHERE status = 'queued' ORDER BY agent_id, version LIMIT ?").all(max) as unknown as VersionRow[]) {
    const prevRow = db.prepare('SELECT * FROM learn_versions WHERE agent_id = ? AND version = ?').get(r.agent_id, r.version - 1) as VersionRow | undefined;
    if (r.version > 1 && prevRow?.status !== 'confirmed') continue;
    const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(r.agent_id) as unknown as AgentRow | undefined;
    if (!a) continue;
    const prev = prevRow?.entry ?? ZERO32;
    const doc = versionDoc(a, r, prev);
    const entry = sha256Hex(doc);
    const memo = new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [{ pubkey: ex.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(LEARN_MEMO_PREFIX + doc) });
    try {
      const sig = await sendIxs([memo], [ex], { cuLimit: 250_000, onSigned: sig => db.prepare("UPDATE learn_versions SET status = 'pending', prev = ?, doc = ?, entry = ?, memo_tx = ?, ts = ? WHERE id = ?").run(prev, doc, entry, sig, Date.now(), r.id) });
      confirmVersion(db, r.id, sig);
      sent++;
    } catch (e) {
      failed++;
      const msg = decodeProgramError(e).slice(0, 300);
      db.prepare("UPDATE learn_versions SET status = 'queued', prev = NULL, doc = NULL, entry = NULL, memo_tx = NULL, error = ? WHERE id = ?").run(msg, r.id);
    }
  }
  return { sent, failed };
}

function confirmVersion(db: DB, id: number, sig: string) {
  db.prepare("UPDATE learn_versions SET status = 'confirmed', memo_tx = ?, confirmed_at = ?, error = NULL WHERE id = ?").run(sig, Date.now(), id);
  const v = db.prepare('SELECT * FROM learn_versions WHERE id = ?').get(id) as unknown as VersionRow;
  if (v.version > 1) {
    const ch = JSON.parse(v.changes_json) as Change[];
    logDecision(db, v.agent_id, 'wait', `Self-learning: rules v${v.version} onchain. ${ch.map(c => `${c.label} ${c.from} to ${c.to}`).join(', ')}`, { tx: sig });
  }
  loadActive(db);
}

// ------------------------------------------------------------------ views

export function versionView(v: VersionRow) {
  return {
    version: v.version, at: v.ts, confirmedAt: v.confirmed_at, status: v.status,
    changes: JSON.parse(v.changes_json) as Change[], why: v.why, explain: v.explain, stats: JSON.parse(v.stats_json),
    rulesHash: v.rules_hash, rules: JSON.parse(v.rules_json),
    onchain: { memoTx: v.memo_tx, explorer: v.memo_tx && v.status === 'confirmed' ? explorerTx(v.memo_tx) : null, entry: v.entry, prev: v.prev, doc: v.doc },
  };
}

export function learningView(db: DB, a: AgentRow) {
  const base = baseOf(a);
  if (!base.learn) return { enabled: false };
  const l = learnOf(base)!;
  const versions = (db.prepare('SELECT * FROM learn_versions WHERE agent_id = ? ORDER BY version DESC').all(a.id) as unknown as VersionRow[]).map(versionView);
  const cur = versions.find(v => v.status === 'confirmed');
  const lastReview = db.prepare('SELECT * FROM learn_reviews WHERE agent_id = ? ORDER BY id DESC LIMIT 5').all(a.id) as { ts: number; trades: number; note: string }[];
  const since = Math.max(cur && cur.version > 1 ? cur.at : (a.launched_at ?? 0), lastReview[0]?.ts ?? 0);
  const done = closedTrades(db, a.id, since).length;
  return {
    enabled: true, cadence: { everyTrades: l.everyTrades, everyHours: l.everyHours, minSample: l.minSample },
    corridors: { filters: l.filters.map(f => ({ ...f, label: METRICS[f.metric]?.label ?? f.metric })), takeProfitPct: l.takeProfitPct, stopLossPct: l.stopLossPct, size: { ...l.size, unit: base.sizing.type === 'fixed_sol' ? 'SOL' : '% of bank' } },
    fixed: ['Max position size (onchain cap)', 'Stop loss never looser than the creator\'s', 'Max open positions', 'Trades per hour', 'Slippage', 'Mode (burn / holders) and profit share', 'Withdrawals'],
    baseRulesHash: JSON.parse(a.compile_json).onchain.rulesHash,
    current: cur ? { version: cur.version, rulesHash: cur.rulesHash } : null,
    next: { tradesSinceLast: done, tradesNeeded: l.everyTrades, orAfterHours: l.everyHours, minSample: l.minSample },
    versions, reviews: lastReview.map(r => ({ at: r.ts, trades: r.trades, note: r.note })),
    memo: { program: MEMO_PROGRAM.toBase58(), prefix: LEARN_MEMO_PREFIX.trim(), signer: hasExecutor() ? executor().publicKey.toBase58() : null },
    howTo: { entry: 'sha256(utf8 doc)', chain: 'each memo doc carries prev = entry of the previous version; version 1 has prev = 32 zero bytes', rules: 'apply the changes of every version, in order, to the rules in the agent account; sha256 of the canonical result = rules of that version' },
  };
}

export function lastRun(db: DB) { return JSON.parse(kvGet(db, 'learn_last_run') ?? 'null'); }

export class LearnJobs {
  db: DB; llm: LlmClient | null; timer: NodeJS.Timeout | null = null; busy = false;
  constructor(db: DB, llm: LlmClient | null) { this.db = db; this.llm = llm; }
  start(everyMs = 600_000) {
    learnMigrate(this.db); loadActive(this.db);
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), everyMs);
    setTimeout(() => void this.tick(), 30_000);
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
  async tick() {
    if (this.busy || !learnOn(this.db)) return;
    this.busy = true;
    try {
      ensureGenesis(this.db);
      const reviews = await reviewAll(this.db, this.llm);
      const commit = await commitVersions(this.db);
      kvSet(this.db, 'learn_last_run', JSON.stringify({ at: Date.now(), reviews, commit }));
    } catch (e) { kvSet(this.db, 'learn_last_run', JSON.stringify({ at: Date.now(), error: String((e as Error).message).slice(0, 300) })); }
    finally { this.busy = false; }
  }
}
