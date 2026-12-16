// Admin monitoring: service wallet balances, API / AI spend, trade / payout errors; alerts the
// admin on failures and low balances. Plus the platform job loop (economy, snapshots, prize).
import { PublicKey } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { getSettings } from './settings.ts';
import { alertAdmin, flushUsage } from './usage.ts';
import { treasuryAddress, bucketBalance, settlePrize, platformBurn } from './treasury.ts';
import { snapshotAll } from './leaderboard.ts';
import { runAgentEconomy } from './economy.ts';
import { conn, executor, hasExecutor } from '../chain/conn.ts';
import { aiUsage, setAiLimit } from '../ai/openrouter.ts';
import { config } from '../config.ts';

export function serviceWallets(): { role: string; address: string; purpose: string }[] {
  const out: { role: string; address: string; purpose: string }[] = [];
  if (hasExecutor()) out.push({ role: 'executor', address: executor().publicKey.toBase58(), purpose: 'pays tx fees and rent for agent creation, trades, payouts' });
  const t = treasuryAddress();
  if (t) out.push({ role: 'treasury', address: t, purpose: 'receives the platform share and copy fees, runs buybacks and the daily prize' });
  const spend = (process.env.SPEND_WALLET ?? '').trim();
  if (spend) out.push({ role: 'spend', address: spend, purpose: 'owner top-ups for platform costs (deploy, AI, fees)' });
  return out;
}

export async function monitorView(db: DB) {
  const s = getSettings(db);
  flushUsage(db);
  const wallets = await Promise.all(serviceWallets().map(async w => {
    const bal = await conn().getBalance(new PublicKey(w.address)).catch(() => null);
    return { ...w, lamports: bal, low: bal != null && bal < s.alerts.lowBalanceLamports };
  }));
  const usage = db.prepare('SELECT day, provider, calls, errors, cost_usd FROM api_usage WHERE day >= ? ORDER BY day DESC, provider').all(new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)) as { day: string; provider: string; calls: number; errors: number; cost_usd: number }[];
  const est = usage.map(u => ({ ...u, estUsd: u.provider === 'openrouter' ? u.cost_usd : u.calls * (s.apiCostUsd[u.provider] ?? 0) }));
  const since = Date.now() - 86_400_000;
  return {
    cluster: config.cluster, execution: config.executionMode,
    wallets,
    buckets: { platformBurnLamports: bucketBalance(db, 'platform_burn').toString(), prizePoolLamports: bucketBalance(db, 'prize').toString() },
    ai: { ...aiUsage, limitPerHour: s.ai.maxCallsPerHour },
    usage: est,
    spend7dUsd: est.reduce((x, u) => x + u.estUsd, 0),
    states: db.prepare("SELECT run_state, COUNT(*) n FROM agents WHERE status = 'live' GROUP BY run_state").all(),
    errors: {
      trades: db.prepare("SELECT d.agent_id, a.name, d.ts, d.reason FROM decisions d JOIN agents a ON a.id = d.agent_id WHERE d.action = 'error' AND d.ts > ? ORDER BY d.id DESC LIMIT 50").all(since),
      copies: db.prepare("SELECT copy_id, agent_id, ts, side, mint, error FROM copy_trades WHERE status = 'failed' AND ts > ? ORDER BY id DESC LIMIT 50").all(since),
      prizes: db.prepare("SELECT day, note, ts FROM prizes WHERE status = 'failed' ORDER BY ts DESC LIMIT 10").all(),
      economy: db.prepare("SELECT agent_id, ts, kind, note FROM economy_events WHERE note LIKE '%fail%' AND ts > ? ORDER BY id DESC LIMIT 50").all(since),
    },
    alerts: db.prepare('SELECT ts, level, key, message, delivered FROM alerts ORDER BY id DESC LIMIT 50').all(),
    telegram: !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_ADMIN_CHAT_ID),
  };
}

async function checkHealth(db: DB) {
  const s = getSettings(db);
  for (const w of serviceWallets()) {
    const bal = await conn().getBalance(new PublicKey(w.address)).catch(() => null);
    if (bal != null && bal < s.alerts.lowBalanceLamports) await alertAdmin(db, `low_${w.role}`, `${w.role} wallet ${w.address} is low: ${(bal / 1e9).toFixed(4)} SOL`, 'warn', 6 * 3_600_000);
  }
  const errs = (db.prepare("SELECT COUNT(*) n FROM decisions WHERE action = 'error' AND ts > ?").get(Date.now() - 600_000) as { n: number }).n;
  if (errs >= 20) await alertAdmin(db, 'trade_errors', `${errs} agent errors in the last 10 minutes`, 'error');
}

/** Background loop for platform jobs; each job is independent and never throws out. */
export class PlatformJobs {
  db: DB; timer: NodeJS.Timeout | null = null; busy = false; lastSnapshot = 0; lastHealth = 0;
  constructor(db: DB) { this.db = db; }
  start(everyMs = 60_000) { if (!this.timer) { this.timer = setInterval(() => void this.tick(), everyMs); void this.tick(); } }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
  async tick(now = Date.now()) {
    if (this.busy) return;
    this.busy = true;
    const db = this.db;
    try {
      const s = getSettings(db);
      setAiLimit(s.ai.maxCallsPerHour);
      flushUsage(db);
      if (now - this.lastSnapshot >= 5 * 60_000) { this.lastSnapshot = now; await snapshotAll(db, now).catch(() => 0); }
      const agents = db.prepare("SELECT * FROM agents WHERE status = 'live'").all() as unknown as AgentRow[];
      for (const a of agents) await runAgentEconomy(db, a, now).catch(e => void alertAdmin(db, `economy_${a.id}`, `economy job failed for ${a.name}: ${String(e).slice(0, 200)}`, 'error'));
      await settlePrize(db, now).catch(e => void alertAdmin(db, 'prize_job', `prize job failed: ${String(e).slice(0, 200)}`, 'error'));
      await platformBurn(db).catch(() => null);
      if (now - this.lastHealth >= 10 * 60_000) { this.lastHealth = now; await checkHealth(db).catch(() => null); }
    } finally { this.busy = false; }
  }
}
