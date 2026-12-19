// Entry point: API + agent scheduler + platform jobs in one process.
import { dirname, join } from 'node:path';
import { config } from './config.ts';
import { openDb } from './db.ts';
import { buildServer } from './api/server.ts';
import { ai, wireAiAlerts } from './ai/index.ts';
import { liveMarket } from './data/market.ts';
import { makeTrader } from './engine/trader.ts';
import { RoutedTrader, privateTrader } from './engine/privateTrader.ts';
import { XLauncher } from './platform/xlaunch.ts';
import { AgentScheduler } from './engine/runner.ts';
import { housekeepAll } from './engine/housekeeping.ts';
import { proofOfMind } from './proof/mind.ts';
import { HiveJobs } from './hive/scan.ts';
import { commitMarks } from './hive/hive.ts';
import { LearnJobs, loadActive } from './learn/learn.ts';
import { Copier } from './platform/copytrade.ts';
import { PlatformJobs, applyAiSettings } from './platform/monitor.ts';
import { setUsageDb, flushUsage } from './platform/usage.ts';
import { initTwitter } from './data/twitter.ts';
import { classifyAddrs, fundedByInfo, setFundingDb } from './data/helius.ts';
import { initHeliusBudget, flushHelius } from './data/heliusBudget.ts';
import { setLaunchDb } from './data/launch.ts';
import { getSettings } from './platform/settings.ts';

const db = openDb(config.dbPath);
const publicBaseUrl = process.env.PUBLIC_BASE_URL ?? `http://${config.host}:${config.port}`;
const uploadsDir = process.env.UPLOADS_DIR ?? join(dirname(config.dbPath), 'uploads');
const app = await buildServer({ db, llm: ai, publicBaseUrl, uploadsDir });
await app.listen({ port: config.port, host: config.host });
console.log(`chainmind api on ${config.host}:${config.port} cluster=${config.cluster} execution=${config.executionMode}`);

setUsageDb(db);
initHeliusBudget(db, getSettings(db).helius);
setFundingDb(db);
setLaunchDb(db);
// flush Helius counters every minute even when the agent loop / platform jobs are off (stage, RUN_AGENTS=0)
setInterval(() => { try { flushHelius(db); } catch { /* next round */ } }, 60_000).unref();
initTwitter({
  db, classify: a => classifyAddrs(a), fundedBy: w => fundedByInfo(w),
  knownWallets: () => getSettings(db).x.knownWallets, pollSeconds: () => getSettings(db).x.pollSeconds,
});
wireAiAlerts(db);
applyAiSettings(getSettings(db));
void ai.probe(); // real AI state (credits) visible in the admin right after start
if (process.env.RUN_AGENTS !== '0') {
  const copier = new Copier(db);
  const scheduler = new AgentScheduler({ db, market: liveMarket, trader: new RoutedTrader(makeTrader(db), privateTrader(db)), llm: ai, onTrade: copier.onTrade });
  const xLoop = new XLauncher(db, ai, publicBaseUrl);
  xLoop.start();
  // Proof of Mind: fingerprints first (every decision references one); onchain commits only while the update is not off
  // rules versions of self-learning agents first: the engine and the brain fingerprints read them
  loadActive(db);
  const pom = proofOfMind(db, ai);
  pom.start();
  scheduler.start();
  // Hive Memory: rug scan of coins our traders saw every 15 min, marks written onchain (only while the update is not off)
  const hive = new HiveJobs(db);
  hive.start(parseInt(process.env.HIVE_SCAN_MS ?? '900000'), () => commitMarks(db, 10));
  // Self-learning traders: review every 10 min, new versions written onchain (only while the update is not off)
  const learn = new LearnJobs(db, ai);
  learn.start(parseInt(process.env.LEARN_JOB_MS ?? '600000'));
  const jobs = new PlatformJobs(db);
  jobs.start(parseInt(process.env.PLATFORM_JOBS_MS ?? '60000'));
  const hk = setInterval(() => void housekeepAll(db).catch(() => null), parseInt(process.env.HOUSEKEEPING_MS ?? '3600000'));
  const rec = setInterval(() => { try { copier.reconcile(); } catch { /* next round */ } }, 60_000);
  setTimeout(() => { try { copier.reconcile(); } catch { /* next round */ } }, 20_000);
  const stop = () => {
    scheduler.stop(); jobs.stop(); xLoop.stop(); pom.stop(); hive.stop(); learn.stop(); clearInterval(hk); clearInterval(rec); flushUsage(db); flushHelius(db);
    // let in-flight copies finish (max 10 s) so a restart does not drop a mirrored trade
    void Promise.race([copier.idle(), new Promise(r => setTimeout(r, 10_000))]).then(() => app.close()).then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
