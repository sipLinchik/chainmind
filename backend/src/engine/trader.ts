// Execution backends.
// paper: fills simulated from live Jupiter quotes; bank = on-chain deposits + realised paper PnL.
// live:  real swaps through the Chainmind program (pump.fun curve directly, otherwise Jupiter).
import { PublicKey } from '@solana/web3.js';
import type { TransactionInstruction, AddressLookupTableAccount } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import * as jup from '../data/jupiter.ts';
import * as cm from '../chain/program.ts';
import { conn, programId, executor, sendIxs, priorityFees } from '../chain/conn.ts';
import { pumpBuy, pumpSell, jupiterSwap, onPumpCurve, pumpCurveSellValue } from '../chain/swaps.ts';
import { config } from '../config.ts';

export interface Fill { qty: bigint; lamports: bigint; tx: string | null; route: string }
export interface Trader {
  readonly mode: 'paper' | 'live';
  /** Free bank in lamports (what the agent may trade with). */
  bank(a: AgentRow): Promise<bigint>;
  buy(a: AgentRow, mint: string, lamports: bigint, slippageBps: number, maxAmountIn: bigint): Promise<Fill>;
  sell(a: AgentRow, mint: string, qty: bigint, slippageBps: number): Promise<Fill>;
  /**
   * What the position would sell for right now (executable sell quote, lamports). null = no route
   * (no liquidity). Throws on transient errors. Exits are decided on this value, so the logged PnL
   * of a take profit / stop loss matches the actual sale.
   */
  value?(a: AgentRow, mint: string, qty: bigint, slippageBps: number): Promise<bigint | null>;
}

/** Curve fallback can be swapped in tests. */
export const curve = { sellValue: pumpCurveSellValue };

/**
 * Executable value of a token amount in SOL via the same route the sale will use (3 s cache).
 * Coins still on the pump.fun bonding curve are valued on the curve first: live sells of curve coins
 * go straight to the pump program, and reading the curve costs one Helius call instead of a Jupiter
 * quote (Jupiter is the scarce shared limit: 1 rps for every agent). Everything else: Jupiter quote;
 * if Jupiter has no route, the curve once more (e.g. it could not be read a moment ago).
 */
export async function quoteValue(mint: string, qty: bigint, slippageBps: number, mode: 'paper' | 'live' = 'live'): Promise<bigint | null> {
  const opts = { capByRealReserves: mode === 'live' };
  const onCurve = await curve.sellValue(mint, qty, opts).catch(() => null);
  if (onCurve != null) return onCurve;
  try { return BigInt((await jup.withLane('exit', () => jup.quote(mint, jup.SOL_MINT, qty, slippageBps))).outAmount); }
  catch (e) {
    if (!isNoRoute(e)) throw e;
    return curve.sellValue(mint, qty, opts).catch(() => null);
  }
}

/** Deposits seen on-chain for this agent (total_in counter of the agent account + inbox not yet swept). */
export async function onchainDeposits(a: AgentRow): Promise<bigint> {
  if (!a.agent_pda || !a.inbox) return 0n;
  try {
    const c = conn();
    const [acc, inboxBal, rent0] = await Promise.all([c.getAccountInfo(new PublicKey(a.agent_pda)), c.getBalance(new PublicKey(a.inbox)), c.getMinimumBalanceForRentExemption(0)]);
    const totalIn = acc ? cm.decodeAgent(acc.data).totalIn : 0n;
    return totalIn + BigInt(Math.max(0, inboxBal - rent0));
  } catch { return 0n; }
}

/** Jupiter answered "no route" (token has no liquidity), as opposed to a transient failure. */
export function isNoRoute(e: unknown): boolean { return /jupiter_400_/.test(String((e as Error)?.message ?? e)); }

export class PaperTrader implements Trader {
  readonly mode = 'paper' as const;
  db: DB;
  deposits: (a: AgentRow) => Promise<bigint>;
  constructor(db: DB, deposits: (a: AgentRow) => Promise<bigint> = onchainDeposits) { this.db = db; this.deposits = deposits; }
  async bank(a: AgentRow): Promise<bigint> {
    const dep = await this.deposits(a);
    const known = BigInt(a.paper_deposited);
    if (dep > known) {
      // deposits are capital, not profit: they raise the paper high-water mark too
      this.db.prepare('UPDATE agents SET paper_bank = paper_bank + ?, paper_hwm = paper_hwm + ?, paper_deposited = ? WHERE id = ?').run(Number(dep - known), Number(dep - known), Number(dep), a.id);
      a.paper_bank += Number(dep - known); a.paper_hwm = (a.paper_hwm ?? 0) + Number(dep - known); a.paper_deposited = Number(dep);
    }
    return BigInt(a.paper_bank);
  }
  async buy(a: AgentRow, mint: string, lamports: bigint, slippageBps: number): Promise<Fill> {
    const q = await jup.withLane('trade', () => jup.quote(jup.SOL_MINT, mint, lamports, slippageBps));
    this.db.prepare('UPDATE agents SET paper_bank = paper_bank - ? WHERE id = ?').run(Number(lamports), a.id);
    a.paper_bank -= Number(lamports);
    return { qty: BigInt(q.outAmount), lamports, tx: null, route: 'paper:' + q.routePlan.map(r => r.swapInfo.label).join('>') };
  }
  value(_a: AgentRow, mint: string, qty: bigint, slippageBps: number) { return quoteValue(mint, qty, slippageBps, 'paper'); }
  async sell(a: AgentRow, mint: string, qty: bigint, slippageBps: number): Promise<Fill> {
    let out = 0n, route = 'paper:no-route';
    // curve coin: the same curve value the exit was decided on (cached 3 s), no Jupiter call
    const onCurve = await curve.sellValue(mint, qty, { capByRealReserves: false }).catch(() => null);
    if (onCurve != null) out = onCurve, route = 'paper:pump.fun curve';
    else try { const q = await jup.withLane('trade', () => jup.quote(mint, jup.SOL_MINT, qty, slippageBps)); out = BigInt(q.outAmount); route = 'paper:' + q.routePlan.map(r => r.swapInfo.label).join('>'); }
    catch (e) {
      // only a real "no route" (HTTP 400) is final; rate limits / timeouts retry on the next tick
      if (!isNoRoute(e)) throw e;
      const c = await curve.sellValue(mint, qty, { capByRealReserves: false }).catch(() => null); // coin still on the pump.fun curve
      if (c != null) { out = c; route = 'paper:pump.fun curve'; }
    }
    this.db.prepare('UPDATE agents SET paper_bank = paper_bank + ? WHERE id = ?').run(Number(out), a.id);
    a.paper_bank += Number(out);
    return { qty, lamports: out, tx: null, route };
  }
}

/** Network fee of one agent trade tx (1 signature + priority), capped by the program's MAX_GAS_PER_TX. */
export function tradeGasLamports(cuLimit: number, cuPriceMicro: number): bigint {
  const fee = 5_000n + (BigInt(cuLimit) * BigInt(cuPriceMicro) + 999_999n) / 1_000_000n;
  return fee < cm.MAX_GAS_PER_TX ? fee : cm.MAX_GAS_PER_TX;
}
/** Sends an agent trade and refunds its network fee from the agent bank to the executor in the same tx (PayGas).
 *  Falls back to the plain trade when the tx would be too large or the program has no PayGas (older deployment). */
export async function sendAgentTrade(id: PublicKey, ixs: TransactionInstruction[], opts: { cuLimit: number; cuPriceMicro: number; alts?: AddressLookupTableAccount[] }): Promise<string> {
  const ex = executor();
  const gas = cm.ixPayGas(programId(), ex.publicKey, id, tradeGasLamports(opts.cuLimit, opts.cuPriceMicro));
  try {
    return await sendIxs([...ixs, gas], [ex], opts);
  } catch (e) {
    if (!/too large|0x1770\b|custom program error: 0x1770/i.test(String(e))) throw e;
    return sendIxs(ixs, [ex], opts);
  }
}

export class ChainTrader implements Trader {
  readonly mode = 'live' as const;
  async bank(a: AgentRow): Promise<bigint> {
    const c = conn();
    const pid = programId();
    const id = new PublicKey(a.mint ?? a.id);
    const pdas = cm.agentPdas(pid, id);
    // move deposits / creator fees from inbox into the bank first (permissionless, cheap)
    const rent0 = await c.getMinimumBalanceForRentExemption(0);
    if ((await c.getBalance(pdas.inbox)) > rent0 + 1_000_000) await sendIxs([cm.ixSweepInbox(pid, id)], [executor()], { cuLimit: 30_000 }).catch(() => null);
    const wsol = cm.ata(pdas.vault, cm.WSOL_MINT);
    const [v, w] = await Promise.all([c.getBalance(pdas.vault), c.getBalance(wsol)]);
    return BigInt(Math.max(0, v - rent0) + w);
  }
  async buy(a: AgentRow, mint: string, lamports: bigint, slippageBps: number, maxAmountIn: bigint): Promise<Fill> {
    const id = new PublicKey(a.mint ?? a.id);
    const m = new PublicKey(mint);
    const built = (await onPumpCurve(m))
      ? await pumpBuy(id, m, lamports, slippageBps / 100, maxAmountIn)
      : await jupiterSwap(id, 'buy', m, await tokenProgramOf(m), lamports, slippageBps);
    // buys on the pump curve race snipers: higher priority; everything else minimal-ish
    const tx = await sendAgentTrade(id, built.ixs, { cuLimit: 600_000, alts: built.alts, cuPriceMicro: built.route === 'pump.fun' ? priorityFees.snipeMicro : priorityFees.tradeMicro });
    const qty = await tokenBalance(id, m);
    return { qty, lamports: built.amountIn, tx, route: built.route };
  }
  value(_a: AgentRow, mint: string, qty: bigint, slippageBps: number) { return quoteValue(mint, qty, slippageBps); }
  async sell(a: AgentRow, mint: string, qty: bigint, slippageBps: number): Promise<Fill> {
    const id = new PublicKey(a.mint ?? a.id);
    const m = new PublicKey(mint);
    const before = await this.bank(a);
    const built = (await onPumpCurve(m))
      ? await pumpSell(id, m, qty, slippageBps / 100)
      : await jupiterSwap(id, 'sell', m, await tokenProgramOf(m), qty, slippageBps);
    const tx = await sendAgentTrade(id, built.ixs, { cuLimit: 600_000, alts: built.alts, cuPriceMicro: priorityFees.tradeMicro });
    const after = await this.bank(a);
    return { qty, lamports: after > before ? after - before : 0n, tx, route: built.route };
  }
}

async function tokenProgramOf(mint: PublicKey): Promise<PublicKey> {
  const ai = await conn().getAccountInfo(mint);
  return ai?.owner.equals(cm.TOKEN_2022_PROGRAM) ? cm.TOKEN_2022_PROGRAM : cm.TOKEN_PROGRAM;
}
async function tokenBalance(agentId: PublicKey, mint: PublicKey): Promise<bigint> {
  const pdas = cm.agentPdas(programId(), agentId);
  const tp = await tokenProgramOf(mint);
  try { return BigInt((await conn().getTokenAccountBalance(cm.ata(pdas.vault, mint, tp))).value.amount); } catch { return 0n; }
}

export function makeTrader(db: DB): Trader {
  return config.executionMode === 'live' ? new ChainTrader() : new PaperTrader(db);
}
