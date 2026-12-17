// Copy trading: the user picks an agent, a portfolio wallet, an amount per trade and a total
// limit; every agent buy/sell is repeated on that wallet until the user turns it off. The tier
// fee (0.5% / 0.25% / 0 by default) of each copied trade goes to the platform token buyback.
import { randomUUID } from 'node:crypto';
import type { DB, AgentRow } from '../db.ts';
import type { TradeEvent } from '../engine/runner.ts';
import { getSettings } from './settings.ts';
import { canCopyMore, copyFee } from './economics.ts';
import { tierFor } from './token.ts';
import { mustWallet, walletKeypair, logWalletEvent } from './portfolio.ts';
import type { WalletRow } from './portfolio.ts';
import { HttpError } from '../services/agents.ts';
import { config } from '../config.ts';
import * as jup from '../data/jupiter.ts';
import { buyToken, sellToken, solBalance, tokenBalanceOf, transferSol } from '../chain/wallet.ts';
import { conn } from '../chain/conn.ts';
import { isNoRoute, curve } from '../engine/trader.ts';
import { treasuryAddress } from './treasury.ts';
import { alertAdmin } from './usage.ts';

export interface CopyRow { id: string; user_id: string; agent_id: string; wallet_id: string; per_trade_lamports: number; total_limit_lamports: number; spent_lamports: number; status: string; created_at: number; stopped_at: number | null }
const MIN_COPY_LAMPORTS = 1_000_000n;
const FEE_RESERVE = 3_000_000n; // ATA rent + network fees kept in the wallet on live copies

/** Execution backend for copies (paper = live quotes, no tx; live = real swaps from the wallet). Tests replace it. */
export interface CopyExec {
  mode: 'paper' | 'live';
  buy(w: WalletRow, mint: string, lamports: bigint, slippageBps: number): Promise<{ qty: bigint; tx: string | null }>;
  sell(w: WalletRow, mint: string, qty: bigint, slippageBps: number): Promise<{ lamports: bigint; tx: string | null }>;
  chargeFee(w: WalletRow, lamports: bigint): Promise<string | null>;
}

export const paperExec: CopyExec = {
  mode: 'paper',
  async buy(_w, mint, lamports, slip) { const q = await jup.withLane('trade', () => jup.quote(jup.SOL_MINT, mint, lamports, slip)); return { qty: BigInt(q.outAmount), tx: null }; },
  async sell(_w, mint, qty, slip) {
    // curve coin: valued on the curve like the agent's own exit (no Jupiter call)
    const onCurve = await curve.sellValue(mint, qty, { capByRealReserves: false }).catch(() => null);
    if (onCurve != null) return { lamports: onCurve, tx: null };
    try { const q = await jup.withLane('trade', () => jup.quote(mint, jup.SOL_MINT, qty, slip)); return { lamports: BigInt(q.outAmount), tx: null }; }
    catch (e) {
      if (!isNoRoute(e)) throw e;
      // same paper rule as the agent: a coin still on the pump.fun curve is valued on the curve
      const c = await curve.sellValue(mint, qty, { capByRealReserves: false }).catch(() => null);
      return { lamports: c ?? 0n, tx: null };
    }
  },
  async chargeFee() { return null; },
};
/** Wallet changes in a confirmed tx: SOL (plus the network fee it paid as fee payer) and tokens of `mint`. */
export async function walletDeltasInTx(sig: string, owner: string, mint: string): Promise<{ sol: bigint; tokens: bigint } | null> {
  for (let i = 0; i < 6; i++) {
    const t = await conn().getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }).catch(() => null);
    if (t?.meta) {
      const keys = t.transaction.message.getAccountKeys({ accountKeysFromLookups: t.meta.loadedAddresses }).staticAccountKeys.map(k => k.toBase58());
      const k = keys.indexOf(owner);
      const sol = k < 0 ? 0n : BigInt(t.meta.postBalances[k] - t.meta.preBalances[k] + (k === 0 ? t.meta.fee : 0));
      const amt = (xs: typeof t.meta.postTokenBalances) => BigInt(xs?.find(b => b.mint === mint && b.owner === owner)?.uiTokenAmount.amount ?? '0');
      return { sol, tokens: amt(t.meta.postTokenBalances) - amt(t.meta.preTokenBalances) };
    }
    await new Promise(r => setTimeout(r, 1500));
  }
  return null;
}

export const liveExec: CopyExec = {
  mode: 'live',
  async buy(w, mint, lamports, slip) {
    const bal = BigInt(await solBalance(w.address));
    if (bal < lamports + FEE_RESERVE) throw new Error(`not enough SOL in the wallet (${Number(bal) / 1e9} SOL)`);
    const before = await tokenBalanceOf(w.address, mint).catch(() => 0n);
    const r = await buyToken(walletKeypair(w), mint, lamports, slip);
    // amount from the tx itself: a balance read right after the tx can be stale (mainnet: 0 was booked,
    // so the agent's sell was never repeated and the tokens stayed in the wallet)
    const d = await walletDeltasInTx(r.tx, w.address, mint);
    if (d && d.tokens > 0n) return { qty: d.tokens, tx: r.tx };
    const after = await tokenBalanceOf(w.address, mint).catch(() => before + r.expectedOut);
    return { qty: after > before ? after - before : r.expectedOut, tx: r.tx };
  },
  async sell(w, mint, qty, slip) {
    const held = await tokenBalanceOf(w.address, mint).catch(() => qty);
    const amount = held < qty ? held : qty;
    if (amount <= 0n) return { lamports: 0n, tx: null };
    const before = BigInt(await solBalance(w.address));
    const r = await sellToken(walletKeypair(w), mint, amount, slip);
    const d = await walletDeltasInTx(r.tx, w.address, mint);
    if (d) return { lamports: d.sol > 0n ? d.sol : 0n, tx: r.tx };
    const after = BigInt(await solBalance(w.address));
    return { lamports: after > before ? after - before : r.expectedOut, tx: r.tx };
  },
  async chargeFee(w, lamports) {
    const to = treasuryAddress();
    if (!to || lamports <= 0n) return null;
    return transferSol(walletKeypair(w), to, lamports);
  },
};
export function defaultExec(): CopyExec { return config.executionMode === 'live' ? liveExec : paperExec; }

export function activeCopies(db: DB, userId: string): CopyRow[] {
  return db.prepare("SELECT * FROM copies WHERE user_id = ? AND status = 'active'").all(userId) as unknown as CopyRow[];
}

export async function startCopy(db: DB, userId: string, inp: { agentId: string; walletId: string; perTradeLamports: number; totalLimitLamports: number }): Promise<CopyRow> {
  const a = db.prepare("SELECT * FROM agents WHERE (id = ? OR mint = ?) AND hidden = 0 AND mode != 'private'").get(inp.agentId, inp.agentId) as AgentRow | undefined;
  if (!a || a.status !== 'live') throw new HttpError(404, 'agent is not live');
  const w = mustWallet(db, userId, inp.walletId);
  if (inp.perTradeLamports < Number(MIN_COPY_LAMPORTS)) throw new HttpError(400, 'amount per trade must be at least 0.001 SOL');
  if (inp.totalLimitLamports < inp.perTradeLamports) throw new HttpError(400, 'total limit must be at least the amount per trade');
  const act = activeCopies(db, userId);
  const same = act.find(c => c.agent_id === a.id);
  if (same) throw new HttpError(409, 'you already copy this agent: stop it first to change the settings');
  const tier = await tierFor(db, userId);
  if (!canCopyMore(tier, act.length)) throw new HttpError(403, `your tier (${tier.name}) allows copying ${tier.copyAgents} agent${tier.copyAgents === 1 ? '' : 's'} at once`);
  if (config.executionMode === 'live') {
    const bal = BigInt(await solBalance(w.address).catch(() => 0));
    if (bal < BigInt(inp.perTradeLamports) + FEE_RESERVE) throw new HttpError(400, `top up the wallet first: it has ${Number(bal) / 1e9} SOL, one copied trade needs ${(inp.perTradeLamports + Number(FEE_RESERVE)) / 1e9} SOL`);
  }
  const id = randomUUID().replace(/-/g, '').slice(0, 16);
  db.prepare("INSERT INTO copies (id, user_id, agent_id, wallet_id, per_trade_lamports, total_limit_lamports, status, created_at) VALUES (?,?,?,?,?,?,'active',?)")
    .run(id, userId, a.id, w.id, inp.perTradeLamports, inp.totalLimitLamports, Date.now());
  return db.prepare('SELECT * FROM copies WHERE id = ?').get(id) as unknown as CopyRow;
}

export function stopCopy(db: DB, userId: string, copyId: string): CopyRow {
  const c = db.prepare('SELECT * FROM copies WHERE id = ? AND user_id = ?').get(copyId, userId) as CopyRow | undefined;
  if (!c) throw new HttpError(404, 'copy not found');
  if (c.status === 'active') db.prepare("UPDATE copies SET status = 'stopped', stopped_at = ? WHERE id = ?").run(Date.now(), c.id);
  return db.prepare('SELECT * FROM copies WHERE id = ?').get(c.id) as unknown as CopyRow;
}

/** Net copied position of one copy in one mint. */
function heldQty(db: DB, copyId: string, mint: string): bigint {
  const rows = db.prepare("SELECT side, qty FROM copy_trades WHERE copy_id = ? AND mint = ? AND status = 'ok'").all(copyId, mint) as { side: string; qty: string }[];
  return rows.reduce((s, r) => s + (r.side === 'buy' ? BigInt(r.qty) : -BigInt(r.qty)), 0n);
}

export class Copier {
  db: DB; exec: CopyExec;
  private chains = new Map<string, Promise<void>>();
  constructor(db: DB, exec: CopyExec = defaultExec()) { this.db = db; this.exec = exec; }

  /** Hook for the agent runner (fire-and-forget, serialised per copy). */
  onTrade = (e: TradeEvent) => {
    const copies = this.db.prepare(`SELECT * FROM copies WHERE agent_id = ? AND (status = 'active' OR (status = 'limit_reached' AND ? = 'sell'))`).all(e.agent.id, e.side) as unknown as CopyRow[];
    for (const c of copies) {
      const prev = this.chains.get(c.id) ?? Promise.resolve();
      const next = prev.then(() => this.copyOne(c.id, e)).catch(() => undefined);
      this.chains.set(c.id, next);
    }
  };

  /** Waits for all queued copies (tests, shutdown). */
  async idle() { await Promise.all([...this.chains.values()]); }

  /**
   * Catches up missed exits (e.g. the agent sold while the server restarted): an active copy
   * still holding a mint the agent no longer holds gets a sell queued.
   */
  reconcile(): number {
    const db = this.db;
    const rows = db.prepare(`SELECT ct.copy_id, ct.agent_id, ct.mint, MAX(ct.symbol) symbol,
        SUM(CASE WHEN ct.side = 'buy' THEN CAST(ct.qty AS INTEGER) ELSE -CAST(ct.qty AS INTEGER) END) held
      FROM copy_trades ct JOIN copies c ON c.id = ct.copy_id
      WHERE ct.status = 'ok' AND c.status IN ('active', 'limit_reached') GROUP BY ct.copy_id, ct.mint HAVING held > 0`).all() as { copy_id: string; agent_id: string; mint: string; symbol: string | null }[];
    let n = 0;
    for (const r of rows) {
      const open = db.prepare("SELECT 1 FROM positions WHERE agent_id = ? AND mint = ? AND status = 'open' LIMIT 1").get(r.agent_id, r.mint);
      if (open) continue;
      const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(r.agent_id) as AgentRow | undefined;
      if (!agent) continue;
      const e: TradeEvent = { agent, side: 'sell', mint: r.mint, symbol: r.symbol, lamports: 0n, qty: 0n, tx: null };
      const prev = this.chains.get(r.copy_id) ?? Promise.resolve();
      this.chains.set(r.copy_id, prev.then(() => this.copyOne(r.copy_id, e, true)).catch(() => undefined));
      n++;
    }
    return n;
  }

  async copyOne(copyId: string, e: TradeEvent, catchUp = false): Promise<void> {
    const db = this.db;
    const c = db.prepare('SELECT * FROM copies WHERE id = ?').get(copyId) as CopyRow | undefined;
    // exits are still mirrored after the total limit is used up; a stopped copy keeps its positions
    if (!c || !(c.status === 'active' || (catchUp || e.side === 'sell') && c.status === 'limit_reached')) return;
    const w = db.prepare('SELECT * FROM wallets WHERE id = ?').get(c.wallet_id) as WalletRow | undefined;
    if (!w) return;
    const s = getSettings(db);
    const tier = await tierFor(db, c.user_id);
    const ins = (side: string, lamports: bigint, qty: bigint, fee: bigint, tx: string | null, status: string, error: string | null = null) =>
      db.prepare('INSERT INTO copy_trades (copy_id, agent_id, user_id, wallet_id, ts, side, mint, symbol, lamports, qty, fee_lamports, fee_bps, mode, tx, status, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(c.id, c.agent_id, c.user_id, c.wallet_id, Date.now(), side, e.mint, e.symbol, Number(lamports), qty.toString(), Number(fee), tier.copyFeeBps, this.exec.mode, tx, status, error);
    try {
      if (e.side === 'buy') {
        const left = BigInt(c.total_limit_lamports - c.spent_lamports);
        const size = BigInt(c.per_trade_lamports) < left ? BigInt(c.per_trade_lamports) : left;
        if (size < MIN_COPY_LAMPORTS) { db.prepare("UPDATE copies SET status = 'limit_reached', stopped_at = ? WHERE id = ?").run(Date.now(), c.id); return; }
        const fee = copyFee(size, tier);
        const r = await this.exec.buy(w, e.mint, size - fee, s.copytrade.slippageBps);
        const feeTx = fee > 0n ? await this.exec.chargeFee(w, fee).catch(() => null) : null;
        ins('buy', size - fee, r.qty, fee, r.tx, 'ok');
        db.prepare('UPDATE copies SET spent_lamports = spent_lamports + ? WHERE id = ?').run(Number(size), c.id);
        if (this.exec.mode === 'live') {
          logWalletEvent(db, w, 'copy_buy', { lamports: size, mint: e.mint, tokenAmount: r.qty.toString(), tx: r.tx, note: `copy of agent ${e.agent.name}` });
          if (fee > 0n && feeTx) db.prepare("INSERT INTO platform_ledger (ts, kind, bucket, lamports, agent_id, tx, note) VALUES (?, 'copy_fee', 'platform_burn', ?, ?, ?, ?)").run(Date.now(), Number(fee), c.agent_id, feeTx, `copy fee ${tier.copyFeeBps / 100}%`);
        }
        if (c.spent_lamports + Number(size) >= c.total_limit_lamports) db.prepare("UPDATE copies SET status = 'limit_reached', stopped_at = ? WHERE id = ?").run(Date.now(), c.id);
      } else {
        const held = heldQty(db, c.id, e.mint);
        if (held <= 0n) return;
        const r = await this.exec.sell(w, e.mint, held, s.copytrade.slippageBps);
        const fee = copyFee(r.lamports, tier);
        const feeTx = fee > 0n ? await this.exec.chargeFee(w, fee).catch(() => null) : null;
        ins('sell', r.lamports - fee, held, fee, r.tx, 'ok');
        if (this.exec.mode === 'live') {
          logWalletEvent(db, w, 'copy_sell', { lamports: r.lamports, mint: e.mint, tokenAmount: held.toString(), tx: r.tx, note: `copy of agent ${e.agent.name}` });
          if (fee > 0n && feeTx) db.prepare("INSERT INTO platform_ledger (ts, kind, bucket, lamports, agent_id, tx, note) VALUES (?, 'copy_fee', 'platform_burn', ?, ?, ?, ?)").run(Date.now(), Number(fee), c.agent_id, feeTx, `copy fee ${tier.copyFeeBps / 100}%`);
        }
      }
    } catch (err) {
      const msg = String((err as Error).message).slice(0, 200);
      ins(e.side, 0n, 0n, 0n, null, 'failed', msg);
      void alertAdmin(db, `copy_fail_${c.id}`, `copy trade failed (copy ${c.id}, agent ${e.agent.name}): ${msg}`, 'warn', 6 * 3_600_000);
    }
  }
}

export function copyView(db: DB, c: CopyRow) {
  const a = db.prepare('SELECT id, name, ticker FROM agents WHERE id = ?').get(c.agent_id) as { id: string; name: string; ticker: string } | undefined;
  const w = db.prepare('SELECT address, label FROM wallets WHERE id = ?').get(c.wallet_id) as { address: string; label: string } | undefined;
  const t = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(fee_lamports),0) fees, COALESCE(SUM(CASE WHEN side='buy' THEN lamports END),0) bought, COALESCE(SUM(CASE WHEN side='sell' THEN lamports END),0) sold FROM copy_trades WHERE copy_id = ? AND status = 'ok'").get(c.id) as { n: number; fees: number; bought: number; sold: number };
  return { id: c.id, status: c.status, agent: a ?? null, wallet: w ?? null, perTradeLamports: c.per_trade_lamports, totalLimitLamports: c.total_limit_lamports, spentLamports: c.spent_lamports,
    createdAt: c.created_at, stoppedAt: c.stopped_at, trades: t.n, feesLamports: t.fees, boughtLamports: t.bought, soldLamports: t.sold };
}
