// Wipes test data before launch: users, wallets, agents, trades, copies, ledger, prizes, alerts, usage...
// Keeps the admin settings (kv 'settings'). Makes a VACUUM INTO backup first. Run in the API container:
//   docker exec chainmind-api node scripts/reset-test-data.ts --yes
// (stop/restart is not required: SQLite handles it in one transaction; the scheduler simply sees no agents)
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

if (!process.argv.includes('--yes')) { console.error('refusing to run without --yes'); process.exit(2); }
const src = process.env.DB_PATH ?? '/data/chainmind.db';
const dir = join(dirname(src), 'backups');
mkdirSync(dir, { recursive: true });
const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const backup = join(dir, `pre-reset-${ts}.db`);
const db = new DatabaseSync(src);
db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
console.log('backup', backup, statSync(backup).size, 'bytes');

const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(t => t.name);
const count = (t: string) => (db.prepare(`SELECT COUNT(*) n FROM "${t}"`).get() as { n: number }).n;
const before = Object.fromEntries(tables.map(t => [t, count(t)]));
db.exec('PRAGMA foreign_keys = OFF');
db.exec('BEGIN');
try {
  for (const t of tables) {
    if (t === 'kv') db.prepare("DELETE FROM kv WHERE k != 'settings'").run();
    else db.prepare(`DELETE FROM "${t}"`).run();
  }
  if ((db.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_sequence'").get())) db.exec('DELETE FROM sqlite_sequence');
  db.prepare('INSERT INTO admin_audit (ts, actor, action, details_json) VALUES (?, ?, ?, ?)').run(Date.now(), 'ops', 'db.reset_test_data', JSON.stringify({ backup }));
  db.exec('COMMIT');
} catch (e) { db.exec('ROLLBACK'); throw e; }
db.exec('PRAGMA foreign_keys = ON');
const fk = db.prepare('PRAGMA foreign_key_check').all();
if (fk.length) { console.error('foreign key problems', fk); process.exitCode = 1; }
const after = Object.fromEntries(tables.map(t => [t, count(t)]));
for (const t of tables) console.log(t.padEnd(16), String(before[t]).padStart(6), '->', after[t]);
