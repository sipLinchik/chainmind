// Leaderboard data: equity snapshots per agent (every few minutes) and rankings for the current
// day, all time and new agents. Ranking math lives in economics.ts (pure, unit-tested).
import { PublicKey } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { getSettings } from './settings.ts';
import { rankDaily, rankAllTime, rankNew } from './economics.ts';
import type { AgentPerf, Ranked } from './economics.ts';
import { config } from '../config.ts';
import { conn } from '../chain/conn.ts';
import * as cm from '../chain/program.ts';

export interface EquityNow { equity: bigint; bank: bigint; deposits: bigint }

/** Open positions valued at the last seen price relative to entry (same feed for both). */
export function positionsValue(db: DB, agentId: string): bigint {
  const rows = db.prepare("SELECT cost_lamports, entry_price_usd, last_price_usd, last_value_lamports FROM positions WHERE agent_id = ? AND status = 'open'").all(agentId) as { cost_lamports: number; entry_price_usd: number | null; last_price_usd: number | null; last_value_lamports: number | null }[];
  let v = 0;
  // executable sell value when known (same number the exits use), otherwise feed price vs entry
  for (const r of rows) v += r.last_value_lamports != null ? r.last_value_lamports : r.entry_price_usd && r.last_price_usd != null ? r.cost_lamports * (r.last_price_usd / r.entry_price_usd) : r.cost_lamports;
  return BigInt(Math.max(0, Math.round(v)));
}

export async function equityNow(db: DB, a: AgentRow): Promise<EquityNow> {
  const pos = positionsValue(db, a.id);
  if (config.executionMode === 'paper' || !a.agent_pda) {
    return { equity: BigInt(a.paper_bank) + pos, bank: BigInt(a.paper_bank), deposits: BigInt(a.paper_deposited) };
  }
  const c = conn();
  const [acc, vault, rent0] = await Promise.all([c.getAccountInfo(new PublicKey(a.agent_pda)), c.getBalance(new PublicKey(a.vault!)), c.getMinimumBalanceForRentExemption(0)]);
  const totalIn = acc ? cm.decodeAgent(acc.data).totalIn : 0n;
  const wsol = await c.getBalance(cm.ata(new PublicKey(a.vault!), cm.WSOL_MINT)).catch(() => 0);
  const bank = BigInt(Math.max(0, vault - rent0) + wsol);
  return { equity: bank + pos, bank, deposits: totalIn };
}

export async function snapshotAll(db: DB, now = Date.now()): Promise<number> {
  const agents = db.prepare("SELECT * FROM agents WHERE status = 'live'").all() as unknown as AgentRow[];
  let n = 0;
  for (const a of agents) {
    try {
      const e = await equityNow(db, a);
      db.prepare('INSERT OR REPLACE INTO agent_snapshots (agent_id, ts, equity, bank, deposits_total) VALUES (?,?,?,?,?)').run(a.id, now, Number(e.equity), Number(e.bank), Number(e.deposits));
      n++;
    } catch { /* rpc hiccup: next round */ }
  }
  return n;
}

export function periodStart(now: number, hours: number): number {
  const len = hours * 3_600_000;
  return Math.floor(now / len) * len;
}
export function periodKey(start: number, hours: number): string {
  const iso = new Date(start).toISOString();
  return hours === 24 ? iso.slice(0, 10) : iso.slice(0, 13) + 'h';
}

interface Snap { equity: number; bank: number; deposits_total: number }
const snapAt = (db: DB, id: string, ts: number) => db.prepare('SELECT equity, bank, deposits_total FROM agent_snapshots WHERE agent_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1').get(id, ts) as Snap | undefined;

/**
 * Performance of every launched agent for [start, end]. `end` null = live values now; otherwise
 * values of the last snapshot before `end` (used to settle the daily prize after the period).
 */
export async function perfs(db: DB, start: number, end: number | null): Promise<AgentPerf[]> {
  const agents = db.prepare("SELECT * FROM agents WHERE status IN ('live','paused') AND launched_at IS NOT NULL AND mode != 'private'").all() as unknown as AgentRow[];
  const out: AgentPerf[] = [];
  for (const a of agents) {
    let cur: EquityNow;
    if (end == null) cur = await equityNow(db, a).catch(() => ({ equity: BigInt(a.paper_bank), bank: BigInt(a.paper_bank), deposits: BigInt(a.paper_deposited) }));
    else { const s = snapAt(db, a.id, end); if (!s) continue; cur = { equity: BigInt(s.equity), bank: BigInt(s.bank), deposits: BigInt(s.deposits_total) }; }
    const s0 = snapAt(db, a.id, start);
    const trades = (db.prepare("SELECT COUNT(*) n FROM decisions WHERE agent_id = ? AND action IN ('buy','sell') AND ts >= ? AND ts < ?").get(a.id, start, end ?? Date.now() + 1) as { n: number }).n;
    out.push({
      id: a.id, name: a.name, ticker: a.ticker, mint: a.mint, createdAt: a.created_at, launchedAt: a.launched_at, hidden: !!a.hidden, official: !!a.official,
      equityNow: cur.equity, equityStart: s0 ? BigInt(s0.equity) : 0n,
      depositsInPeriod: cur.deposits - (s0 ? BigInt(s0.deposits_total) : 0n), depositsTotal: cur.deposits,
      bank: cur.bank, tradesInPeriod: trades,
    });
  }
  return out;
}

/** Extra columns for the dashboard table: coin mode, picture, copiers, results of the last 10 closed trades. */
function extras(db: DB, id: string) {
  const a = db.prepare('SELECT mode, image_url FROM agents WHERE id = ?').get(id) as { mode: string; image_url: string } | undefined;
  const copiers = (db.prepare("SELECT COUNT(*) n FROM copies WHERE agent_id = ? AND status = 'active'").get(id) as { n: number }).n;
  const closed = (db.prepare("SELECT exit_lamports - cost_lamports p FROM positions WHERE agent_id = ? AND status = 'closed' AND exit_lamports IS NOT NULL ORDER BY closed_at DESC LIMIT 10").all(id) as { p: number }[]).reverse();
  let acc = 0;
  const spark = closed.map(c => (acc += c.p));
  return { mode: a?.mode ?? 'burn', imageUrl: a?.image_url || null, copiers, spark };
}

const view = (db: DB, r: Ranked) => ({
  rank: r.rank, id: r.id, name: r.name, ticker: r.ticker, mint: r.mint, pnlPct: r.pnlPct, pnlLamports: r.pnlLamports.toString(),
  equityLamports: r.equityNow.toString(), bankLamports: r.bank.toString(), trades: r.tradesInPeriod, eligible: r.eligible, reason: r.reason,
  launchedAt: r.launchedAt, ...(r.official ? { official: true } : {}), ...extras(db, r.id),
});

let lbCache: { at: number; tab: string; data: unknown } | null = null;
export async function leaderboard(db: DB, tab: 'day' | 'all' | 'new', now = Date.now()) {
  if (lbCache && lbCache.tab === tab && now - lbCache.at < 15_000) return lbCache.data;
  const s = getSettings(db);
  const start = periodStart(now, s.periods.prizeHours);
  const p = await perfs(db, start, null);
  const rows = tab === 'day' ? rankDaily(p, s.leaderboard) : tab === 'all' ? rankAllTime(p) : rankNew(p, s.leaderboard, now);
  const data = { tab, periodStart: start, periodEnd: start + s.periods.prizeHours * 3_600_000, thresholds: s.leaderboard, rows: rows.map(r => view(db, r)) };
  lbCache = { at: now, tab, data };
  return data;
}
