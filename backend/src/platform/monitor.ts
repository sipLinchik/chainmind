// Admin monitoring: service wallet balances, API / AI spend, trade / payout errors; alerts the
// admin on failures and low balances. Plus the platform job loop (economy, snapshots, prize).
import { Connection, PublicKey } from '@solana/web3.js';
import { schedulerStats, snapStats } from '../engine/runner.ts';
import { jupLimiter } from '../data/jupiter.ts';
import { heliusLimiter, marketFetch, clusterChain, marketChain, heliusRestState } from '../data/helius.ts';
import { heliusBudgetStatus, setHeliusBudget, flushHelius } from '../data/heliusBudget.ts';
import { launchStats } from '../data/launch.ts';
import { mainnetRpcUrl } from '../config.ts';
import type { DB, AgentRow } from '../db.ts';
import { getSettings } from './settings.ts';
import { alertAdmin, flushUsage } from './usage.ts';
import { treasuryAddress, bucketBalance, settlePrize, platformBurn } from './treasury.ts';
import { snapshotAll } from './leaderboard.ts';
import { runAgentEconomy } from './economy.ts';
import { conn, executor, hasExecutor, setPriorityFees } from '../chain/conn.ts';
import { ai } from '../ai/index.ts';
import { xCacheStats } from '../data/twitter.ts';
import { config } from '../config.ts';

/** Admin AI settings -> live client (provider switch, models, limits). Called every job tick and on settings save. */
export function applyAiSettings(s: ReturnType<typeof getSettings>) {
  ai.configure({ maxCallsPerHour: s.ai.maxCallsPerHour, enabled: s.ai.enabled, dailyBudgetUsd: s.ai.dailyBudgetUsd,
    provider: s.ai.provider === 'env' ? config.aiProvider : s.ai.provider, parseModel: s.ai.parseModel, sensorModel: s.ai.sensorModel });
  setPriorityFees({ defaultMicro: s.network.priorityMicroDefault, tradeMicro: s.network.priorityMicroTrade, snipeMicro: s.network.priorityMicroSnipe });
  setHeliusBudget(s.helius);
}

/** RPC chain + Helius credits for admin > monitor */
export function rpcView(db: DB) {
  return {
    budget: heliusBudgetStatus(db), heliusRest: heliusRestState(),
    chains: [clusterChain.status(), ...(marketChain === clusterChain ? [] : [marketChain.status()])],
    launch: launchStats, candidates: snapStats,
    cached: { launchFacts: (db.prepare('SELECT COUNT(*) n FROM launch_facts').get() as { n: number }).n, fundedBy: (db.prepare('SELECT COUNT(*) n FROM funded_by').get() as { n: number }).n },
  };
}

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
  const health = await walletHealth(db);
  const wallets = serviceWallets().map((w, i) => ({ ...w, lamports: health[i].lamports, low: health[i].low, minLamports: health[i].minLamports, cluster: health[i].cluster }));
  const usage = db.prepare('SELECT day, provider, calls, errors, cost_usd FROM api_usage WHERE day >= ? ORDER BY day DESC, provider').all(new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)) as { day: string; provider: string; calls: number; errors: number; cost_usd: number }[];
  // providers that report exact cost per call (AI) use it, the rest are estimated per call
  const est = usage.map(u => ({ ...u, estUsd: ['openrouter', 'anthropic', 'twitter'].includes(u.provider) && u.cost_usd > 0 ? u.cost_usd : u.calls * (s.apiCostUsd[u.provider] ?? 0) }));
  const since = Date.now() - 86_400_000;
  return {
    cluster: config.cluster, execution: config.executionMode,
    wallets,
    buckets: { platformBurnLamports: bucketBalance(db, 'platform_burn').toString(), prizePoolLamports: bucketBalance(db, 'prize').toString() },
    ai: { ...ai.view(), calls: ai.usage.calls, costUsd: ai.usage.costUsd, limitPerHour: s.ai.maxCallsPerHour, enabled: s.ai.enabled },
    x: xCacheStats(),
    rpc: rpcView(db),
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

let _mainnet: Connection | null = null;
/**
 * Balance of a service wallet with its alert threshold (admin settings). The spending wallet is the
 * owner-funded mainnet wallet: always read on mainnet, alerted only in mainnet mode. On devnet the
 * executor uses the generic low-balance threshold (devnet SOL cannot be topped up from the spend wallet).
 */
export async function walletHealth(db: DB) {
  const s = getSettings(db);
  const mainnetMode = config.cluster === 'mainnet-beta';
  _mainnet ??= new Connection(mainnetRpcUrl(), { commitment: 'confirmed', fetch: marketFetch as typeof fetch, disableRetryOnRateLimit: true });
  return Promise.all(serviceWallets().map(async w => {
    const onMainnet = w.role === 'spend' || mainnetMode;
    const lamports = await (onMainnet ? _mainnet! : conn()).getBalance(new PublicKey(w.address)).catch(() => null);
    const min = w.role === 'executor' ? (mainnetMode ? s.alerts.executorMinLamports : s.alerts.lowBalanceLamports)
      : w.role === 'spend' ? s.alerts.spendMinLamports : s.alerts.lowBalanceLamports;
    const low = lamports != null && lamports < min;
    return { role: w.role, address: w.address, cluster: onMainnet ? 'mainnet-beta' : config.cluster, lamports, minLamports: min, low, alert: low && (w.role !== 'spend' || mainnetMode) };
  }));
}

let deepCache: { at: number; v: unknown } | null = null;
/** Everything the watchdog needs in one call (wallets cached 60 s). */
export async function deepHealth(db: DB) {
  const s = getSettings(db);
  const now = Date.now();
  if (!deepCache || now - deepCache.at > 60_000) deepCache = { at: now, v: await walletHealth(db) };
  const wallets = deepCache.v as Awaited<ReturnType<typeof walletHealth>>;
  const sch = schedulerStats;
  const runAgents = process.env.RUN_AGENTS !== '0';
  const loopAgeSec = sch.lastTickAt ? Math.round((now - sch.lastTickAt) / 1000) : null;
  // a tick that is still running counts as alive until it exceeds the stale limit
  const loopOk = !runAgents || (sch.lastTickAt ? loopAgeSec! <= s.alerts.loopStaleSeconds : now - sch.startedAt < s.alerts.loopStaleSeconds * 1000);
  let dbOk = true;
  try { db.prepare('SELECT 1').get(); } catch { dbOk = false; }
  const errors10m = (db.prepare("SELECT COUNT(*) n FROM decisions WHERE action = 'error' AND ts > ?").get(now - 600_000) as { n: number }).n;
  return {
    ok: loopOk && dbOk && !wallets.some(w => w.alert),
    cluster: config.cluster, execution: config.executionMode, uptimeSec: Math.round(process.uptime()),
    loop: { ok: loopOk, enabled: runAgents, ageSec: loopAgeSec, staleAfterSec: s.alerts.loopStaleSeconds, ...sch },
    db: { ok: dbOk },
    wallets,
    errors10m,
    limits: { jupiter: jupLimiter.stats(), helius: heliusLimiter.stats() },
    rpc: { cluster: clusterChain.status(), market: marketChain === clusterChain ? null : marketChain.status() },
    heliusBudget: (({ byMethod, days, ...rest }) => rest)(heliusBudgetStatus(db)), heliusRest: heliusRestState(),
    memMb: Math.round(process.memoryUsage().rss / 1e6),
  };
}

async function checkHealth(db: DB) {
  for (const w of await walletHealth(db)) {
    if (w.alert && w.lamports != null) await alertAdmin(db, `low_${w.role}`, `${w.role} wallet ${w.address} is low: ${(w.lamports / 1e9).toFixed(4)} SOL (alert below ${(w.minLamports / 1e9).toFixed(3)} SOL, admin > Settings > alerts)`, 'warn', 6 * 3_600_000);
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
      applyAiSettings(s);
      await ai.tick().catch(() => null); // re-probes credits every 30 min while down
      flushUsage(db);
      flushHelius(db);
      if (now - this.lastSnapshot >= 5 * 60_000) { this.lastSnapshot = now; await snapshotAll(db, now).catch(() => 0); }
      const agents = db.prepare("SELECT * FROM agents WHERE status = 'live'").all() as unknown as AgentRow[];
      for (const a of agents) await runAgentEconomy(db, a, now).catch(e => void alertAdmin(db, `economy_${a.id}`, `economy job failed for ${a.name}: ${String(e).slice(0, 200)}`, 'error'));
      await settlePrize(db, now).catch(e => void alertAdmin(db, 'prize_job', `prize job failed: ${String(e).slice(0, 200)}`, 'error'));
      await platformBurn(db).catch(() => null);
      if (now - this.lastHealth >= 10 * 60_000) { this.lastHealth = now; await checkHealth(db).catch(() => null); }
    } finally { this.busy = false; }
  }
}
