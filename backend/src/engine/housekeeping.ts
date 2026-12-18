// Hourly jobs per live agent: move deposits into the bank, distribute pump.fun creator fees by
// the fixed shares, commit the hash of new decisions on-chain, settle profit above the HWM.
import { PublicKey } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { logDecision } from '../db.ts';
import * as cm from '../chain/program.ts';
import { conn, executor, programId, sendIxs, decodeProgramError, hasExecutor } from '../chain/conn.ts';
import { distributeFees } from '../chain/launch.ts';
import { batchHash } from './runner.ts';
import { config } from '../config.ts';
import { getSettings } from '../platform/settings.ts';
import { proofOfMind } from '../proof/mind.ts';
import { ai } from '../ai/index.ts';

export interface HousekeepingReport { agent: string; steps: Record<string, string> }

export async function housekeepAgent(db: DB, a: AgentRow): Promise<HousekeepingReport> {
  const steps: Record<string, string> = {};
  if (!a.agent_pda || !hasExecutor()) return { agent: a.id, steps: { skipped: 'not launched or no executor' } };
  const c = conn(); const pid = programId(); const ex = executor();
  const id = new PublicKey(a.mint ?? JSON.parse(a.launch_json).privateId);
  const pdas = cm.agentPdas(pid, id);
  const rent0 = await c.getMinimumBalanceForRentExemption(0);

  // creator fee distribution, profit settlement and reward-pool actions run in platform/economy.ts
  // on the admin-set periods (and are booked in the treasury ledger)
  try {
    if ((await c.getBalance(pdas.inbox)) > rent0 + 100_000) steps.sweep = await sendIxs([cm.ixSweepInbox(pid, id)], [ex], { cuLimit: 30_000 });
  } catch (e) { steps.sweep = `failed: ${decodeProgramError(e)}`; }

  // decision log: hash of everything since the last committed batch. While Proof of Mind is not off it owns
  // the agent account hash chain (per-decision Merkle roots), so this hourly hash is not written then.
  if (getSettings(db).hiddenFeatures.proofOfMind !== 'off') { steps.log = 'Proof of Mind commits the decisions'; return { agent: a.id, steps }; }
  const last = db.prepare('SELECT MAX(last_id) m FROM log_batches WHERE agent_id = ?').get(a.id) as { m: number | null };
  const rows = db.prepare('SELECT id, ts, action, mint, reason, tx FROM decisions WHERE agent_id = ? AND id > ? ORDER BY id LIMIT 5000').all(a.id, last.m ?? 0) as { id: number; ts: number; action: string; mint: string | null; reason: string; tx: string | null }[];
  if (rows.length) {
    const h = batchHash(rows);
    try {
      const sig = await sendIxs([cm.ixLogDecisions(pid, ex.publicKey, id, h, rows.length)], [ex], { cuLimit: 30_000 });
      db.prepare('INSERT INTO log_batches (agent_id, ts, first_id, last_id, count, hash, tx) VALUES (?,?,?,?,?,?,?)').run(a.id, Date.now(), rows[0].id, rows.at(-1)!.id, rows.length, h.toString('hex'), sig);
      db.prepare('UPDATE decisions SET batch_id = last_insert_rowid() WHERE agent_id = ? AND id BETWEEN ? AND ?').run(a.id, rows[0].id, rows.at(-1)!.id);
      // the same hash chain: Proof of Mind replays it later
      proofOfMind(db, ai).recordLegacy(a.id, h.toString('hex'), rows.length, rows[0].id, rows.at(-1)!.id, sig);
      steps.log = `${rows.length} decisions committed: ${sig}`;
    } catch (e) { steps.log = `failed: ${decodeProgramError(e)}`; }
  }

  return { agent: a.id, steps };
}

export async function housekeepAll(db: DB): Promise<HousekeepingReport[]> {
  const agents = db.prepare("SELECT * FROM agents WHERE status = 'live'").all() as unknown as AgentRow[];
  const out: HousekeepingReport[] = [];
  for (const a of agents) out.push(await housekeepAgent(db, a).catch(e => ({ agent: a.id, steps: { error: String(e).slice(0, 200) } })));
  return out;
}
