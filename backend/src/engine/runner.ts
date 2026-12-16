// Agent loop: runs continuously while the bank has money, logs every decision with a reason,
// waits for a top-up when the bank is empty (no "death").
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { logDecision } from '../db.ts';
import type { Market } from '../data/market.ts';
import type { Trader } from './trader.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { validateRules, onchainLimits } from '../strategy/rules.ts';
import type { Rules } from '../strategy/rules.ts';
import { evaluateEntry, exitReason, neededMetrics, sizeLamports } from './evaluate.ts';
import { runSensor } from './sensors.ts';
import { SENSORS } from '../strategy/catalog.ts';
import { config } from '../config.ts';
import { getSettings } from '../platform/settings.ts';
import { withLane } from '../data/jupiter.ts';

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
const fmtSol = (l: bigint | number) => `${(Number(l) / 1e9).toFixed(4)} SOL`;

export function rulesOf(a: AgentRow): Rules {
  return validateRules(JSON.parse(a.compile_json).rules);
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
      try {
        const fill = await trader.sell(a, p.mint, BigInt(p.qty), rules.limits.slippageBps);
        db.prepare("UPDATE positions SET status = 'closed', closed_at = ?, exit_lamports = ?, close_tx = ?, close_reason = ? WHERE id = ?").run(now(), Number(fill.lamports), fill.tx, why, p.id);
        const pnl = Number(fill.lamports) - p.cost_lamports;
        logDecision(db, a.id, 'sell', `${why}. PnL ${pnl >= 0 ? '+' : '-'}${fmtSol(Math.abs(pnl))}`, { mint: p.mint, symbol: p.symbol ?? undefined, tx: fill.tx ?? undefined, details: { route: fill.route, out: fill.lamports.toString(), cost: String(p.cost_lamports) } });
        try { d.onTrade?.({ agent: a, side: 'sell', mint: p.mint, symbol: p.symbol, lamports: fill.lamports, qty: BigInt(p.qty), tx: fill.tx }); } catch { /* copier logs its own errors */ }
      } catch (e) {
        logDecision(db, a.id, 'error', `Sell failed: ${String((e as Error).message).slice(0, 200)}`, { mint: p.mint });
      }
    }
  });

  // 2) bank
  const bank = await trader.bank(a);
  const minBank = d.minBank ?? config.minBankLamports;
  if (bank < minBank) {
    if (a.run_state !== 'waiting_funds') { setState('waiting_funds'); logDecision(db, a.id, 'wait', `Bank ${fmtSol(bank)} is below ${fmtSol(minBank)}: waiting for a top-up`); }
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
  const cands = await market.candidates(rules, lastTick).catch(e => {
    if (!isBusy(e)) logDecision(db, a.id, 'error', `Feed error: ${String((e as Error).message).slice(0, 150)}`);
    return [];
  });
  const needed = neededMetrics(rules);
  let processed = 0;
  let slots = rules.limits.maxOpenPositions - openCount;
  let free = bank;
  const entryStart = Date.now();
  for (const cand of cands) {
    if (slots <= 0 || processed >= (d.maxCandidatesPerTick ?? 8)) break;
    // time budget: one slow agent must not hold the whole scheduler (the rest waits for the next tick)
    if (Date.now() - entryStart > ENTRY_BUDGET_MS) break;
    const seen = db.prepare('INSERT OR IGNORE INTO seen (agent_id, mint, ts) VALUES (?,?,?)').run(a.id, cand.mint, now());
    if (seen.changes === 0) continue;
    processed++;
    let snapErr: unknown = null;
    const snap = await market.snapshot(cand.mint, needed, cand).catch(e => { snapErr = e; return null; });
    if (!snap) {
      // data providers are saturated right now: not a verdict on the coin, look at it again next tick
      if (isBusy(snapErr)) { db.prepare('DELETE FROM seen WHERE agent_id = ? AND mint = ?').run(a.id, cand.mint); break; }
      logDecision(db, a.id, 'skip', 'No data: token lookup failed', { mint: cand.mint }); continue;
    }
    const symbol = snap.symbol ?? undefined;
    const v = evaluateEntry(rules, snap);
    // brand-new coins are often not indexed yet: retry a few ticks before a final "no data" skip
    if (!v.pass && /^No data/.test(v.reason) && cand.source === 'pumpfun_new') {
      const key = `${a.id}:${cand.mint}`;
      const n = (retries.get(key) ?? 0) + 1;
      if (n <= 3) { retries.set(key, n); db.prepare('DELETE FROM seen WHERE agent_id = ? AND mint = ?').run(a.id, cand.mint); continue; }
      retries.delete(key);
    }
    if (!v.pass) { logDecision(db, a.id, 'skip', v.reason, { mint: cand.mint, symbol, details: { checks: v.checks } }); continue; }
    // AI sensors: can only veto
    let vetoed: string | null = null;
    for (const s of rules.sensors) {
      const ans = await runSensor(d.llm, s, snap, cand.tweet);
      if (ans !== 'yes') { vetoed = `AI check "${SENSORS[s.id].label}" answered ${ans === 'no' ? 'no' : 'unavailable'}`; break; }
    }
    if (vetoed) { logDecision(db, a.id, 'skip', vetoed, { mint: cand.mint, symbol }); continue; }
    const size = sizeLamports(rules, free);
    if (size <= 0n || size > free) { logDecision(db, a.id, 'skip', `Not enough bank for the position size (${fmtSol(free)})`, { mint: cand.mint, symbol }); continue; }
    try {
      const lim = onchainLimits(rules);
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
      logDecision(db, a.id, 'buy', `${v.reason}. Bought for ${fmtSol(fill.lamports)}`, { mint: cand.mint, symbol, tx: fill.tx ?? undefined, details: { checks: v.checks, route: fill.route, qty: fill.qty.toString() } });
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
      const privOff = getSettings(this.deps.db).hiddenFeatures.privateAgents === 'off';
      const agents = (this.deps.db.prepare("SELECT * FROM agents WHERE status = 'live'").all() as unknown as AgentRow[]).filter(a => !(privOff && a.mode === 'private'));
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
