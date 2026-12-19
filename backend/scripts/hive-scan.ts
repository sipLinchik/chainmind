// Hive Memory: scan the coins our traders saw for rug creators (seed / manual run).
//   node scripts/hive-scan.ts <db path> [hours=24] [maxSuspects=150]
// Writes hive_checked / hive_marks (queued) into that DB; the running API writes the memos onchain.
import { openDb } from '../src/db.ts';
import { hiveMigrate } from '../src/hive/hive.ts';
import { scanSeen } from '../src/hive/scan.ts';
import { initHeliusBudget, flushHelius, heliusBudgetStatus } from '../src/data/heliusBudget.ts';

const [path, hours = '24', max = '150'] = process.argv.slice(2);
const db = openDb(path);
hiveMigrate(db);
initHeliusBudget(db);
const r = await scanSeen(db, { hours: Number(hours), maxSuspects: Number(max), log: s => console.log(new Date().toISOString(), s) });
flushHelius(db);
console.log(JSON.stringify(r));
console.log('helius today', heliusBudgetStatus(db).credits);
console.log(JSON.stringify(db.prepare('SELECT wallet, mint, symbol, reason, proof_tx FROM hive_marks ORDER BY id').all(), null, 1));
process.exit(0);
