// Proof of Mind (hidden update): every agent gets a fingerprint of its "brain" and every decision a hash,
// both written into the agent account onchain. No program upgrade: the program instruction LogDecisions
// (executor only) keeps a hash chain in the agent account, log_hash = sha256(log_hash || entry), and a counter
// of committed decisions. Entries, in order:
//   mind   = sha256 of the canonical brain document (models, prompts, parameters, rules, sensors, engine)
//   batch  = Merkle root of the decision leaves since the previous batch (count = number of decisions)
//   legacy = hourly decision-log hashes written before this update
// The full ordered list of entries is public (/v1/agents/:id/proofs): replaying it must give the log_hash
// stored in the agent account, so nothing can be dropped, changed or reordered afterwards.
import { readFileSync } from 'node:fs';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { pomMinds, kvGet, kvSet } from '../db.ts';
import * as cm from '../chain/program.ts';
import { conn, executor, programId, sendIxs, hasExecutor, priorityFees, explorerTx, decodeProgramError } from '../chain/conn.ts';
import { getSettings } from '../platform/settings.ts';
import { SENSOR_SYSTEM, SENSOR_PARAMS } from '../engine/sensors.ts';
import { SENSORS } from '../strategy/catalog.ts';
import { systemPrompt } from '../strategy/compile.ts';
import type { CompileResult } from '../strategy/compile.ts';
import { canonical, sha256Hex, merkleRoot, merklePath, chainReplay, ZERO32 } from './canonical.ts';
import { config } from '../config.ts';
import { activeVersion } from '../learn/learn.ts';

export const ENGINE = { name: 'chainmind-engine', version: '1.4.0' };
/** Source files that decide what an agent does; their hashes are part of the brain (compare with the public repo). */
export const ENGINE_FILES = ['engine/runner.ts', 'engine/evaluate.ts', 'engine/sensors.ts', 'strategy/rules.ts', 'strategy/catalog.ts', 'strategy/compile.ts', 'data/market.ts'];
let engineSrc: { file: string; sha256: string }[] | null = null;
export function engineSource() {
  engineSrc ??= ENGINE_FILES.map(f => {
    try { return { file: `backend/src/${f}`, sha256: sha256Hex(readFileSync(new URL(`../${f}`, import.meta.url))) }; }
    catch { return { file: `backend/src/${f}`, sha256: 'unreadable' }; }
  });
  return engineSrc;
}

export const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
export const MEMO_TEXT = 'chainmind proof-of-mind v1';
const BASE_FEE = 5_000;
const MAX_ENTRIES_PER_TX = 8;
const MAX_LEAVES = 4096;
/** a pending commit older than this is past its blockhash: if the chain does not show it, it never landed */
const PENDING_SETTLE_MS = 150_000;

/** What the brain document reads from the AI client (duck-typed: tests pass a plain object). */
export interface AiInfo { provider?: string; models?: { parse: string; sensor: string }; enabled?: boolean; available?: () => boolean }

export interface CommitRow {
  id: number; agent_id: string; kind: 'mind' | 'batch' | 'legacy'; entry: string; count: number; first_id: number | null; last_id: number | null;
  mind_json: string | null; retro: number; status: 'queued' | 'pending' | 'confirmed' | 'failed'; seq: number | null; tx: string | null;
  fee_lamports: number | null; ts: number; confirmed_at: number | null; error: string | null;
}

export const agentKey = (a: AgentRow) => new PublicKey(a.mint ?? JSON.parse(a.launch_json || '{}').privateId ?? a.id);
const isOn = (db: DB) => getSettings(db).hiddenFeatures.proofOfMind !== 'off';

/** The brain of an agent: everything that decides what it does, without the time of recording. */
export function brainOf(a: AgentRow, ai: AiInfo) {
  const comp = JSON.parse(a.compile_json) as CompileResult;
  const sensors = comp.rules.sensors ?? [];
  const lv = comp.rules.learn ? activeVersion(a.id) : null;
  return {
    ai: {
      provider: ai.provider ?? 'none', enabled: ai.enabled ?? !!ai.available?.(),
      models: { parse: ai.models?.parse ?? null, sensor: ai.models?.sensor ?? null },
      params: { sensor: { ...SENSOR_PARAMS }, parse: { temperature: 0, maxTokens: 4000, responseFormat: 'json_object' } },
    },
    prompts: {
      sensorSystem: SENSOR_SYSTEM,
      sensorQuestions: Object.fromEntries(sensors.map(s => [s.id, SENSORS[s.id]?.question ?? null])),
      parseSystemSha256: sha256Hex(systemPrompt()),
    },
    strategy: { strategyHash: comp.onchain.strategyHash, parsedBy: comp.engine },
    // a self-learning agent's brain is the version it trades by now (a new version = a new fingerprint)
    rules: lv && lv.version > 1 ? { rulesHash: lv.hash, rules: lv.rules, launchRulesHash: comp.onchain.rulesHash, learnVersion: lv.version } : { rulesHash: comp.onchain.rulesHash, rules: comp.rules },
    sensors,
    engine: { ...ENGINE, source: engineSource() },
  };
}

export function mindDoc(a: AgentRow, brain: ReturnType<typeof brainOf>, record: { retroactive: boolean; recordedAt: number; previous: string | null }) {
  return canonical({
    v: 'cm-mind/1',
    agent: { id: a.id, account: a.agent_pda, name: a.name, mode: a.mode, createdAt: a.created_at, launchedAt: a.launched_at },
    brain,
    record: { ...record, note: record.retroactive ? 'Recorded after the agent started trading: it describes the brain at the time of recording.' : null },
  });
}

export class ProofOfMind {
  db: DB; ai: AiInfo; busy = false; timer: NodeJS.Timeout | null = null;
  /** cached onchain reads per agent account */
  private reads = new Map<string, { at: number; v: { logHash: string; logCount: number } | null; err?: string }>();
  last: { at: number; result: unknown } | null = null;
  constructor(db: DB, ai: AiInfo) { this.db = db; this.ai = ai; }

  start(everyMs = 60_000) {
    if (this.timer) return;
    this.migrateLegacy();
    this.refreshMinds();
    this.timer = setInterval(() => void this.tick().catch(() => null), everyMs);
    setTimeout(() => void this.tick().catch(() => null), 15_000);
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  agents(): AgentRow[] {
    return this.db.prepare("SELECT * FROM agents WHERE agent_pda IS NOT NULL AND status IN ('live','paused','stopped')").all() as unknown as AgentRow[];
  }
  rows(agentId: string, where = '1=1'): CommitRow[] {
    return this.db.prepare(`SELECT * FROM pom_commits WHERE agent_id = ? AND ${where} ORDER BY id`).all(agentId) as unknown as CommitRow[];
  }
  /** Confirmed chain entries in chain order. */
  chain(agentId: string): CommitRow[] {
    return this.db.prepare("SELECT * FROM pom_commits WHERE agent_id = ? AND status = 'confirmed' ORDER BY seq").all(agentId) as unknown as CommitRow[];
  }
  expected(agentId: string) {
    const ch = this.chain(agentId);
    return { logHash: chainReplay(ch.map(r => r.entry)), logCount: ch.reduce((s, r) => s + r.count, 0), entries: ch.length };
  }
  private nextSeq(agentId: string) {
    return Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) m FROM pom_commits WHERE agent_id = ?').get(agentId) as { m: number }).m) + 1;
  }
  private confirm(r: CommitRow, tx: string | null) {
    this.db.prepare("UPDATE pom_commits SET status = 'confirmed', seq = ?, tx = COALESCE(?, tx), confirmed_at = ?, error = NULL WHERE id = ?").run(this.nextSeq(r.agent_id), tx, Date.now(), r.id);
  }
  private fail(r: CommitRow, err: string) {
    // a lost batch frees its decisions for the next one; a lost mind goes back to the queue
    if (r.kind === 'batch') {
      this.db.prepare("UPDATE pom_commits SET status = 'failed', error = ? WHERE id = ?").run(err.slice(0, 300), r.id);
      this.db.prepare('UPDATE decisions SET pom_commit = NULL WHERE pom_commit = ?').run(r.id);
    } else this.db.prepare("UPDATE pom_commits SET status = 'queued', tx = NULL, error = ? WHERE id = ?").run(err.slice(0, 300), r.id);
  }

  /** Hourly hashes written before this update are part of the same chain. */
  migrateLegacy() {
    const rows = this.db.prepare('SELECT * FROM log_batches WHERE tx IS NOT NULL ORDER BY id').all() as unknown as { id: number; agent_id: string; ts: number; first_id: number; last_id: number; count: number; hash: string; tx: string }[];
    for (const b of rows) {
      if (this.db.prepare("SELECT 1 FROM pom_commits WHERE kind = 'legacy' AND tx = ?").get(b.tx)) continue;
      this.db.prepare("INSERT INTO pom_commits (agent_id, kind, entry, count, first_id, last_id, status, seq, tx, ts, confirmed_at) VALUES (?,?,?,?,?,?,'confirmed',?,?,?,?)")
        .run(b.agent_id, 'legacy', b.hash, b.count, b.first_id, b.last_id, this.nextSeq(b.agent_id), b.tx, b.ts, b.ts);
    }
  }
  /** Called by the legacy hourly job (Proof of Mind off) after its LogDecisions landed. */
  recordLegacy(agentId: string, hash: string, count: number, firstId: number, lastId: number, tx: string) {
    this.db.prepare("INSERT INTO pom_commits (agent_id, kind, entry, count, first_id, last_id, status, seq, tx, ts, confirmed_at) VALUES (?,?,?,?,?,?,'confirmed',?,?,?,?)")
      .run(agentId, 'legacy', hash, count, firstId, lastId, this.nextSeq(agentId), tx, Date.now(), Date.now());
  }

  /** Current brain per agent: a new fingerprint is queued when there is none yet or the brain changed. */
  refreshMinds() {
    for (const a of this.agents()) {
      try {
        const brain = brainOf(a, this.ai);
        const lastRow = this.db.prepare("SELECT * FROM pom_commits WHERE agent_id = ? AND kind = 'mind' AND status != 'failed' ORDER BY id DESC LIMIT 1").get(a.id) as CommitRow | undefined;
        if (lastRow?.mind_json && canonical(JSON.parse(lastRow.mind_json).brain) === canonical(brain)) { pomMinds.set(a.id, lastRow.entry); continue; }
        // retroactive = the agent made decisions before its first fingerprint was recorded
        const retro = !lastRow && !!this.db.prepare('SELECT 1 FROM decisions WHERE agent_id = ? LIMIT 1').get(a.id);
        const now = Date.now();
        const doc = mindDoc(a, brain, { retroactive: retro, recordedAt: now, previous: lastRow?.entry ?? null });
        const h = sha256Hex(doc);
        this.db.prepare("INSERT INTO pom_commits (agent_id, kind, entry, count, mind_json, retro, status, ts) VALUES (?,?,?,0,?,?,'queued',?)").run(a.id, 'mind', h, doc, retro ? 1 : 0, now);
        pomMinds.set(a.id, h);
      } catch { /* bad compile_json: no fingerprint, decisions carry mind = null */ }
    }
  }

  async readOnchain(a: AgentRow, maxAgeMs = 20_000): Promise<{ logHash: string; logCount: number } | null> {
    const k = a.agent_pda!;
    const c = this.reads.get(k);
    if (c && Date.now() - c.at < maxAgeMs) { if (c.err) throw new Error(c.err); return c.v; }
    try {
      const acc = await conn().getAccountInfo(new PublicKey(k), 'confirmed');
      const v = acc ? (() => { const d = cm.decodeAgent(acc.data); return { logHash: d.logHash, logCount: Number(d.logCount) }; })() : null;
      this.reads.set(k, { at: Date.now(), v });
      return v;
    } catch (e) {
      const err = String((e as Error).message ?? e).slice(0, 200);
      this.reads.set(k, { at: Date.now(), v: null, err });
      throw new Error(err);
    }
  }

  /**
   * Pending commits (sent, outcome unknown) are settled against the agent account: chain(confirmed + pending)
   * on chain = landed; chain(confirmed) on chain and old enough = never landed. Anything else = diverged.
   */
  async reconcile(a: AgentRow): Promise<'ok' | 'wait' | 'diverged'> {
    const pend = this.rows(a.id, "status = 'pending'");
    const exp = this.expected(a.id);
    if (!pend.length) {
      const on = await this.readOnchain(a, 0);
      if (!on) return 'wait';
      return on.logHash === exp.logHash && on.logCount === exp.logCount ? 'ok' : 'diverged';
    }
    const on = await this.readOnchain(a, 0);
    if (!on) return 'wait';
    // pending rows of one tx land together, in id order (= instruction order)
    const byTx = new Map<string, CommitRow[]>();
    for (const r of pend) byTx.set(r.tx ?? `none${r.id}`, [...(byTx.get(r.tx ?? `none${r.id}`) ?? []), r]);
    let hash = exp.logHash, count = exp.logCount;
    for (const group of byTx.values()) {
      const h2 = chainReplay(group.map(r => r.entry), hash), c2 = count + group.reduce((s, r) => s + r.count, 0);
      if (on.logHash === h2 && on.logCount === c2) { for (const r of group) this.confirm(r, null); this.reads.delete(a.agent_pda!); return 'ok'; }
    }
    if (on.logHash === hash && on.logCount === count) {
      if (pend.every(r => Date.now() - r.ts > PENDING_SETTLE_MS)) { for (const r of pend) this.fail(r, 'did not land'); return 'ok'; }
      return 'wait';
    }
    return 'diverged';
  }

  /** One round: fingerprints always; onchain commits only while the update is not off. */
  async tick(opts: { force?: boolean } = {}) {
    if (this.busy) return { skipped: 'busy' };
    this.busy = true;
    try {
      this.refreshMinds();
      if (!isOn(this.db) || !hasExecutor()) return { skipped: isOn(this.db) ? 'no executor' : 'off' };
      const every = getSettings(this.db).proofOfMind.batchMinutes * 60_000;
      const lastBatch = Number(kvGet(this.db, 'pom_last_batch') ?? 0);
      const batchDue = opts.force || Date.now() - lastBatch >= every;
      const result = await this.commit(batchDue);
      if (batchDue) kvSet(this.db, 'pom_last_batch', String(Date.now()));
      this.last = { at: Date.now(), result };
      return result;
    } finally { this.busy = false; }
  }

  /** Builds the entries (queued minds first, then the decision batch) and sends them, several agents per tx. */
  async commit(withBatches: boolean) {
    const plan: { a: AgentRow; rows: CommitRow[] }[] = [];
    const report: Record<string, string> = {};
    for (const a of this.agents()) {
      let st: Awaited<ReturnType<ProofOfMind['reconcile']>>;
      try { st = await this.reconcile(a); } catch (e) { report[a.id] = `rpc: ${String((e as Error).message).slice(0, 80)}`; continue; }
      if (st !== 'ok') { report[a.id] = st; continue; }
      const rows = this.rows(a.id, "status = 'queued'");
      if (withBatches) {
        const leaves = this.db.prepare('SELECT id, pom_leaf FROM decisions WHERE agent_id = ? AND pom_leaf IS NOT NULL AND pom_commit IS NULL ORDER BY id LIMIT ?').all(a.id, MAX_LEAVES) as { id: number; pom_leaf: string }[];
        if (leaves.length) {
          const root = merkleRoot(leaves.map(l => l.pom_leaf));
          const ins = this.db.prepare("INSERT INTO pom_commits (agent_id, kind, entry, count, first_id, last_id, status, ts) VALUES (?,?,?,?,?,?,'queued',?)")
            .run(a.id, 'batch', root, leaves.length, leaves[0].id, leaves.at(-1)!.id, Date.now());
          const bid = Number(ins.lastInsertRowid);
          this.db.prepare('UPDATE decisions SET pom_commit = ? WHERE agent_id = ? AND id BETWEEN ? AND ? AND pom_leaf IS NOT NULL AND pom_commit IS NULL').run(bid, a.id, leaves[0].id, leaves.at(-1)!.id);
          rows.push(this.db.prepare('SELECT * FROM pom_commits WHERE id = ?').get(bid) as unknown as CommitRow);
        }
      }
      if (rows.length) plan.push({ a, rows });
      else report[a.id] = 'nothing new';
    }
    // pack whole agents into transactions (an agent's entries never span two txs)
    const txs: { a: AgentRow; rows: CommitRow[] }[][] = [];
    for (const p of plan) {
      const cur = txs.at(-1);
      const n = cur ? cur.reduce((s, x) => s + x.rows.length, 0) : Infinity;
      if (cur && n + p.rows.length <= MAX_ENTRIES_PER_TX) cur.push(p); else txs.push([p]);
    }
    const pid = programId(), ex = executor();
    for (const group of txs) {
      const all = group.flatMap(g => g.rows.map(r => ({ r, id: agentKey(g.a) })));
      const ixs: TransactionInstruction[] = all.map(({ r, id }) => cm.ixLogDecisions(pid, ex.publicKey, id, Buffer.from(r.entry, 'hex'), r.count));
      ixs.push(new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(MEMO_TEXT) }));
      const cu = 2_000 + 8_000 * all.length + 6_000;
      const fee = Math.ceil((BASE_FEE + (cu * priorityFees.defaultMicro) / 1e6) / all.length);
      const mark = (sig: string) => { for (const { r } of all) this.db.prepare("UPDATE pom_commits SET status = 'pending', tx = ?, fee_lamports = ?, ts = ? WHERE id = ?").run(sig, fee, Date.now(), r.id); };
      try {
        const sig = await sendIxs(ixs, [ex], { cuLimit: cu, onSigned: mark });
        for (const { r } of all) this.confirm(r, sig);
        for (const g of group) { this.reads.delete(g.a.agent_pda!); report[g.a.id] = `${g.rows.map(r => r.kind).join('+')}: ${sig}`; }
      } catch (e) {
        // outcome unknown (pending, settled by reconcile next round) unless it never left
        const msg = decodeProgramError(e);
        for (const { r } of all) {
          const now = this.db.prepare('SELECT status FROM pom_commits WHERE id = ?').get(r.id) as { status: string };
          if (now.status !== 'pending') this.fail(r, msg);
          else this.db.prepare('UPDATE pom_commits SET error = ? WHERE id = ?').run(msg.slice(0, 300), r.id);
        }
        for (const g of group) report[g.a.id] = `failed: ${msg.slice(0, 120)}`;
      }
    }
    return report;
  }

  // ---------------------------------------------------------------- public views
  private nextBatchAt() {
    if (!isOn(this.db)) return null;
    return Number(kvGet(this.db, 'pom_last_batch') ?? 0) + getSettings(this.db).proofOfMind.batchMinutes * 60_000;
  }
  costs(agentId?: string) {
    const since = Date.now() - 86_400_000;
    const q = this.db.prepare(`SELECT COUNT(DISTINCT tx) txs, COALESCE(SUM(fee_lamports), 0) l FROM pom_commits WHERE status = 'confirmed' AND kind != 'legacy' AND confirmed_at > ? ${agentId ? 'AND agent_id = ?' : ''}`)
      .get(...(agentId ? [since, agentId] : [since])) as { txs: number; l: number };
    return { txLast24h: q.txs, lamportsLast24h: q.l, solLast24h: q.l / 1e9 };
  }

  async proofsFor(a: AgentRow, limit = 30) {
    const exp = this.expected(a.id);
    let onchain: { logHash: string; logCount: number } | null = null, onchainError: string | null = null;
    try { onchain = await this.readOnchain(a); } catch (e) { onchainError = (e as Error).message; }
    const view = (r: CommitRow) => ({ id: r.id, kind: r.kind, entry: r.entry, count: r.count, firstDecisionId: r.first_id, lastDecisionId: r.last_id, status: r.status, seq: r.seq,
      tx: r.tx, explorer: r.tx ? explorerTx(r.tx) : null, at: r.confirmed_at ?? r.ts });
    const minds = (this.db.prepare("SELECT * FROM pom_commits WHERE agent_id = ? AND kind = 'mind' AND status != 'failed' ORDER BY id DESC").all(a.id) as unknown as CommitRow[])
      .map(r => ({ ...view(r), hash: r.entry, retroactive: !!r.retro, json: r.mind_json }));
    const batches = (this.db.prepare("SELECT * FROM pom_commits WHERE agent_id = ? AND kind = 'batch' AND status != 'failed' ORDER BY id DESC LIMIT ?").all(a.id, limit) as unknown as CommitRow[]).map(view);
    const d = this.db.prepare('SELECT COUNT(*) total, SUM(pom_leaf IS NOT NULL) hashed, SUM(c.status = \'confirmed\') committed FROM decisions LEFT JOIN pom_commits c ON c.id = decisions.pom_commit WHERE decisions.agent_id = ?').get(a.id) as { total: number; hashed: number | null; committed: number | null };
    return {
      agent: { id: a.id, name: a.name, account: a.agent_pda, idKey: agentKey(a).toBase58() },
      program: config.programId, cluster: config.cluster, memo: MEMO_TEXT,
      mind: minds[0] ?? null, minds,
      batches,
      chain: this.chain(a.id).map(r => ({ seq: r.seq, kind: r.kind, entry: r.entry, count: r.count, tx: r.tx })),
      expected: { logHash: exp.logHash, logCount: exp.logCount },
      onchain, onchainError, match: !!onchain && onchain.logHash === exp.logHash && onchain.logCount === exp.logCount,
      decisions: { total: d.total, hashed: d.hashed ?? 0, committedOnchain: d.committed ?? 0, waiting: (d.hashed ?? 0) - (d.committed ?? 0) },
      schedule: { batchMinutes: getSettings(this.db).proofOfMind.batchMinutes, nextBatchAt: this.nextBatchAt() },
      cost: this.costs(a.id),
      howTo: { start: ZERO32, step: 'log_hash = sha256(log_hash || entry) for every chain entry in seq order', leaf: 'sha256(utf8 json)', node: 'sha256(0x01 || left || right), odd last node moves up' },
    };
  }

  decisionProof(decisionId: number) {
    const d = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(decisionId) as { id: number; agent_id: string; ts: number; action: string; mint: string | null; symbol: string | null; reason: string; tx: string | null; pom_json: string | null; pom_leaf: string | null; pom_commit: number | null } | undefined;
    if (!d) return null;
    const c = d.pom_commit ? this.db.prepare('SELECT * FROM pom_commits WHERE id = ?').get(d.pom_commit) as CommitRow | undefined : undefined;
    let path: ReturnType<typeof merklePath> | null = null, index: number | null = null;
    if (c && d.pom_leaf) {
      const leaves = (this.db.prepare('SELECT id, pom_leaf FROM decisions WHERE pom_commit = ? ORDER BY id').all(c.id) as { id: number; pom_leaf: string }[]);
      index = leaves.findIndex(l => l.id === d.id);
      path = merklePath(leaves.map(l => l.pom_leaf), index);
    }
    const mindHash = d.pom_json ? (JSON.parse(d.pom_json).mind as string | null) : null;
    const mind = mindHash ? this.db.prepare("SELECT * FROM pom_commits WHERE agent_id = ? AND kind = 'mind' AND entry = ? ORDER BY id DESC LIMIT 1").get(d.agent_id, mindHash) as CommitRow | undefined : undefined;
    return {
      decision: { id: d.id, agentId: d.agent_id, ts: d.ts, action: d.action, mint: d.mint, symbol: d.symbol, reason: d.reason, tx: d.tx },
      json: d.pom_json, leaf: d.pom_leaf,
      commit: c ? { id: c.id, root: c.entry, count: c.count, index, status: c.status, seq: c.seq, tx: c.tx, explorer: c.tx ? explorerTx(c.tx) : null, at: c.confirmed_at ?? c.ts } : null,
      path,
      mind: mindHash ? { hash: mindHash, status: mind?.status ?? null, tx: mind?.tx ?? null, explorer: mind?.tx ? explorerTx(mind.tx) : null, retroactive: !!mind?.retro } : null,
      nextBatchAt: c ? null : this.nextBatchAt(),
      note: d.pom_leaf ? null : 'This decision was made before Proof of Mind recorded decision documents.',
    };
  }
}

let shared: ProofOfMind | null = null;
export function proofOfMind(db: DB, ai: AiInfo): ProofOfMind {
  if (!shared || shared.db !== db) shared = new ProofOfMind(db, ai);
  return shared;
}
