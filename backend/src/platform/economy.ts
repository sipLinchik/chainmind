// Agent coin economy, run on the admin-set periods (default hourly):
//  - distribute pump.fun creator fees by the fixed shares (bank inbox / reward pool / platform),
//    the platform share is booked into the treasury ledger;
//  - profit above the high-water mark: on-chain SettleProfit (live) or the same math on the
//    paper bank (paper execution);
//  - reward pool by the coin mode: "burn" buys back the agent coin and burns it, "holders" pays
//    SOL pro-rata to holders above the dust threshold.
import { PublicKey } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { getSettings } from './settings.ts';
import { holderPayouts, settleHwm } from './economics.ts';
import type { Holder } from './economics.ts';
import { recordFeeIncome, treasuryAddress } from './treasury.ts';
import { alertAdmin } from './usage.ts';
import * as cm from '../chain/program.ts';
import { conn, executor, hasExecutor, programId, sendIxs, decodeProgramError, priorityFees } from '../chain/conn.ts';
import { sendAgentTrade } from '../engine/trader.ts';
import { ownerTokenGainInTx } from '../chain/wallet.ts';
import { distributeFees } from '../chain/launch.ts';
import { pumpBuy, onPumpCurve, jupiterSwap } from '../chain/swaps.ts';
import { config } from '../config.ts';

const ev = (db: DB, a: AgentRow, kind: string, lamports: bigint | number, extra: { tokens?: string; tx?: string | null; note?: string } = {}) =>
  db.prepare('INSERT INTO economy_events (agent_id, ts, kind, lamports, tokens, tx, note) VALUES (?,?,?,?,?,?,?)').run(a.id, Date.now(), kind, Number(lamports), extra.tokens ?? null, extra.tx ?? null, extra.note ?? null);

const MIN_REWARD_ACTION = 10_000_000n; // 0.01 SOL: below this the reward pool waits

/** Lamports an account gained in a confirmed tx (post - pre), retried while the tx is not indexed yet. */
export async function balanceDeltaInTx(sig: string, account: string): Promise<bigint> {
  for (let i = 0; i < 8; i++) {
    const tx = await conn().getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }).catch(() => null);
    if (tx?.meta) {
      const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses }).staticAccountKeys
        .concat(tx.meta.loadedAddresses?.writable ?? [], tx.meta.loadedAddresses?.readonly ?? []);
      const i2 = keys.findIndex(k => k.toBase58() === account);
      return i2 < 0 ? 0n : BigInt(Math.max(0, tx.meta.postBalances[i2] - tx.meta.preBalances[i2]));
    }
    await new Promise(r => setTimeout(r, 1500));
  }
  return 0n;
}

export async function distributeAndBook(db: DB, a: AgentRow): Promise<string> {
  if (!a.mint) return 'no coin';
  const platform = treasuryAddress();
  let sig: string | null;
  try { sig = await distributeFees(new PublicKey(a.mint)); }
  catch (e) { return `skipped: ${decodeProgramError(e)}`; }
  if (!sig) return 'nothing new to distribute (below 0.0002 SOL) or no sharing config';
  // the platform share is read from the distribution tx itself (a balance read right after the tx can be stale)
  const income = platform ? await balanceDeltaInTx(sig, platform) : 0n;
  if (income > 0n) recordFeeIncome(db, a.id, income, sig);
  ev(db, a, 'fees_distributed', income, { tx: sig, note: 'creator fees split by the fixed shares (amount = platform share)' });
  return `distributed: ${sig}`;
}

export async function settleProfit(db: DB, a: AgentRow): Promise<string> {
  const s = getSettings(db);
  if (config.executionMode === 'paper' || !a.agent_pda) {
    const r = settleHwm(BigInt(a.paper_bank), BigInt(a.paper_hwm), a.profit_bps);
    if (r.share === 0n) return 'paper: no profit above the high-water mark';
    db.prepare('UPDATE agents SET paper_bank = ?, paper_hwm = ?, paper_profit_shared = paper_profit_shared + ? WHERE id = ?').run(Number(r.newBank), Number(r.newHwm), Number(r.share), a.id);
    ev(db, a, 'paper_profit', r.share, { note: `paper: ${a.profit_bps / 100}% of profit above the high-water mark goes by the coin mode (${a.mode})` });
    void s;
    return `paper: shared ${r.share}`;
  }
  const pid = programId(); const id = new PublicKey(a.mint ?? JSON.parse(a.launch_json).privateId);
  const pdas = cm.agentPdas(pid, id);
  const c = conn();
  const wsol = cm.ata(pdas.vault, cm.WSOL_MINT);
  const hasWsol = !!(await c.getAccountInfo(wsol));
  const before = await c.getBalance(pdas.reward);
  try {
    const sig = await sendIxs([cm.ixSettleProfit(pid, id, hasWsol ? wsol : null)], [executor()], { cuLimit: 40_000 });
    const share = (await c.getBalance(pdas.reward)) - before;
    ev(db, a, 'profit_settled', share, { tx: sig, note: 'profit above the high-water mark moved to the reward pool' });
    return `settled: ${sig}`;
  } catch (e) { return `no profit to share (${decodeProgramError(e)})`; }
}

/** Holders of the coin on the program cluster (token accounts of the mint), wallets only. */
export async function coinHolders(mint: string): Promise<{ supply: bigint; holders: Holder[]; excluded: Set<string> }> {
  const c = conn();
  const m = new PublicKey(mint);
  const ai = await c.getAccountInfo(m);
  if (!ai) throw new Error('mint not found');
  const supply = BigInt((await c.getTokenSupply(m)).value.amount);
  const accs = await c.getParsedProgramAccounts(ai.owner, { filters: [{ memcmp: { offset: 0, bytes: mint } }] });
  const holders: Holder[] = []; const excluded = new Set<string>();
  for (const x of accs) {
    const info = (x.account.data as { parsed?: { info?: { owner: string; tokenAmount: { amount: string } } } }).parsed?.info;
    if (!info) continue;
    // PDAs (bonding curve, AMM pools, our reward pool) never receive payouts
    if (!PublicKey.isOnCurve(new PublicKey(info.owner).toBytes())) { excluded.add(info.owner); continue; }
    holders.push({ wallet: info.owner, tokenAccount: x.pubkey.toBase58(), amount: BigInt(info.tokenAmount.amount) });
  }
  return { supply, holders, excluded };
}

export async function rewardByMode(db: DB, a: AgentRow): Promise<string> {
  if (!a.mint || a.mode === 'private' || !a.agent_pda) return 'no coin';
  const s = getSettings(db);
  const pid = programId(); const id = new PublicKey(a.mint);
  const pdas = cm.agentPdas(pid, id);
  const c = conn();
  const rent0 = await c.getMinimumBalanceForRentExemption(0);
  const pool = BigInt(Math.max(0, (await c.getBalance(pdas.reward)) - rent0));
  const ex = executor();
  if (a.mode === 'burn') {
    // catch-up: bought-back coins still in the pool (e.g. the burn step failed last time) are burned first
    const left = await c.getTokenAccountBalance(cm.ata(pdas.reward, id, cm.TOKEN_2022_PROGRAM)).then(r => BigInt(r.value.amount)).catch(() => 0n);
    if (left > 0n) {
      try {
        const burnTx = await sendIxs([cm.ixBurn(pid, id, id)], [ex], { cuLimit: 40_000 });
        ev(db, a, 'burn', 0, { tokens: left.toString(), tx: burnTx, note: 'bought-back coins left in the pool burned' });
        if (pool < MIN_REWARD_ACTION) return `burned ${left} bought-back coins left in the pool: ${burnTx}`;
      } catch (e) { return `burn of leftover coins failed: ${decodeProgramError(e)}`; }
    }
  }
  if (pool < MIN_REWARD_ACTION) return `reward pool ${Number(pool) / 1e9} SOL: waiting`;

  if (a.mode === 'burn') {
    // keep a little for the pool's token accounts rent; the program checks the spend cap
    const spend = pool - 5_000_000n;
    try {
      const m = new PublicKey(a.mint);
      const built = (await onPumpCurve(m)) ? await pumpBuy(id, m, spend, 10, spend + 5_000_000n, 'reward')
        : await jupiterSwap(id, 'buy', m, cm.TOKEN_2022_PROGRAM, spend, 1000, 'reward');
      // the buyback is a trade of this agent: its network fee is refunded from the agent bank (PayGas)
      const buyTx = await sendAgentTrade(id, built.ixs, { cuLimit: 600_000, alts: built.alts, cuPriceMicro: priorityFees.defaultMicro });
      // amount from the buy tx (the new token account may not be visible to the next RPC read yet:
      // the burn was skipped on mainnet and the coins stayed in the pool); the burn itself burns the whole balance
      const tokens = await ownerTokenGainInTx(buyTx, pdas.reward.toBase58(), m.toBase58());
      const burnTx = await sendIxs([cm.ixBurn(pid, id, m)], [ex], { cuLimit: 40_000 });
      ev(db, a, 'buyback', spend, { tokens: tokens.toString(), tx: buyTx, note: 'reward pool bought back the agent coin' });
      ev(db, a, 'burn', 0, { tokens: tokens.toString(), tx: burnTx, note: 'bought-back coins burned' });
      return `bought back and burned: ${buyTx} / ${burnTx}`;
    } catch (e) {
      const msg = decodeProgramError(e);
      void alertAdmin(db, `buyback_fail_${a.id}`, `buyback of ${a.ticker} failed: ${msg}`, 'warn', 6 * 3_600_000);
      return `buyback failed: ${msg}`;
    }
  }

  // holders
  const { supply, holders, excluded } = await coinHolders(a.mint);
  excluded.add(pdas.reward.toBase58());
  let payouts = holderPayouts(pool, supply, holders, { minShareBps: s.holders.minShareBps, minPayoutLamports: s.holders.minPayoutLamports, exclude: excluded });
  // a brand-new wallet account must receive at least the rent-exempt minimum
  const infos = await c.getMultipleAccountsInfo(payouts.map(p => new PublicKey(p.wallet)));
  payouts = payouts.filter((p, i) => infos[i] || p.lamports >= BigInt(rent0));
  if (!payouts.length) return 'no holder above the dust threshold';
  const sigs: string[] = [];
  let paid = 0n;
  for (let i = 0; i < payouts.length; i += 8) {
    const batch = payouts.slice(i, i + 8);
    try {
      const sig = await sendIxs([cm.ixPayoutHolders(pid, ex.publicKey, id, new PublicKey(a.mint), batch.map(p => ({ tokenAccount: new PublicKey(p.tokenAccount), wallet: new PublicKey(p.wallet), lamports: p.lamports })))], [ex], { cuLimit: 200_000 });
      sigs.push(sig); paid += batch.reduce((x, p) => x + p.lamports, 0n);
      ev(db, a, 'holders_payout', batch.reduce((x, p) => x + p.lamports, 0n), { tx: sig, note: `${batch.length} holders paid in SOL` });
    } catch (e) {
      // the pool is measured per instruction: later batches may exceed the shrinking pool, they wait for the next round
      return `paid ${paid} in ${sigs.length} tx, stopped: ${decodeProgramError(e)}`;
    }
  }
  return `paid ${paid} lamports to ${payouts.length} holders in ${sigs.length} tx`;
}

/** Runs what is due for one agent. Returns a step report. */
export async function runAgentEconomy(db: DB, a: AgentRow, now = Date.now(), force = false): Promise<Record<string, string>> {
  const s = getSettings(db);
  const steps: Record<string, string> = {};
  const settleDue = force || !a.last_settle_at || now - a.last_settle_at >= s.periods.settleMinutes * 60_000;
  const payoutDue = force || !a.last_payout_at || now - a.last_payout_at >= s.periods.payoutMinutes * 60_000;
  if (settleDue) {
    // the official $CHAINMIND trader has no fee sharing: the team sends 80% of the creator fees by hand
    if (a.mint && hasExecutor() && !a.official) steps.fees = await distributeAndBook(db, a).catch(e => `error: ${String(e).slice(0, 150)}`);
    steps.profit = await settleProfit(db, a).catch(e => `error: ${String(e).slice(0, 150)}`);
    db.prepare('UPDATE agents SET last_settle_at = ? WHERE id = ?').run(now, a.id);
  }
  if (payoutDue && hasExecutor()) {
    steps.reward = await rewardByMode(db, a).catch(e => `error: ${String(e).slice(0, 150)}`);
    db.prepare('UPDATE agents SET last_payout_at = ? WHERE id = ?').run(now, a.id);
  }
  return steps;
}

export function economyView(db: DB, agentId: string, limit = 50) {
  return db.prepare('SELECT ts, kind, lamports, tokens, tx, note FROM economy_events WHERE agent_id = ? ORDER BY id DESC LIMIT ?').all(agentId, limit);
}
