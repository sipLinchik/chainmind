// Engine metrics of a load run, read from the DB inside the container (stage or prod):
//   docker exec chainmind-stage node scripts/load-metrics.ts <sinceEpochSec>
import { openDb } from '../src/db.ts';
import { config } from '../src/config.ts';
const since = parseInt(process.argv[2] ?? '0') * 1000;
const db = openDb(config.dbPath);
const mins = (Date.now() - since) / 60_000;
const q = (sql: string, ...a: unknown[]) => db.prepare(sql).all(...(a as never[]));
const agents = (db.prepare("SELECT COUNT(*) n FROM agents WHERE status = 'live'").get() as { n: number }).n;
const byAction = q('SELECT action, COUNT(*) n FROM decisions WHERE ts >= ? GROUP BY action ORDER BY n DESC', since);
const errors = q("SELECT substr(reason, 1, 70) r, COUNT(*) n FROM decisions WHERE ts >= ? AND action = 'error' GROUP BY r ORDER BY n DESC LIMIT 8", since);
const skips = q("SELECT substr(reason, 1, 50) r, COUNT(*) n FROM decisions WHERE ts >= ? AND action = 'skip' GROUP BY r ORDER BY n DESC LIMIT 8", since);
const noData = (db.prepare("SELECT COUNT(*) n FROM decisions WHERE ts >= ? AND reason LIKE 'No data%'").get(since) as { n: number }).n;
const usage = q('SELECT provider, calls, errors FROM api_usage WHERE day = ?', new Date().toISOString().slice(0, 10));
const positions = q("SELECT status, COUNT(*) n FROM positions WHERE opened_at >= ? GROUP BY status", since);
const copies = q("SELECT status, side, COUNT(*) n FROM copy_trades WHERE ts >= ? GROUP BY status, side", since);
console.log(JSON.stringify({ minutes: Math.round(mins * 10) / 10, liveAgents: agents, decisions: byAction, noDataSkips: noData, errors, topSkips: skips, positions, copies, apiUsageToday: usage }, null, 1));
