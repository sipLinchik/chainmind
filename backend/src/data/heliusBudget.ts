// Helius credit accounting: every request that reaches Helius (RPC fallback, Enhanced Transactions,
// Wallet API) is counted per UTC day and method, in credits. A daily budget (admin > Settings > helius)
// is a hard stop: over budget Helius is skipped (RPC goes to the free endpoints, Helius-only data
// answers "no data"). Alerts at 80% and 100% of the budget go to Telegram once per day.
import type { DB } from '../db.ts';
import { alertAdmin } from '../platform/usage.ts';

/** Credits per call (Helius pricing). Anything not listed is a standard RPC call = 1 credit. */
export const DEFAULT_CREDITS: Record<string, number> = {
  getSignaturesForAddress: 10, getTransaction: 10, getBlock: 10, getBlocks: 10, getProgramAccounts: 10,
  getInflationReward: 10, getConfirmedSignaturesForAddress2: 10,
  getAsset: 10, getAssetBatch: 10, getTokenAccounts: 10, getAssetsByOwner: 10, searchAssets: 10,
  'enhanced:transactions': 100, 'wallet:funded-by': 100,
};

export interface HeliusBudgetCfg { dailyCredits: number; alertPct: number }
let cfg: HeliusBudgetCfg = { dailyCredits: 30_000, alertPct: 80 };
let db: DB | null = null;
const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
/** today's totals (loaded from the DB at start, so a restart does not reset the budget) */
let today = { day: day(), credits: 0, calls: 0 };
const pending = new Map<string, { calls: number; errors: number; credits: number }>();

export function creditsOf(method: string) { return DEFAULT_CREDITS[method] ?? 1; }

export function initHeliusBudget(d: DB, c?: Partial<HeliusBudgetCfg>) {
  db = d;
  if (c) setHeliusBudget(c);
  const r = d.prepare('SELECT COALESCE(SUM(credits),0) c, COALESCE(SUM(calls),0) n FROM helius_usage WHERE day = ?').get(day()) as { c: number; n: number };
  today = { day: day(), credits: Number(r.c), calls: Number(r.n) };
}
export function setHeliusBudget(c: Partial<HeliusBudgetCfg>) { cfg = { ...cfg, ...c }; }

function roll() { const d = day(); if (today.day !== d) { flushHelius(); today = { day: d, credits: 0, calls: 0 }; } }

/** May a call of `method` go to Helius right now? (0 budget = Helius switched off completely) */
export function heliusAllowed(method: string): boolean {
  roll();
  return today.credits + creditsOf(method) <= cfg.dailyCredits;
}

/** Count a request that reached Helius (failed ones too: Helius bills them). */
export function trackHelius(method: string, ok: boolean) {
  roll();
  const credits = creditsOf(method);
  today.credits += credits; today.calls++;
  const e = pending.get(method) ?? { calls: 0, errors: 0, credits: 0 };
  e.calls++; e.credits += credits; if (!ok) e.errors++;
  pending.set(method, e);
  checkAlerts();
}

let alerted = { day: '', p80: false, p100: false };
function checkAlerts() {
  if (!db || cfg.dailyCredits <= 0) return;
  if (alerted.day !== today.day) alerted = { day: today.day, p80: false, p100: false };
  const pct = (today.credits / cfg.dailyCredits) * 100;
  if (!alerted.p100 && pct >= 100) {
    alerted.p100 = alerted.p80 = true;
    void alertAdmin(db, `helius_budget_100_${today.day}`, `Helius daily budget used up: ${today.credits}/${cfg.dailyCredits} credits. RPC runs on free endpoints; Helius-only launch data answers "no data" until 00:00 UTC (admin > Settings > helius)`, 'error', 20 * 3_600_000).catch(() => null);
  } else if (!alerted.p80 && pct >= cfg.alertPct) {
    alerted.p80 = true;
    void alertAdmin(db, `helius_budget_80_${today.day}`, `Helius: ${Math.round(pct)}% of the daily budget used (${today.credits}/${cfg.dailyCredits} credits, admin > Settings > helius)`, 'warn', 20 * 3_600_000).catch(() => null);
  }
}

export function flushHelius(d: DB | null = db) {
  if (!d || !pending.size) return;
  const st = d.prepare(`INSERT INTO helius_usage (day, method, calls, errors, credits) VALUES (?,?,?,?,?)
    ON CONFLICT(day, method) DO UPDATE SET calls = calls + excluded.calls, errors = errors + excluded.errors, credits = credits + excluded.credits`);
  for (const [m, v] of pending) st.run(today.day, m, v.calls, v.errors, v.credits);
  pending.clear();
}

export function heliusBudgetStatus(d: DB | null = db) {
  roll();
  flushHelius(d);
  const byMethod = d ? d.prepare('SELECT method, calls, errors, credits FROM helius_usage WHERE day = ? ORDER BY credits DESC').all(today.day) : [];
  const days = d ? d.prepare('SELECT day, SUM(calls) calls, SUM(errors) errors, SUM(credits) credits FROM helius_usage GROUP BY day ORDER BY day DESC LIMIT 14').all() : [];
  return {
    day: today.day, credits: today.credits, calls: today.calls, dailyCredits: cfg.dailyCredits, alertPct: cfg.alertPct,
    usedPct: cfg.dailyCredits > 0 ? Math.round((today.credits / cfg.dailyCredits) * 1000) / 10 : 100,
    exhausted: !heliusAllowed('x'),
    byMethod, days,
  };
}

/** tests */
export function _resetHeliusBudget() { today = { day: day(), credits: 0, calls: 0 }; pending.clear(); alerted = { day: '', p80: false, p100: false }; }
