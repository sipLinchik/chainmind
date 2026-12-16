// API/AI usage counters (per UTC day and provider) and admin alerts (Telegram + admin journal).
import type { DB } from '../db.ts';

let usageDb: DB | null = null;
const pending = new Map<string, { calls: number; errors: number; cost: number }>();
export function setUsageDb(db: DB) { usageDb = db; }

const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

export function trackApi(provider: string, calls = 1, opts: { error?: boolean; costUsd?: number } = {}) {
  const k = `${day()}|${provider}`;
  const e = pending.get(k) ?? { calls: 0, errors: 0, cost: 0 };
  e.calls += calls; if (opts.error) e.errors++; e.cost += opts.costUsd ?? 0;
  pending.set(k, e);
}

export function flushUsage(db: DB | null = usageDb) {
  if (!db || !pending.size) return;
  const st = db.prepare(`INSERT INTO api_usage (day, provider, calls, errors, cost_usd) VALUES (?,?,?,?,?)
    ON CONFLICT(day, provider) DO UPDATE SET calls = calls + excluded.calls, errors = errors + excluded.errors, cost_usd = cost_usd + excluded.cost_usd`);
  for (const [k, v] of pending) { const [d, p] = k.split('|'); st.run(d, p, v.calls, v.errors, v.cost); }
  pending.clear();
}

// ------------------------------------------------------------ alerts
const lastSent = new Map<string, number>();
/**
 * Records an alert in the admin journal and sends it to Telegram (TELEGRAM_BOT_TOKEN +
 * TELEGRAM_ADMIN_CHAT_ID). The same key is not re-sent more often than every `cooldownMs`.
 */
export async function alertAdmin(db: DB, key: string, message: string, level: 'warn' | 'error' | 'info' = 'warn', cooldownMs = 3_600_000): Promise<boolean> {
  const now = Date.now();
  // cooldown survives restarts (each deploy used to re-send every open alert)
  const last = Math.max(lastSent.get(key) ?? 0, Number((db.prepare('SELECT MAX(ts) t FROM alerts WHERE key = ?').get(key) as { t: number | null }).t ?? 0));
  if (last > now - cooldownMs) return false;
  lastSent.set(key, now);
  const r = db.prepare('INSERT INTO alerts (ts, level, key, message) VALUES (?,?,?,?)').run(now, level, key, message.slice(0, 1000));
  const token = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const chat = (process.env.TELEGRAM_ADMIN_CHAT_ID ?? '').trim();
  if (!token || !chat) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `Chainmind ${level.toUpperCase()}: ${message}`.slice(0, 3900), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) { db.prepare('UPDATE alerts SET delivered = 1 WHERE id = ?').run(r.lastInsertRowid); return true; }
  } catch { /* journal keeps it */ }
  return false;
}
