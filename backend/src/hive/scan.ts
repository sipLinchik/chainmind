// Hive Memory scanner: looks at the coins our traders have seen (table `seen`) once their rug window is over,
// keeps the cheap suspects (Jupiter: pump.fun coin, creator holds nothing now, there were buyers) and checks
// the creator's own transactions on the bonding curve against the rug rule. Each coin is checked once.
import type { DB } from '../db.ts';
import * as jup from '../data/jupiter.ts';
import * as helius from '../data/helius.ts';
import { RUG_RULE, creatorFacts, judgeRug, addMark, setLastScan, hiveOn } from './hive.ts';
import type { Rpc } from './hive.ts';

export interface ScanOpts { hours?: number; maxSuspects?: number; rpc?: Rpc; tokens?: (m: string[]) => Promise<jup.JupToken[]>; log?: (s: string) => void }

export async function scanSeen(db: DB, o: ScanOpts = {}) {
  const t0 = Date.now();
  const hours = o.hours ?? 3;
  const rpc: Rpc = o.rpc ?? ((m, p) => helius.rpc(m, p));
  const tokens = o.tokens ?? jup.tokens;
  const log = o.log ?? (() => {});
  const windowEnd = Date.now() - (RUG_RULE.windowMin + 5) * 60_000;
  const mints = (db.prepare(`SELECT s.mint, MIN(s.ts) first FROM seen s LEFT JOIN hive_checked c ON c.mint = s.mint
      WHERE c.mint IS NULL AND s.ts > ? GROUP BY s.mint ORDER BY first`).all(Date.now() - hours * 3_600_000) as { mint: string; first: number }[]).map(r => r.mint);
  const check = db.prepare('INSERT OR REPLACE INTO hive_checked (mint, at, verdict, note) VALUES (?,?,?,?)');
  const suspects: { t: jup.JupToken; created: number }[] = [];
  let prefiltered = 0, young = 0, noData = 0;
  for (let i = 0; i < mints.length; i += 100) {
    const part = mints.slice(i, i + 100);
    const got = await tokens(part).catch(() => null);
    if (!got) { noData += part.length; continue; }
    const by = new Map(got.map(t => [t.id, t]));
    for (const m of part) {
      const t = by.get(m);
      if (!t) { check.run(m, Date.now(), 'no_data', 'not on Jupiter'); noData++; continue; }
      const created = Date.parse(t.firstPool?.createdAt ?? t.createdAt ?? '') || 0;
      if (!created || created > windowEnd) { young++; continue; } // window still open: next round
      const pump = (t.launchpad ?? '').includes('pump') || m.endsWith('pump');
      const devOut = t.audit?.devBalancePercentage != null && t.audit.devBalancePercentage < 1;
      const buyers = (t.stats24h?.numBuys ?? 0) + (t.stats1h?.numBuys ?? 0) >= 5 || (t.holderCount ?? 0) >= 10;
      if (!pump || !t.dev || !devOut || !buyers) { check.run(m, Date.now(), 'clean_prefilter', null); prefiltered++; continue; }
      suspects.push({ t, created });
    }
  }
  log(`mints ${mints.length}, suspects ${suspects.length}, prefiltered ${prefiltered}, young ${young}, noData ${noData}`);
  const max = o.maxSuspects ?? 40;
  let rugs = 0, checked = 0, failed = 0;
  for (const { t, created } of suspects.slice(0, max)) {
    const f = await creatorFacts(rpc, t.id, t.dev!, created).catch(e => { log(`facts ${t.id}: ${String(e).slice(0, 120)}`); return undefined; });
    if (f === undefined) { failed++; continue; } // transient: next round
    checked++;
    if (!f) { check.run(t.id, Date.now(), 'clean', 'creator history not reachable / no trades in the window'); continue; }
    const j = judgeRug(f);
    if (!j.rug) { check.run(t.id, Date.now(), 'clean', j.reason); continue; }
    const big = f.sells.find(s => s.sig === f.biggestSell)!;
    const ours = db.prepare("SELECT agent_id, open_tx, close_tx, cost_lamports, exit_lamports FROM positions WHERE mint = ? ORDER BY id LIMIT 1").get(t.id) as Record<string, unknown> | undefined;
    const facts = { ...f, minutes: Math.round(big.minutesAfterLaunch), ourTrade: ours ?? null, symbol: t.symbol ?? null };
    if (addMark(db, { wallet: f.creator, kind: 'rug_dev', mint: t.id, symbol: t.symbol ?? null, reason: j.reason, facts, proofTx: f.biggestSell, source: 'scan' })) rugs++;
    check.run(t.id, Date.now(), 'rug', j.reason);
    log(`RUG ${t.symbol} ${t.id} dev ${f.creator}: ${j.reason}`);
  }
  const res = { at: Date.now(), ms: Date.now() - t0, hours, mints: mints.length, suspects: suspects.length, checked, failed, rugs, prefiltered, young, noData };
  setLastScan(db, res);
  return res;
}

/** Background loop: every `everyMs` while the update is not off. */
export class HiveJobs {
  db: DB; timer: NodeJS.Timeout | null = null; busy = false; last: unknown = null;
  constructor(db: DB) { this.db = db; }
  start(everyMs = 15 * 60_000, commit: () => Promise<unknown>) {
    if (this.timer) return;
    const run = async () => {
      if (this.busy || !hiveOn(this.db)) return;
      this.busy = true;
      try { this.last = await scanSeen(this.db, { hours: 4, maxSuspects: 25 }); await commit(); }
      catch (e) { this.last = { error: String((e as Error).message ?? e).slice(0, 200) }; }
      finally { this.busy = false; }
    };
    this.timer = setInterval(() => void run(), everyMs);
    setInterval(() => { if (hiveOn(this.db)) void commit().catch(() => null); }, 60_000).unref();
    setTimeout(() => void run(), 60_000);
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
