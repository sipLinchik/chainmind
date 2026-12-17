// Private Agents (hidden update 3): an agent without a coin that trades the user's own portfolio
// wallet by rules frozen onchain. The fee on each of its trades (admin: privateAgentFeeBps) goes to
// the platform token buyback bucket. Stopping keeps the funds in the user's wallet.
import type { DB, AgentRow } from '../db.ts';
import type { Fill, Trader } from './trader.ts';
import { PaperTrader, quoteValue } from './trader.ts';
import { getSettings } from '../platform/settings.ts';
import { walletKeypair, logWalletEvent } from '../platform/portfolio.ts';
import type { WalletRow } from '../platform/portfolio.ts';
import { buyToken, sellToken, solBalance, tokenBalanceOf, transferSol } from '../chain/wallet.ts';
import { treasuryAddress } from '../platform/treasury.ts';
import { config } from '../config.ts';

/** SOL kept in the wallet for network fees and token account rent. */
export const PRIVATE_RESERVE = 5_000_000n;

export const privateFee = (db: DB, lamports: bigint) => (lamports * BigInt(getSettings(db).privateAgentFeeBps)) / 10_000n;

function walletOf(db: DB, a: AgentRow): WalletRow {
  const w = db.prepare('SELECT * FROM wallets WHERE id = ?').get(a.wallet_id ?? '') as WalletRow | undefined;
  if (!w) throw new Error('trading wallet not found');
  return w;
}

/** Paper execution: live quotes, the bank is the wallet balance taken at launch. */
export class PrivatePaperTrader extends PaperTrader {
  constructor(db: DB) { super(db, async a => BigInt(a.paper_deposited)); }
  override async buy(a: AgentRow, mint: string, lamports: bigint, slippageBps: number): Promise<Fill> {
    const fee = privateFee(this.db, lamports);
    const f = await super.buy(a, mint, lamports - fee, slippageBps);
    this.db.prepare('UPDATE agents SET paper_bank = paper_bank - ? WHERE id = ?').run(Number(fee), a.id);
    a.paper_bank -= Number(fee);
    return { ...f, lamports, route: `${f.route} (fee ${fee})` };
  }
  override async sell(a: AgentRow, mint: string, qty: bigint, slippageBps: number): Promise<Fill> {
    const f = await super.sell(a, mint, qty, slippageBps);
    const fee = privateFee(this.db, f.lamports);
    this.db.prepare('UPDATE agents SET paper_bank = paper_bank - ? WHERE id = ?').run(Number(fee), a.id);
    a.paper_bank -= Number(fee);
    return { ...f, lamports: f.lamports - fee };
  }
}

/** Live execution: real swaps signed by the user's portfolio wallet (encrypted key on the server). */
export class WalletTrader implements Trader {
  readonly mode = 'live' as const;
  db: DB;
  constructor(db: DB) { this.db = db; }
  async bank(a: AgentRow): Promise<bigint> {
    const bal = BigInt(await solBalance(walletOf(this.db, a).address));
    return bal > PRIVATE_RESERVE ? bal - PRIVATE_RESERVE : 0n;
  }
  private async chargeFee(a: AgentRow, w: WalletRow, fee: bigint) {
    const to = treasuryAddress();
    if (!to || fee <= 0n) return;
    try {
      const tx = await transferSol(walletKeypair(w), to, fee);
      this.db.prepare("INSERT INTO platform_ledger (ts, kind, bucket, lamports, agent_id, tx, note) VALUES (?, 'private_fee', 'platform_burn', ?, ?, ?, ?)")
        .run(Date.now(), Number(fee), a.id, tx, `private agent fee ${getSettings(this.db).privateAgentFeeBps / 100}%`);
    } catch { /* fee is retried never: the trade itself matters more */ }
  }
  async buy(a: AgentRow, mint: string, lamports: bigint, slippageBps: number): Promise<Fill> {
    const w = walletOf(this.db, a);
    const fee = privateFee(this.db, lamports);
    const before = await tokenBalanceOf(w.address, mint).catch(() => 0n);
    const r = await buyToken(walletKeypair(w), mint, lamports - fee, slippageBps);
    const after = await tokenBalanceOf(w.address, mint).catch(() => before + r.expectedOut);
    await this.chargeFee(a, w, fee);
    logWalletEvent(this.db, w, 'agent_buy', { lamports, mint, tokenAmount: (after - before).toString(), tx: r.tx, note: `private agent ${a.name}` });
    return { qty: after - before, lamports, tx: r.tx, route: r.route };
  }
  async sell(a: AgentRow, mint: string, qty: bigint, slippageBps: number): Promise<Fill> {
    const w = walletOf(this.db, a);
    const held = await tokenBalanceOf(w.address, mint).catch(() => qty);
    const amount = held < qty ? held : qty;
    if (amount <= 0n) return { qty, lamports: 0n, tx: null, route: 'nothing to sell' };
    const before = BigInt(await solBalance(w.address));
    const r = await sellToken(walletKeypair(w), mint, amount, slippageBps);
    const after = BigInt(await solBalance(w.address));
    const out = after > before ? after - before : r.expectedOut;
    const fee = privateFee(this.db, out);
    await this.chargeFee(a, w, fee);
    logWalletEvent(this.db, w, 'agent_sell', { lamports: out, mint, tokenAmount: amount.toString(), tx: r.tx, note: `private agent ${a.name}` });
    return { qty: amount, lamports: out - fee, tx: r.tx, route: r.route };
  }
  value(_a: AgentRow, mint: string, qty: bigint, slippageBps: number) { return quoteValue(mint, qty, slippageBps); }
}

/** Coin agents use the program bank; private agents use the user's wallet. */
export class RoutedTrader implements Trader {
  readonly mode: 'paper' | 'live';
  main: Trader; priv: Trader;
  constructor(main: Trader, priv: Trader) { this.main = main; this.priv = priv; this.mode = main.mode; }
  private pick(a: AgentRow) { return a.mode === 'private' ? this.priv : this.main; }
  bank(a: AgentRow) { return this.pick(a).bank(a); }
  buy(a: AgentRow, mint: string, lamports: bigint, slippageBps: number, maxAmountIn: bigint) { return this.pick(a).buy(a, mint, lamports, slippageBps, maxAmountIn); }
  sell(a: AgentRow, mint: string, qty: bigint, slippageBps: number) { return this.pick(a).sell(a, mint, qty, slippageBps); }
  async reconcileSell(a: AgentRow, mint: string, qty: bigint, openedAtMs: number) { const t = this.pick(a); return t.reconcileSell ? t.reconcileSell(a, mint, qty, openedAtMs) : null; }
  async value(a: AgentRow, mint: string, qty: bigint, slippageBps: number) {
    const t = this.pick(a);
    return t.value ? t.value(a, mint, qty, slippageBps) : quoteValue(mint, qty, slippageBps);
  }
}

export function privateTrader(db: DB): Trader { return config.executionMode === 'live' ? new WalletTrader(db) : new PrivatePaperTrader(db); }
