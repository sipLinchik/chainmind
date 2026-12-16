// Entry point: API + agent scheduler + platform jobs in one process.
import { dirname, join } from 'node:path';
import { config } from './config.ts';
import { openDb } from './db.ts';
import { buildServer } from './api/server.ts';
import { openRouter } from './ai/openrouter.ts';
import { liveMarket } from './data/market.ts';
import { makeTrader } from './engine/trader.ts';
import { RoutedTrader, privateTrader } from './engine/privateTrader.ts';
import { XLauncher } from './platform/xlaunch.ts';
import { AgentScheduler } from './engine/runner.ts';
import { housekeepAll } from './engine/housekeeping.ts';
import { Copier } from './platform/copytrade.ts';
import { PlatformJobs } from './platform/monitor.ts';
import { setUsageDb, flushUsage } from './platform/usage.ts';

const db = openDb(config.dbPath);
const publicBaseUrl = process.env.PUBLIC_BASE_URL ?? `http://${config.host}:${config.port}`;
const uploadsDir = process.env.UPLOADS_DIR ?? join(dirname(config.dbPath), 'uploads');
const app = await buildServer({ db, llm: openRouter, publicBaseUrl, uploadsDir });
await app.listen({ port: config.port, host: config.host });
console.log(`chainmind api on ${config.host}:${config.port} cluster=${config.cluster} execution=${config.executionMode}`);

setUsageDb(db);
if (process.env.RUN_AGENTS !== '0') {
  const copier = new Copier(db);
  const scheduler = new AgentScheduler({ db, market: liveMarket, trader: new RoutedTrader(makeTrader(db), privateTrader(db)), llm: openRouter, onTrade: copier.onTrade });
  const xLoop = new XLauncher(db, openRouter, publicBaseUrl);
  xLoop.start();
  scheduler.start();
  const jobs = new PlatformJobs(db);
  jobs.start(parseInt(process.env.PLATFORM_JOBS_MS ?? '60000'));
  const hk = setInterval(() => void housekeepAll(db).catch(() => null), parseInt(process.env.HOUSEKEEPING_MS ?? '3600000'));
  const rec = setInterval(() => { try { copier.reconcile(); } catch { /* next round */ } }, 60_000);
  setTimeout(() => { try { copier.reconcile(); } catch { /* next round */ } }, 20_000);
  const stop = () => {
    scheduler.stop(); jobs.stop(); xLoop.stop(); clearInterval(hk); clearInterval(rec); flushUsage(db);
    // let in-flight copies finish (max 10 s) so a restart does not drop a mirrored trade
    void Promise.race([copier.idle(), new Promise(r => setTimeout(r, 10_000))]).then(() => app.close()).then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
