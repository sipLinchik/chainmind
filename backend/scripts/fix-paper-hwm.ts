// One-off repair: an agent created before the paper high-water mark existed had hwm = 0, so its
// whole paper bank was settled as "profit". Restores the bank and sets hwm = deposits.
//   node scripts/fix-paper-hwm.ts <agentId>
import { openDb } from '../src/db.ts';
import { config } from '../src/config.ts';

const id = process.argv[2];
if (!id) { console.error('usage: node scripts/fix-paper-hwm.ts <agentId>'); process.exit(1); }
const db = openDb(config.dbPath);
const before = db.prepare('SELECT id, name, paper_bank, paper_deposited, paper_hwm, paper_profit_shared FROM agents WHERE id = ?').get(id);
if (!before) { console.error('agent not found'); process.exit(1); }
db.prepare('UPDATE agents SET paper_bank = paper_bank + paper_profit_shared, paper_profit_shared = 0, paper_hwm = paper_deposited WHERE id = ?').run(id);
const removed = db.prepare("DELETE FROM economy_events WHERE agent_id = ? AND kind = 'paper_profit'").run(id).changes;
const after = db.prepare('SELECT id, name, paper_bank, paper_deposited, paper_hwm, paper_profit_shared FROM agents WHERE id = ?').get(id);
console.log(JSON.stringify({ before, after, removedEvents: removed }));
