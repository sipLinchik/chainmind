// Consistent SQLite backup while the API runs (VACUUM INTO). Called by the host cron:
//   docker exec chainmind-api node scripts/backup-db.ts   -> /data/backups/chainmind-<UTC>.db (keeps 14 days)
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

const src = process.env.DB_PATH ?? '/data/chainmind.db';
const dir = join(dirname(src), 'backups');
mkdirSync(dir, { recursive: true });
const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const out = join(dir, `chainmind-${ts}.db`);
new DatabaseSync(src).exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
for (const f of readdirSync(dir)) {
  const p = join(dir, f);
  if (f.startsWith('chainmind-') && Date.now() - statSync(p).mtimeMs > 14 * 86_400_000) unlinkSync(p);
}
console.log('backup', out, statSync(out).size, 'bytes');
