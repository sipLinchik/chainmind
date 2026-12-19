// Hive Memory (hidden update): one shared memory for every trader on the platform. A coin creator that
// rugged a coin our traders looked at is marked forever, and every trader skips coins of marked creators
// ("Skipped: dev in Hive Memory"). Marks are written onchain as SPL Memo transactions signed by the platform
// executor, each memo carrying the full mark document and the hash of the previous mark (a hash chain):
// nothing can be dropped, changed or reordered later. No program upgrade.
//
// Rug rule (rug-v1), measured on the coin's own bonding-curve transactions, nothing else:
//   the creator wallet sold the coin back to the pump.fun bonding curve within WINDOW minutes after launch,
//   that sale took >= CURVE_SHARE of all SOL in the curve (the money buyers had put in), and the creator
//   left with >= MIN_PROFIT SOL more than it put in. Proof = the creator's sell transaction.
// Good callers (rule "good_caller") are not marked yet: the platform has no caller-based trades to measure.
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import type { DB } from '../db.ts';
import { kvGet, kvSet } from '../db.ts';
import { canonical, sha256Hex, ZERO32 } from '../proof/canonical.ts';
import { getSettings } from '../platform/settings.ts';
import { conn, executor, hasExecutor, sendIxs, explorerTx, priorityFees, decodeProgramError } from '../chain/conn.ts';
import { curveOf } from '../data/launch.ts';

export const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
export const HIVE_MEMO_PREFIX = 'chainmind hive-memory v1 ';
export const RUG_RULE = {
  id: 'rug-v1',
  windowMin: 60,
  curveSharePct: 50,
  minProfitSol: 0.2,
  text: 'Within 60 minutes after launch the creator sold the coin back to its pump.fun bonding curve, took out at least half of the SOL that was in the curve (the money buyers had put in) and left with at least 0.2 SOL more than it put in.',
};
export const GOOD_CALLER_RULE = {
  id: 'good-caller-v1',
  text: 'Coming next: an X caller whose calls our traders closed in profit at least 10 times with a win rate of 60% or more.',
  active: false,
};

export const HIVE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS hive_marks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wallet TEXT NOT NULL, kind TEXT NOT NULL, mint TEXT, symbol TEXT, rule TEXT NOT NULL,
    reason TEXT NOT NULL, facts_json TEXT NOT NULL, proof_tx TEXT, source TEXT NOT NULL,
    seq INTEGER, prev TEXT, doc TEXT, entry TEXT,
    status TEXT NOT NULL,            -- queued | pending | confirmed
    memo_tx TEXT, ts INTEGER NOT NULL, confirmed_at INTEGER, error TEXT,
    UNIQUE (wallet, kind, mint)
  )`,
  'CREATE INDEX IF NOT EXISTS hive_marks_wallet ON hive_marks(wallet)',
  'CREATE TABLE IF NOT EXISTS hive_checked (mint TEXT PRIMARY KEY, at INTEGER NOT NULL, verdict TEXT NOT NULL, note TEXT)',
];
export function hiveMigrate(db: DB) { for (const s of HIVE_SCHEMA) db.exec(s); }

export const hiveOn = (db: DB) => getSettings(db).hiddenFeatures.hiveMemory !== 'off';

// ------------------------------------------------------------------ memory lookups (engine hot path)
let marked: { at: number; db: DB | null; set: Map<string, { kind: string; mint: string | null; symbol: string | null }> } = { at: 0, db: null, set: new Map() };
export function refreshMarked(db: DB) {
  const rows = db.prepare('SELECT wallet, kind, mint, symbol FROM hive_marks ORDER BY id').all() as { wallet: string; kind: string; mint: string | null; symbol: string | null }[];
  const set = new Map<string, { kind: string; mint: string | null; symbol: string | null }>();
  for (const r of rows) if (!set.has(r.wallet)) set.set(r.wallet, r);
  marked = { at: Date.now(), db, set };
}
/** The mark of a creator wallet (rug_dev), or null. Cheap: in-memory, refreshed every 30 s. */
export function rugMarkOf(db: DB, wallet: string | null | undefined) {
  if (!wallet) return null;
  if (marked.db !== db || Date.now() - marked.at > 30_000) { try { refreshMarked(db); } catch { return null; } }
  const m = marked.set.get(wallet);
  return m && m.kind === 'rug_dev' ? m : null;
}

// ------------------------------------------------------------------ rug detection
export interface CurveTx { sig: string; time: number; feePayer: string; curveLamportsDelta: number; curveLamportsBefore: number; devTokenDelta: number; supplyShare?: number }
export interface RugFacts {
  creator: string; mint: string; launchedAt: number;
  sells: { sig: string; minutesAfterLaunch: number; solOut: number; curveSolBefore: number; curveSharePct: number; tokensSoldPct: number | null }[];
  solIn: number; solOut: number; profitSol: number; biggestSell: string | null; maxCurveSharePct: number;
}
export function judgeRug(f: RugFacts): { rug: boolean; reason: string } {
  const big = f.sells.find(s => s.sig === f.biggestSell);
  if (!big) return { rug: false, reason: 'creator did not sell within the window' };
  if (f.maxCurveSharePct < RUG_RULE.curveSharePct) return { rug: false, reason: `creator sales took ${f.maxCurveSharePct.toFixed(0)}% of the curve SOL` };
  if (f.profitSol < RUG_RULE.minProfitSol) return { rug: false, reason: `creator profit ${f.profitSol.toFixed(3)} SOL` };
  const n = f.sells.length;
  return { rug: true, reason: `Creator dumped ${Math.max(1, Math.round(big.minutesAfterLaunch))} min after launch: ${n > 1 ? `${n} sales took` : 'one sale took'} ${f.maxCurveSharePct.toFixed(0)}% of the SOL in the curve (${f.solOut.toFixed(2)} SOL) and left with +${f.profitSol.toFixed(2)} SOL from buyers` };
}

interface RpcTx {
  slot: number; blockTime?: number | null;
  transaction: { message: { accountKeys: ({ pubkey: string } | string)[] } };
  meta: { err: unknown; preBalances: number[]; postBalances: number[]; preTokenBalances?: TB[]; postTokenBalances?: TB[] } | null;
}
interface TB { mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }
export type Rpc = <T>(method: string, params: unknown) => Promise<T>;
const TX_OPTS = { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' };

/** Facts of one creator on one coin from the creator's own transactions in the window (free RPC first). */
export async function creatorFacts(rpc: Rpc, mint: string, creator: string, launchedAt: number, maxTxs = 25): Promise<RugFacts | null> {
  const curve = curveOf(mint);
  const end = launchedAt + RUG_RULE.windowMin * 60_000;
  // newest first; walk back to the launch (creators of rugs are mostly fresh wallets with a short history)
  let before: string | undefined;
  const inWin: { signature: string; blockTime: number }[] = [];
  for (let page = 0; page < 4; page++) {
    const sigs = await rpc<{ signature: string; err: unknown; blockTime?: number | null }[]>('getSignaturesForAddress', [creator, { limit: 1000, ...(before ? { before } : {}) }]);
    for (const s of sigs) if (!s.err && s.blockTime && s.blockTime * 1000 >= launchedAt - 120_000 && s.blockTime * 1000 <= end) inWin.push({ signature: s.signature, blockTime: s.blockTime });
    if (sigs.length < 1000 || (sigs.at(-1)?.blockTime ?? 0) * 1000 < launchedAt - 120_000) break;
    before = sigs.at(-1)!.signature;
    if (page === 3) return null; // too much history to reach the launch cheaply
  }
  if (!inWin.length) return null;
  const list = inWin.sort((a, b) => a.blockTime - b.blockTime).slice(0, maxTxs);
  const f: RugFacts = { creator, mint, launchedAt, sells: [], solIn: 0, solOut: 0, profitSol: 0, biggestSell: null, maxCurveSharePct: 0 };
  let supplyRaw = 0;
  for (const s of list) {
    const t = await rpc<RpcTx | null>('getTransaction', [s.signature, TX_OPTS]).catch(() => null);
    if (!t?.meta || t.meta.err) continue;
    const keys = t.transaction.message.accountKeys.map(k => (typeof k === 'string' ? k : k.pubkey));
    const ci = keys.indexOf(curve);
    if (ci < 0) continue; // not a trade on this coin's curve
    const dl = (t.meta.postBalances[ci] - t.meta.preBalances[ci]) / 1e9;
    const tok = (arr: TB[] | undefined, owner: string) => (arr ?? []).filter(b => b.mint === mint && b.owner === owner).reduce((x, b) => x + Number(b.uiTokenAmount.amount), 0);
    const devDelta = tok(t.meta.postTokenBalances, creator) - tok(t.meta.preTokenBalances, creator);
    if (!supplyRaw) supplyRaw = await rpc<{ value: { amount: string } }>('getTokenSupply', [mint]).then(r => Number(r.value.amount)).catch(() => 0);
    if (dl > 0) f.solIn += dl;
    else if (dl < 0 && devDelta < 0) {
      // rent-exempt minimum of the curve account stays: real SOL before the sale = balance before - rent
      const before = t.meta.preBalances[ci] / 1e9;
      const rentFloor = 0.0015;
      const real = Math.max(1e-9, before - rentFloor);
      const out = -dl;
      f.solOut += out;
      f.sells.push({ sig: s.signature, minutesAfterLaunch: Math.max(0, (s.blockTime * 1000 - launchedAt) / 60_000), solOut: out, curveSolBefore: real,
        curveSharePct: Math.min(100, (out / real) * 100), tokensSoldPct: supplyRaw ? (-devDelta / supplyRaw) * 100 : null });
    }
  }
  f.profitSol = f.solOut - f.solIn;
  // share of the curve the creator took: all its sales in the window / the most SOL the curve held before one of them
  const big = [...f.sells].sort((a, b) => b.solOut - a.solOut)[0];
  const peak = Math.max(0, ...f.sells.map(s => s.curveSolBefore));
  if (big) { f.biggestSell = big.sig; f.maxCurveSharePct = peak > 0 ? Math.min(100, (f.solOut / peak) * 100) : 0; }
  return f;
}

// ------------------------------------------------------------------ marks
export interface MarkInput { wallet: string; kind: 'rug_dev' | 'good_caller'; mint: string | null; symbol: string | null; reason: string; facts: unknown; proofTx: string | null; source: string }
/** Queue a mark (idempotent per wallet + kind + coin). Marks are never deleted. */
export function addMark(db: DB, m: MarkInput): boolean {
  const r = db.prepare("INSERT OR IGNORE INTO hive_marks (wallet, kind, mint, symbol, rule, reason, facts_json, proof_tx, source, status, ts) VALUES (?,?,?,?,?,?,?,?,?,'queued',?)")
    .run(m.wallet, m.kind, m.mint, m.symbol, m.kind === 'rug_dev' ? RUG_RULE.id : GOOD_CALLER_RULE.id, m.reason, canonical(m.facts), m.proofTx, m.source, Date.now());
  if (r.changes) refreshMarked(db);
  return !!r.changes;
}

export interface MarkRow { id: number; wallet: string; kind: string; mint: string | null; symbol: string | null; rule: string; reason: string; facts_json: string; proof_tx: string | null; source: string;
  seq: number | null; prev: string | null; doc: string | null; entry: string | null; status: string; memo_tx: string | null; ts: number; confirmed_at: number | null; error: string | null }

/** The document written into the memo. entry = sha256(doc); the next mark carries it as prev. */
export function markDoc(r: MarkRow, seq: number, prev: string) {
  const f = JSON.parse(r.facts_json) as Record<string, unknown>;
  return canonical({ v: 'cm-hive/1', seq, prev, wallet: r.wallet, kind: r.kind, mint: r.mint, rule: r.rule, proof: r.proof_tx,
    why: { profitSol: f.profitSol, curveSharePct: f.maxCurveSharePct, minutes: f.minutes } });
}

let busy = false;
/** Writes queued marks onchain, one memo per mark, in order (the chain needs the previous entry). */
export async function commitMarks(db: DB, max = 10): Promise<Record<string, unknown>> {
  if (busy) return { skipped: 'busy' };
  if (!hiveOn(db) || !hasExecutor()) return { skipped: hiveOn(db) ? 'no executor' : 'off' };
  busy = true;
  const out: Record<string, unknown> = {};
  try {
    // pending marks: settle by signature status
    for (const p of db.prepare("SELECT * FROM hive_marks WHERE status = 'pending' ORDER BY seq").all() as unknown as MarkRow[]) {
      const st = await conn().getSignatureStatuses([p.memo_tx!], { searchTransactionHistory: true }).then(r => r.value[0]).catch(() => undefined);
      if (st === undefined) return { pending: 'rpc error' };
      if (st && !st.err) db.prepare("UPDATE hive_marks SET status = 'confirmed', confirmed_at = ? WHERE id = ?").run(Date.now(), p.id);
      else if (Date.now() - p.ts > 180_000) db.prepare("UPDATE hive_marks SET status = 'queued', seq = NULL, prev = NULL, doc = NULL, entry = NULL, memo_tx = NULL, error = 'did not land' WHERE id = ?").run(p.id);
      else return { pending: p.id };
    }
    const q = db.prepare("SELECT * FROM hive_marks WHERE status = 'queued' ORDER BY id LIMIT ?").all(max) as unknown as MarkRow[];
    const ex = executor();
    for (const r of q) {
      const last = db.prepare("SELECT seq, entry FROM hive_marks WHERE status = 'confirmed' ORDER BY seq DESC LIMIT 1").get() as { seq: number; entry: string } | undefined;
      const seq = (last?.seq ?? 0) + 1, prev = last?.entry ?? ZERO32;
      const doc = markDoc(r, seq, prev);
      const entry = sha256Hex(doc);
      const memo = new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [{ pubkey: ex.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(HIVE_MEMO_PREFIX + doc) });
      try {
        const sig = await sendIxs([memo], [ex], { cuLimit: 200_000, onSigned: sig => db.prepare("UPDATE hive_marks SET status = 'pending', seq = ?, prev = ?, doc = ?, entry = ?, memo_tx = ?, ts = ? WHERE id = ?").run(seq, prev, doc, entry, sig, Date.now(), r.id) });
        db.prepare("UPDATE hive_marks SET status = 'confirmed', memo_tx = ?, confirmed_at = ?, error = NULL WHERE id = ?").run(sig, Date.now(), r.id);
        out[r.wallet] = sig;
      } catch (e) {
        const logs = ((e as { logs?: string[]; transactionLogs?: string[] })?.logs ?? (e as { transactionLogs?: string[] })?.transactionLogs ?? []).filter(l => !/ComputeBudget/.test(l));
        const msg = (decodeProgramError(e) + (logs.length ? ` | ${logs.slice(-4).join(' | ')}` : '')).slice(-600);
        const now = db.prepare('SELECT status FROM hive_marks WHERE id = ?').get(r.id) as { status: string };
        if (now.status === 'pending' && !/expired|failed/.test(msg)) { db.prepare('UPDATE hive_marks SET error = ? WHERE id = ?').run(msg, r.id); out[r.wallet] = `pending: ${msg}`; break; }
        db.prepare("UPDATE hive_marks SET status = 'queued', seq = NULL, prev = NULL, doc = NULL, entry = NULL, memo_tx = NULL, error = ? WHERE id = ?").run(msg, r.id);
        out[r.wallet] = `failed: ${msg}`;
        break;
      }
    }
    return out;
  } finally { busy = false; }
}

// ------------------------------------------------------------------ public views
const view = (r: MarkRow) => ({
  id: r.id, wallet: r.wallet, kind: r.kind, mint: r.mint, symbol: r.symbol, rule: r.rule, reason: r.reason, facts: JSON.parse(r.facts_json),
  proofTx: r.proof_tx, proofExplorer: r.proof_tx ? explorerTx(r.proof_tx) : null,
  onchain: { status: r.status, seq: r.seq, memoTx: r.memo_tx, memoExplorer: r.memo_tx && r.status === 'confirmed' ? explorerTx(r.memo_tx) : null, entry: r.entry, prev: r.prev, doc: r.doc },
  markedAt: r.ts, confirmedAt: r.confirmed_at,
});
export function walletView(db: DB, wallet: string) {
  const rows = db.prepare('SELECT * FROM hive_marks WHERE wallet = ? ORDER BY id').all(wallet) as unknown as MarkRow[];
  const kinds = [...new Set(rows.map(r => r.kind))];
  return { wallet, inMemory: rows.length > 0, verdict: kinds.includes('rug_dev') ? 'rug_dev' : kinds.includes('good_caller') ? 'good_caller' : 'clean', marks: rows.map(view) };
}
export function hiveOverview(db: DB, limit = 50) {
  const rows = db.prepare('SELECT * FROM hive_marks ORDER BY id DESC LIMIT ?').all(limit) as unknown as MarkRow[];
  const c = db.prepare("SELECT COUNT(*) n, COUNT(DISTINCT wallet) w, SUM(kind = 'rug_dev') rug, SUM(kind = 'good_caller') good, SUM(status = 'confirmed') onchain FROM hive_marks").get() as Record<string, number | null>;
  const checked = db.prepare('SELECT COUNT(*) n FROM hive_checked').get() as { n: number };
  const skips = db.prepare("SELECT COUNT(*) n FROM decisions WHERE action = 'skip' AND reason LIKE 'Skipped: dev in Hive Memory%'").get() as { n: number };
  return {
    stats: { marks: c.n ?? 0, wallets: c.w ?? 0, rugDevs: c.rug ?? 0, goodCallers: c.good ?? 0, onchain: c.onchain ?? 0, coinsChecked: checked.n, tradesSkipped: skips.n },
    rules: { rugDev: RUG_RULE, goodCaller: GOOD_CALLER_RULE },
    memo: { program: MEMO_PROGRAM.toBase58(), prefix: HIVE_MEMO_PREFIX.trim(), signer: hasExecutor() ? executor().publicKey.toBase58() : null },
    howTo: { entry: 'sha256(utf8 doc)', chain: 'every memo doc carries prev = entry of the previous mark (seq - 1); the first prev is 32 zero bytes' },
    recent: rows.map(view),
    lastScan: JSON.parse(kvGet(db, 'hive_last_scan') ?? 'null'),
  };
}
export function setLastScan(db: DB, v: unknown) { kvSet(db, 'hive_last_scan', JSON.stringify(v)); }
