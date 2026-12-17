// After the mainnet acceptance: wipes the test data and keeps the given test agents as stopped + hidden rows
// (their on-chain banks cannot be withdrawn by anyone; the rows stop the scheduler, economy, leaderboard and prize
// from touching them and keep the mint -> agent link for the record). Keeps the admin settings (kv 'settings').
// VACUUM INTO backup first. Dry run without --yes. In the API container:
//   node scripts/cleanup-acceptance.ts --keep-stopped <agentId>,<agentId> [--yes]
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

const yes = process.argv.includes('--yes');
const ki = process.argv.indexOf('--keep-stopped');
const keep = ki > 0 ? (process.argv[ki + 1] ?? '').split(',').filter(Boolean) : [];
const src = process.env.DB_PATH ?? '/data/chainmind.db';
const db = new DatabaseSync(src);
const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(t => t.name);
const count = (t: string) => (db.prepare(`SELECT COUNT(*) n FROM "${t}"`).get() as { n: number }).n;
const before = Object.fromEntries(tables.map(t => [t, count(t)]));
console.log('db', src, yes ? '' : '(dry run, add --yes)');
for (const id of keep) { const a = db.prepare('SELECT id, name, ticker, mint, status FROM agents WHERE id = ?').get(id); if (!a) throw new Error(`agent ${id} not found`); console.log('keep stopped + hidden:', JSON.stringify(a)); }
console.log('users:', JSON.stringify(db.prepare('SELECT id, wallet, created_at FROM users').all()));
if (!yes) { for (const t of tables) console.log(t.padEnd(16), before[t]); process.exit(0); }

const dir = join(dirname(src), 'backups');
mkdirSync(dir, { recursive: true });
const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const backup = join(dir, `pre-cleanup-${ts}.db`);
db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
console.log('backup', backup, statSync(backup).size, 'bytes');

db.exec('PRAGMA foreign_keys = OFF');
db.exec('BEGIN');
try {
  for (const t of tables) {
    if (t === 'kv') db.prepare("DELETE FROM kv WHERE k != 'settings'").run();
    else if (t === 'agents') {
      const ph = keep.map(() => '?').join(',');
      db.prepare(`DELETE FROM agents${keep.length ? ` WHERE id NOT IN (${ph})` : ''}`).run(...keep);
      const now = Date.now();
      for (const id of keep) db.prepare("UPDATE agents SET status = 'stopped', run_state = 'stopped', admin_paused = 1, hidden = 1, stopped_at = ?, updated_at = ?, error = NULL WHERE id = ?").run(now, now, id);
    } else db.prepare(`DELETE FROM "${t}"`).run();
  }
  if (db.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_sequence'").get()) db.exec('DELETE FROM sqlite_sequence');
  db.prepare('INSERT INTO admin_audit (ts, actor, action, details_json) VALUES (?, ?, ?, ?)').run(Date.now(), 'ops', 'db.cleanup_acceptance', JSON.stringify({ backup, keptStoppedHidden: keep }));
  db.exec('COMMIT');
} catch (e) { db.exec('ROLLBACK'); throw e; }
db.exec('PRAGMA foreign_keys = ON');
const fk = db.prepare('PRAGMA foreign_key_check').all();
if (fk.length) { console.error('foreign key problems', fk); process.exitCode = 1; }
for (const t of tables) console.log(t.padEnd(16), String(before[t]).padStart(6), '->', count(t));
console.log('agents now:', JSON.stringify(db.prepare('SELECT id, name, ticker, status, run_state, admin_paused, hidden FROM agents').all()));
