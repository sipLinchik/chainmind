// Platform-wide numbers for the dashboard home (KPI cards, PnL chart, fee flow). Everything is read
// from the database (snapshots, decisions, economy events, ledger): no estimates, no placeholders.
// Empty platform = zeros and empty series; the UI shows empty states for them.
import type { DB } from '../db.ts';
import { getSettings } from './settings.ts';
import { periodStart } from './leaderboard.ts';

export type StatsPeriod = 'hours' | 'week' | 'month';
const H = 3_600_000, D = 24 * H;

interface Snap { equity: number; deposits_total: number }
const snapAt = (db: DB, id: string, ts: number) =>
  db.prepare('SELECT equity, deposits_total FROM agent_snapshots WHERE agent_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1').get(id, ts) as Snap | undefined;

/** Buckets of the chart: 8 x 3h (last 24h), 8 days (this week incl. today), 5 weeks (this month). */
export function buckets(period: StatsPeriod, now: number): { label: string; start: number; end: number }[] {
  const out: { label: string; start: number; end: number }[] = [];
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  if (period === 'hours') {
    const end = Math.ceil(now / (3 * H)) * 3 * H;
    for (let i = 7; i >= 0; i--) { const s = end - (i + 1) * 3 * H; out.push({ label: `${String(new Date(s).getUTCHours()).padStart(2, '0')}h`, start: s, end: s + 3 * H }); }
  } else if (period === 'week') {
    const today = Math.floor(now / D) * D;
    for (let i = 7; i >= 0; i--) { const s = today - i * D; const d = new Date(s); out.push({ label: `${mon[d.getUTCMonth()]} ${d.getUTCDate()}`, start: s, end: s + D }); }
  } else {
    const d = new Date(now); const m0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); const m1 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    for (let s = m0, w = 1; s < m1 && s <= now; s += 7 * D, w++) out.push({ label: `Wk ${w}`, start: s, end: Math.min(s + 7 * D, m1) });
  }
  return out;
}

export function platformStats(db: DB, period: StatsPeriod, now = Date.now()) {
  const s = getSettings(db);
  const day = periodStart(now, 24), yday = day - D;
  const pub = "a.hidden = 0 AND a.mode != 'private'";
  const n = (sql: string, ...p: (number | string)[]) => Number((db.prepare(sql).get(...p) as { n: number | null }).n ?? 0);

  const live = n(`SELECT COUNT(*) n FROM agents a WHERE ${pub} AND a.status = 'live'`);
  const launchedIn = (a: number, b: number) => n(`SELECT COUNT(*) n FROM agents a WHERE ${pub} AND a.launched_at >= ? AND a.launched_at < ?`, a, b);
  const decisionsIn = (actions: string, a: number, b: number) => n(`SELECT COUNT(*) n FROM decisions d JOIN agents a ON a.id = d.agent_id WHERE ${pub} AND d.action IN (${actions}) AND d.ts >= ? AND d.ts < ?`, a, b);
  const econIn = (kinds: string, a: number, b: number) => n(`SELECT COALESCE(SUM(e.lamports),0) n FROM economy_events e JOIN agents a ON a.id = e.agent_id WHERE ${pub} AND e.kind IN (${kinds}) AND e.ts >= ? AND e.ts < ?`, a, b);
  const BUY = "'buyback','prize_buyback'";

  // PnL of all public launched agents per bucket: equity change minus deposits (same math as the leaderboard)
  const agents = db.prepare(`SELECT a.id FROM agents a WHERE ${pub} AND a.launched_at IS NOT NULL AND a.status IN ('live','paused','stopped')`).all() as { id: string }[];
  const rows = buckets(period, now).map(b => {
    let pnl = 0;
    const end = Math.min(b.end, now);
    for (const a of agents) {
      const e = snapAt(db, a.id, end); if (!e) continue;
      const st = snapAt(db, a.id, b.start);
      pnl += (e.equity - (st?.equity ?? 0)) - (e.deposits_total - (st?.deposits_total ?? 0));
    }
    return { label: b.label, start: b.start, end: b.end, pnlLamports: pnl, trades: decisionsIn("'buy','sell'", b.start, b.end) };
  });

  return {
    now, dayStart: day, period,
    agents: { live, launchedToday: launchedIn(day, now + 1), launchedYesterday: launchedIn(yday, day) },
    trades: { today: decisionsIn("'buy','sell'", day, now + 1), yesterday: decisionsIn("'buy','sell'", yday, day), skippedToday: decisionsIn("'skip'", day, now + 1) },
    buyback: {
      todayLamports: econIn(BUY, day, now + 1), yesterdayLamports: econIn(BUY, yday, day),
      allTimeLamports: econIn(BUY, 0, now + 1),
      holdersPaidLamports: econIn("'holders_payout'", 0, now + 1),
      holdersPaidTodayLamports: econIn("'holders_payout'", day, now + 1), holdersPaidYesterdayLamports: econIn("'holders_payout'", yday, day),
      platformTokenBurnLamports: -n("SELECT COALESCE(SUM(lamports),0) n FROM platform_ledger WHERE kind = 'platform_burn' AND lamports < 0"),
    },
    pnl: { period, rows },
    economics: { fees: s.fees, platformSplit: s.platformSplit, profitShareBps: s.profitShareBps },
  };
}
