// Agent loop: runs continuously while the bank has money, logs every decision with a reason,
// waits for a top-up when the bank is empty (no "death").
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { logDecision } from '../db.ts';
import type { Market } from '../data/market.ts';
import type { Candidate } from '../data/types.ts';
import type { Trader } from './trader.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { validateRules, onchainLimits } from '../strategy/rules.ts';
import type { Rules } from '../strategy/rules.ts';
import { evaluateEntry, exitReason, neededMetrics, sizeLamports } from './evaluate.ts';
import { runSensorDetailed } from './sensors.ts';
import { SENSORS } from '../strategy/catalog.ts';
import { config } from '../config.ts';
import { getSettings } from '../platform/settings.ts';
import { withLane } from '../data/jupiter.ts';
import { EXPENSIVE_METRICS } from '../data/market.ts';
import { hiveOn, rugMarkOf } from '../hive/hive.ts';
import { effectiveRules } from '../learn/learn.ts';

/** how many candidates needed on-chain lookups vs were settled by the cheap rules alone (admin monitor) */
export const snapStats = { expensive: 0, savedExpensive: 0 };

/** Scheduler liveness for /v1/health/deep and the watchdog. */
export const schedulerStats = { startedAt: 0, lastTickAt: 0, lastTickMs: 0, maxTickMs: 0, agents: 0, ticks: 0, overlaps: 0, tickErrors: 0, exitChecks: 0, exitChecksFailed: 0 };

export interface TradeEvent { agent: AgentRow; side: 'buy' | 'sell'; mint: string; symbol: string | null; lamports: bigint; qty: bigint; tx: string | null }
export interface RunnerDeps { db: DB; market: Market; trader: Trader; llm: LlmClient; minBank?: bigint; maxCandidatesPerTick?: number; now?: () => number;
  /** called after every agent fill (copy trading hooks in here); errors never affect the agent */
  onTrade?: (e: TradeEvent) => void }

interface PositionRow { id: number; mint: string; symbol: string | null; qty: string; cost_lamports: number; entry_price_usd: number | null; peak_price_usd: number | null; opened_at: number;
  last_value_lamports: number | null; peak_value_lamports: number | null; no_route_ticks: number | null }
/** ~5 minutes at the default 15 s tick */
export const NO_ROUTE_WRITE_OFF_TICKS = 20;
/** max time an agent spends on new candidates per tick */
const ENTRY_BUDGET_MS = Math.max(5_000, config.tickMs * 1.5);

/** Rate limit / saturated queue of a data provider: transient, retried next tick, never logged as a verdict. */
export const isBusy = (e: unknown) => /_busy\b|jupiter_429|jupiter_5\d\d/.test(String((e as Error)?.message ?? e ?? ''));

const retries = new Map<string, number>();

// A brand-new coin is seen at age ~0: rules like "older than 5 min", "at least 40 holders", "liquidity above $5k"
// cannot pass yet but may pass minutes later. Such coins are looked at again while they are still young enough.
// metric -> the op that time can still satisfy
const GROWS: Record<string, 'gte' | 'gt'> = {
  token_age_min: 'gte', holders: 'gte', liquidity_usd: 'gte', mcap_usd: 'gte', volume_5m_usd: 'gte', volume_1h_usd: 'gte',
  volume_24h_usd: 'gte', bonding_progress_pct: 'gte', organic_score: 'gte', calls_count: 'gte',
};
export const REVISIT_EVERY_MS = 60_000;
const REVISIT_DEFAULT_MAX_AGE_MIN = 60;
type Revisit = { due: number; until: number; times: number; cand: any };
export const revisits = new Map<string, Map<string, Revisit>>();
/** true when the failed check is one that time can still satisfy (e.g. holders 12 now, rule needs >= 40) */
/** first look at a brand-new coin far below a growing threshold: one more look after this long (then dropped if still far below) */
export const FIRST_LOOK_RETRY_MS = 5 * 60_000;
export function canPassLater(rules: Rules, checks: { metric: string; value: number | null; ok: boolean }[], firstLook = false): number | null {
  const failed = checks.find(c => !c.ok);
  if (!failed || failed.value == null || !GROWS[failed.metric]) return null;
  const f = rules.filters.find(x => x.metric === failed.metric && (x.op === 'gte' || x.op === 'gt'));
  if (!f) return null;
  const need = Number(f.value);
  // age is exact: look again right when the coin is old enough
  if (failed.metric === 'token_age_min') return Math.max(REVISIT_EVERY_MS, (need - failed.value) * 60_000 + 5_000);
  // other metrics: coins already at a quarter of the threshold are looked at again every few minutes.
  // A coin seen at age ~0 almost always has 1-4 holders: it gets one more look after 5 minutes (while the
  // strategy's age window allows it) and is dropped if it is still far below. Lookups are batched per tick.
  if (failed.value >= need * 0.25) return REVISIT_EVERY_MS * 2;
  return firstLook && maxAgeMin(rules) * 60_000 > FIRST_LOOK_RETRY_MS * 2 ? FIRST_LOOK_RETRY_MS : null;
}
const REVISIT_MAX_TIMES = 5;
const REVISIT_PER_TICK = 3;
const REVISIT_MAX_PER_AGENT = 200;
/** youngest-coin window of the strategy: the max age rule, else 60 min */
export function maxAgeMin(rules: Rules): number {
  const f = rules.filters.find(x => x.metric === 'token_age_min' && (x.op === 'lte' || x.op === 'lt'));
  return f ? Number(f.value) : REVISIT_DEFAULT_MAX_AGE_MIN;
}
const fmtSol = (l: bigint | number) => `${(Number(l) / 1e9).toFixed(4)} SOL`;

/** Rules written at launch (the onchain record). */
export function baseRulesOf(a: AgentRow): Rules {
  return validateRules(JSON.parse(a.compile_json).rules);
}
/** Rules the agent trades by now: a self-learning agent uses its latest version confirmed onchain. */
export function rulesOf(a: AgentRow): Rules {
  return effectiveRules(a, baseRulesOf(a));
}

export async function tickAgent(a: AgentRow, d: RunnerDeps): Promise<void> {
  const { db, market, trader } = d;
  const now = d.now ?? Date.now;
  const setState = (s: string, err: string | null = null) => {
    db.prepare('UPDATE agents SET run_state = ?, error = ?, updated_at = ? WHERE id = ?').run(s, err, now(), a.id);
    a.run_state = s;
  };
  if (a.admin_paused) { if (a.run_state !== 'paused') { setState('paused'); logDecision(db, a.id, 'wait', 'Trading paused by admin (funds untouched)'); } return; }
  const rules = rulesOf(a);

  // 1) exits first. Decided on the executable sell quote (what the position really sells for), so a
  // "Take profit" can never be logged with a negative PnL. The feed price is only a fallback.
  const open = db.prepare("SELECT * FROM positions WHERE agent_id = ? AND status = 'open'").all(a.id) as unknown as PositionRow[];
  if (open.length) await withLane('exit', async () => {
    const prices = await market.pricesUsd(open.map(p => p.mint)).catch(() => ({} as Record<string, number>));
    for (const p of open) {
      const px = prices[p.mint] ?? 0;
      let why: string | null;
      let value: bigint | null | undefined;
      if (trader.value) {
        try { value = await trader.value(a, p.mint, BigInt(p.qty), rules.limits.slippageBps); schedulerStats.exitChecks++; }
        catch { schedulerStats.exitChecksFailed++; continue; } // transient (rate limit / timeout): decide next tick, never on a stale feed
      }
      if (value === null) {
        // no route right now (e.g. the coin is migrating): never sell for 0, retry; write off after a while
        const n = (p.no_route_ticks ?? 0) + 1;
        db.prepare('UPDATE positions SET no_route_ticks = ? WHERE id = ?').run(n, p.id);
        if (n === 1) logDecision(db, a.id, 'wait', 'No route to sell right now: holding and retrying', { mint: p.mint, symbol: p.symbol ?? undefined });
        if (n < NO_ROUTE_WRITE_OFF_TICKS) continue;
        db.prepare("UPDATE positions SET status = 'closed', closed_at = ?, exit_lamports = 0, close_reason = ? WHERE id = ?").run(now(), 'No route to sell: written off', p.id);
        logDecision(db, a.id, 'sell', `No route to sell after ${n} checks: written off. PnL -${fmtSol(p.cost_lamports)}`, { mint: p.mint, symbol: p.symbol ?? undefined });
        continue;
      }
      if (value !== undefined) {
        // the same entry / peak logic, measured in lamports of the position
        const cur = Number(value);
        const peak = Math.max(p.peak_value_lamports ?? p.cost_lamports, cur);
        db.prepare('UPDATE positions SET last_price_usd = ?, peak_price_usd = MAX(COALESCE(peak_price_usd, 0), ?), last_value_lamports = ?, peak_value_lamports = ?, no_route_ticks = 0 WHERE id = ?')
          .run(px || null, px || 0, cur, peak, p.id);
        why = exitReason(rules, { entryPriceUsd: p.cost_lamports, peakPriceUsd: peak, openedAt: p.opened_at }, cur, now());
      } else {
        const peak = Math.max(p.peak_price_usd ?? 0, px);
        db.prepare('UPDATE positions SET last_price_usd = ?, peak_price_usd = ? WHERE id = ?').run(px || null, peak || null, p.id);
        why = exitReason(rules, { entryPriceUsd: p.entry_price_usd ?? 0, peakPriceUsd: peak, openedAt: p.opened_at }, px, now());
      }
      if (!why) continue;
      // Proof of Mind: what the exit was decided on
      const exitPom = { input: { position: { mint: p.mint, qty: p.qty, costLamports: p.cost_lamports, valueLamports: value != null ? value.toString() : null,
        peakValueLamports: p.peak_value_lamports, entryPriceUsd: p.entry_price_usd, openedAt: p.opened_at }, priceUsd: px || null },
        model: null, rules: { exit: why, exitRules: rules.exit } };
      try {
        let fill;
        try { fill = await trader.sell(a, p.mint, BigInt(p.qty), rules.limits.slippageBps); }
        catch (e) {
          // the sale may have landed earlier without being booked (restart / confirmation timeout): book that one
          const landed = await trader.reconcileSell?.(a, p.mint, BigInt(p.qty), p.opened_at).catch(() => null);
          if (!landed) throw e;
          fill = landed;
        }
        db.prepare("UPDATE positions SET status = 'closed', closed_at = ?, exit_lamports = ?, close_tx = ?, close_reason = ? WHERE id = ?").run(now(), Number(fill.lamports), fill.tx, why, p.id);
        const pnl = Number(fill.lamports) - p.cost_lamports;
        logDecision(db, a.id, 'sell', `${why}. PnL ${pnl >= 0 ? '+' : '-'}${fmtSol(Math.abs(pnl))}`, { mint: p.mint, symbol: p.symbol ?? undefined, tx: fill.tx ?? undefined, details: { route: fill.route, out: fill.lamports.toString(), cost: String(p.cost_lamports) }, pom: exitPom });
        try { d.onTrade?.({ agent: a, side: 'sell', mint: p.mint, symbol: p.symbol, lamports: fill.lamports, qty: BigInt(p.qty), tx: fill.tx }); } catch { /* copier logs its own errors */ }
      } catch (e) {
        logDecision(db, a.id, 'error', `Sell failed: ${String((e as Error).message).slice(0, 200)}`, { mint: p.mint });
      }
    }
  });

  // 2) bank
  const bank = await trader.bank(a);
  // the official $CHAINMIND trader starts at its own threshold (admin > settings > chainmindTrader)
  const minBank = a.official ? BigInt(getSettings(db).chainmindTrader.minBankLamports) : d.minBank ?? config.minBankLamports;
  if (bank < minBank) {
    if (a.run_state !== 'waiting_funds') {
      setState('waiting_funds');
      logDecision(db, a.id, 'wait', a.official
        ? `Bank ${fmtSol(bank)} is below ${fmtSol(minBank)}: waiting for $CHAINMIND creator fees (80% of them fund this bank)`
        : `Bank ${fmtSol(bank)} is below ${fmtSol(minBank)}: waiting for a top-up`);
    }
    return;
  }
  if (a.run_state !== 'running') setState('running');

  const openCount = (db.prepare("SELECT COUNT(*) n FROM positions WHERE agent_id = ? AND status = 'open'").get(a.id) as { n: number }).n;
  if (openCount >= rules.limits.maxOpenPositions) return;
  if (rules.limits.maxTradesPerHour) {
    const n = (db.prepare("SELECT COUNT(*) n FROM decisions WHERE agent_id = ? AND action = 'buy' AND ts > ?").get(a.id, now() - 3_600_000) as { n: number }).n;
    if (n >= rules.limits.maxTradesPerHour) return;
  }

  // 3) entries
  const lastTick = Number((db.prepare('SELECT MAX(ts) t FROM seen WHERE agent_id = ?').get(a.id) as { t: number | null }).t ?? now() - 600_000);
  const cands: Candidate[] = await market.candidates(rules, lastTick).catch((e): Candidate[] => {
    if (!isBusy(e)) logDecision(db, a.id, 'error', `Feed error: ${String((e as Error).message).slice(0, 150)}`);
    return [];
  });
  // coins that were too young/small earlier and are due for another look go first
  const rv = revisits.get(a.id) ?? new Map<string, Revisit>();
  revisits.set(a.id, rv);
  const due: any[] = [];
  for (const [mint, r] of rv) {
    if (now() >= r.until) { rv.delete(mint); continue; }
    if (r.due <= now() && due.length < REVISIT_PER_TICK) due.push({ ...r.cand, revisit: true });
  }
  // never mutate the feed array (it can be a shared cached list)
  const queue: Candidate[] = [...due, ...cands];
  const needed = neededMetrics(rules);
  const cheapFilters = rules.filters.filter(f => !EXPENSIVE_METRICS.has(f.metric));
  const cheap = cheapFilters.length < rules.filters.length
    ? { rules: { ...rules, filters: cheapFilters }, needed: new Set(cheapFilters.map(f => f.metric)) } : null;
  let processed = 0;
  let slots = rules.limits.maxOpenPositions - openCount;
  let free = bank;
  const entryStart = Date.now();
  for (const cand of queue) {
    if (slots <= 0 || processed >= (d.maxCandidatesPerTick ?? 8)) break;
    // time budget: one slow agent must not hold the whole scheduler (the rest waits for the next tick)
    if (Date.now() - entryStart > ENTRY_BUDGET_MS) break;
    const isRevisit = !!(cand as any).revisit;
    if (!isRevisit) {
      const seen = db.prepare('INSERT OR IGNORE INTO seen (agent_id, mint, ts) VALUES (?,?,?)').run(a.id, cand.mint, now());
      if (seen.changes === 0) continue;
    }
    processed++;
    let snapErr: unknown = null;
    // cheap rules first (feed data); on-chain lookups (launch analysis, holders) only for coins that passed them
    let snap = await market.snapshot(cand.mint, cheap ? cheap.needed : needed, cand).catch(e => { snapErr = e; return null; });
    let cheapFailed = false;
    if (snap && cheap && evaluateEntry(cheap.rules, snap).pass) {
      snapStats.expensive++;
      snap = await market.snapshot(cand.mint, needed, cand).catch(e => { snapErr = e; return null; });
    } else if (snap && cheap) { snapStats.savedExpensive++; cheapFailed = true; }
    if (!snap) {
      // data providers are saturated right now: not a verdict on the coin, look at it again next tick
      if (isBusy(snapErr)) { db.prepare('DELETE FROM seen WHERE agent_id = ? AND mint = ?').run(a.id, cand.mint); break; }
      logDecision(db, a.id, 'skip', 'No data: token lookup failed', { mint: cand.mint }); continue;
    }
    const symbol = snap.symbol ?? undefined;
    // Hive Memory: a creator that rugged a coin before is skipped by every trader, whatever its rules say
    if (hiveOn(db)) {
      const hm = rugMarkOf(db, snap.dev);
      if (hm) {
        rv.delete(cand.mint);
        logDecision(db, a.id, 'skip', `Skipped: dev in Hive Memory (rugged ${hm.symbol ? `$${hm.symbol}` : 'a coin'} before)`, { mint: cand.mint, symbol,
          details: { hive: { dev: snap.dev, kind: hm.kind, mint: hm.mint } }, pom: { input: { source: cand.source, dev: snap.dev }, rules: { pass: false, verdict: 'dev in Hive Memory', hive: hm } } });
        continue;
      }
    }
    const v = evaluateEntry(cheapFailed && cheap ? cheap.rules : rules, snap);
    // Proof of Mind: the market snapshot the agent decided on and the verdict of its rules
    const seenIn = { source: cand.source, revisit: isRevisit, snapshot: { mint: snap.mint, symbol: snap.symbol, name: snap.name, launchpad: snap.launchpad,
      priceUsd: snap.priceUsd, createdAt: snap.createdAt, fetchedAt: snap.fetchedAt, metrics: snap.metrics, missing: snap.missing } };
    const verdict = { pass: v.pass, verdict: v.reason, checks: v.checks, cheapOnly: cheapFailed };
    // brand-new coins are often not indexed yet: retry a few ticks before a final "no data" skip
    if (!v.pass && /^No data/.test(v.reason) && cand.source === 'pumpfun_new') {
      const key = `${a.id}:${cand.mint}`;
      const n = (retries.get(key) ?? 0) + 1;
      if (n <= 3) { retries.set(key, n); db.prepare('DELETE FROM seen WHERE agent_id = ? AND mint = ?').run(a.id, cand.mint); continue; }
      retries.delete(key);
    }
    if (!v.pass) {
      const prev = rv.get(cand.mint);
      const wait = cand.source === 'pumpfun_new' ? canPassLater(rules, v.checks, !prev) : null;
      const age = snap.metrics.token_age_min;
      const until = age != null ? now() + (maxAgeMin(rules) - age) * 60_000 : 0;
      const times = (prev?.times ?? 0) + 1;
      if (wait != null && until > now() + wait && times <= REVISIT_MAX_TIMES && (prev || rv.size < REVISIT_MAX_PER_AGENT)) {
        rv.set(cand.mint, { due: now() + wait * 2 ** Math.max(0, times - 2), until, times, cand: { ...cand, revisit: undefined } });
        // one log line per coin: the first look (later looks only log when the coin passes)
        if (!prev) logDecision(db, a.id, 'skip', `${v.reason} (will look again while it is young)`, { mint: cand.mint, symbol, details: { checks: v.checks }, pom: { input: seenIn, rules: { ...verdict, lookAgainInMs: wait } } });
        continue;
      }
      rv.delete(cand.mint);
      if (!prev) logDecision(db, a.id, 'skip', v.reason, { mint: cand.mint, symbol, details: { checks: v.checks }, pom: { input: seenIn, rules: verdict } });
      continue;
    }
    rv.delete(cand.mint);
    // AI sensors: can only veto
    let vetoed: string | null = null;
    const answers: Awaited<ReturnType<typeof runSensorDetailed>>[] = [];
    for (const s of rules.sensors) {
      const r = await runSensorDetailed(d.llm, s, snap, cand.tweet);
      answers.push(r);
      if (r.answer !== 'yes') { vetoed = `AI check "${SENSORS[s.id].label}" answered ${r.answer === 'no' ? 'no' : 'unavailable'}`; break; }
    }
    const modelOut = answers.length ? { sensors: answers } : null;
    if (vetoed) { logDecision(db, a.id, 'skip', vetoed, { mint: cand.mint, symbol, pom: { input: seenIn, model: modelOut, rules: { ...verdict, veto: vetoed } } }); continue; }
    const size = sizeLamports(rules, free);
    if (size <= 0n || size > free) { logDecision(db, a.id, 'skip', `Not enough bank for the position size (${fmtSol(free)})`, { mint: cand.mint, symbol, pom: { input: { ...seenIn, bankLamports: free.toString() }, model: modelOut, rules: verdict } }); continue; }
    try {
      // the onchain cap comes from the rules written at launch (a learned size is always at or below it)
      const lim = onchainLimits(baseRulesOf(a));
      const fill = await trader.buy(a, cand.mint, size, rules.limits.slippageBps, lim.maxTradeLamports);
      if (fill.qty <= 0n) throw new Error('no tokens received');
      // entry price from the actual fill (same units as the exit price feed), fallback: feed price
      let entry = snap.priceUsd;
      try {
        const [solUsd, px] = await Promise.all([market.solUsd(), market.pricesUsd([cand.mint])]);
        if (snap.decimals != null && solUsd > 0) entry = (Number(fill.lamports) / 1e9 * solUsd) / (Number(fill.qty) / 10 ** snap.decimals);
        else if (px[cand.mint]) entry = px[cand.mint];
      } catch { /* keep feed price */ }
      snap.priceUsd = entry;
      db.prepare("INSERT INTO positions (agent_id, mint, symbol, qty, cost_lamports, entry_price_usd, peak_price_usd, last_price_usd, opened_at, status, open_tx) VALUES (?,?,?,?,?,?,?,?,?,'open',?)")
        .run(a.id, cand.mint, symbol ?? null, fill.qty.toString(), Number(fill.lamports), snap.priceUsd, snap.priceUsd, snap.priceUsd, now(), fill.tx);
      logDecision(db, a.id, 'buy', `${v.reason}. Bought for ${fmtSol(fill.lamports)}`, { mint: cand.mint, symbol, tx: fill.tx ?? undefined, details: { checks: v.checks, route: fill.route, qty: fill.qty.toString(), lamports: fill.lamports.toString() },
        pom: { input: { ...seenIn, bankLamports: free.toString(), sizeLamports: size.toString() }, model: modelOut, rules: verdict } });
      try { d.onTrade?.({ agent: a, side: 'buy', mint: cand.mint, symbol: symbol ?? null, lamports: fill.lamports, qty: fill.qty, tx: fill.tx }); } catch { /* copier logs its own errors */ }
      slots--; free -= fill.lamports;
    } catch (e) {
      // no route yet (brand-new coin not routable) is a market fact, not a platform error (errors feed the alerts)
      if (/jupiter_400_/.test(String((e as Error)?.message))) logDecision(db, a.id, 'skip', 'No route to buy this coin yet', { mint: cand.mint, symbol });
      else if (isBusy(e)) db.prepare('DELETE FROM seen WHERE agent_id = ? AND mint = ?').run(a.id, cand.mint);
      else logDecision(db, a.id, 'error', `Buy failed: ${String((e as Error).message).slice(0, 200)}`, { mint: cand.mint, symbol });
    }
  }
}

/** Hash of a batch of decisions (committed on-chain hourly via LogDecisions). */
export function batchHash(rows: { id: number; ts: number; action: string; mint: string | null; reason: string; tx: string | null }[]): Buffer {
  const h = createHash('sha256');
  for (const r of rows) h.update(JSON.stringify([r.id, r.ts, r.action, r.mint, r.reason, r.tx]) + '\n');
  return h.digest();
}

export class AgentScheduler {
  deps: RunnerDeps;
  timer: NodeJS.Timeout | null = null;
  busy = false;
  constructor(deps: RunnerDeps) { this.deps = deps; }
  start(intervalMs = config.tickMs) {
    if (this.timer) return;
    schedulerStats.startedAt = Date.now();
    this.timer = setInterval(() => void this.tickAll(), intervalMs);
    void this.tickAll();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
  async tickAll() {
    if (this.busy) { schedulerStats.overlaps++; return; }
    this.busy = true;
    const t0 = Date.now();
    try {
      // private agents only trade while their update is not switched off (off = it does not exist,
      // and the owner could not see or stop it)
      const hf = getSettings(this.deps.db).hiddenFeatures;
      const privOff = hf.privateAgents === 'off';
      // the official $CHAINMIND trader trades in "admin" (live check before release) and "on"
      const officialOff = hf.chainmindTrader === 'off';
      const agents = (this.deps.db.prepare("SELECT * FROM agents WHERE status = 'live'").all() as unknown as AgentRow[])
        .filter(a => !(privOff && a.mode === 'private') && !(officialOff && a.official));
      await Promise.all(agents.map(a => tickAgent(a, this.deps).catch(e => {
        schedulerStats.tickErrors++;
        logDecision(this.deps.db, a.id, 'error', `Tick failed: ${String((e as Error).message).slice(0, 200)}`);
      })));
      schedulerStats.agents = agents.length;
    } finally {
      this.busy = false;
      const ms = Date.now() - t0;
      Object.assign(schedulerStats, { lastTickAt: Date.now(), lastTickMs: ms, maxTickMs: Math.max(schedulerStats.maxTickMs, ms), ticks: schedulerStats.ticks + 1 });
    }
  }
}

export const agentIdKey = (a: AgentRow) => new PublicKey(a.mint ?? a.id);
