// Platform treasury: receives the platform share of creator fees and copy fees, keeps a ledger
// with two buckets (platform token burn / daily prize), buys back and burns the platform token,
// and once per period spends the whole prize pool on the coin of agent #1 (bought coins are burned).
import { readFileSync } from 'node:fs';
import { Keypair } from '@solana/web3.js';
import type { DB } from '../db.ts';
import { config } from '../config.ts';
import { getSettings } from './settings.ts';
import { splitPlatformIncome, rankDaily, dailyPrizeDecision } from './economics.ts';
import { perfs, periodStart, periodKey } from './leaderboard.ts';
import { buyToken, burnToken, solBalance, tokenBalanceOf, ownerTokenGainInTx } from '../chain/wallet.ts';
import { explorerTx } from '../chain/conn.ts';
import { alertAdmin } from './usage.ts';

let _kp: Keypair | null | undefined;
/** Treasury hot wallet (service key on the server, like the executor). */
export function treasuryKeypair(): Keypair | null {
  if (_kp !== undefined) return _kp;
  const p = (process.env.PLATFORM_KEYPAIR ?? '').trim();
  _kp = p ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8')))) : null;
  return _kp;
}
/** Re-read PLATFORM_KEYPAIR (tests, key rotation). */
export function resetTreasuryKey() { _kp = undefined; }
export function treasuryAddress(): string | null {
  // the treasury key (if configured) is the platform wallet: it receives fees and spends them
  return treasuryKeypair()?.publicKey.toBase58() || config.platformWallet || null;
}

export function bucketBalance(db: DB, bucket: 'platform_burn' | 'prize'): bigint {
  const r = db.prepare('SELECT COALESCE(SUM(lamports), 0) s FROM platform_ledger WHERE bucket = ?').get(bucket) as { s: number };
  return BigInt(r.s);
}

/** Platform share of creator fees arrived: split into the two buckets by the admin setting. */
export function recordFeeIncome(db: DB, agentId: string | null, lamports: bigint, tx: string | null, note = 'creator fees (platform share)') {
  if (lamports <= 0n) return;
  const { platformTokenBurn, prizePool } = splitPlatformIncome(lamports, getSettings(db));
  const st = db.prepare("INSERT INTO platform_ledger (ts, kind, bucket, lamports, agent_id, tx, note) VALUES (?, 'fee_income', ?, ?, ?, ?, ?)");
  if (platformTokenBurn > 0n) st.run(Date.now(), 'platform_burn', Number(platformTokenBurn), agentId, tx, note);
  if (prizePool > 0n) st.run(Date.now(), 'prize', Number(prizePool), agentId, tx, note);
}

const RESERVE = 10_000_000n; // treasury keeps 0.01 SOL for fees and token account rent

export interface BuybackDeps {
  buy: (kp: Keypair, mint: string, lamports: bigint) => Promise<{ tx: string; tokens: bigint }>;
  burn: (kp: Keypair, mint: string, amount: bigint) => Promise<string>;
  balance: (addr: string) => Promise<bigint>;
}
export const liveBuyback: BuybackDeps = {
  async buy(kp, mint, lamports) {
    const before = await tokenBalanceOf(kp.publicKey.toBase58(), mint).catch(() => 0n);
    const r = await buyToken(kp, mint, lamports, 1500);
    // amount from the tx itself: a balance read right after it can be stale (would burn 0 and leave the coins)
    const fromTx = await ownerTokenGainInTx(r.tx, kp.publicKey.toBase58(), mint);
    if (fromTx > 0n) return { tx: r.tx, tokens: fromTx };
    const after = await tokenBalanceOf(kp.publicKey.toBase58(), mint).catch(() => before);
    return { tx: r.tx, tokens: after > before ? after - before : r.expectedOut };
  },
  burn: (kp, mint, amount) => burnToken(kp, mint, amount),
  balance: async a => BigInt(await solBalance(a)),
};

/** Buy back and burn the platform token with the burn bucket. Beta mode (no CA): accumulates. */
export async function platformBurn(db: DB, deps: BuybackDeps = liveBuyback, minLamports = 10_000_000n): Promise<{ status: string; tx?: string; burnTx?: string; lamports?: string }> {
  const ca = getSettings(db).platformTokenCa;
  const amount = bucketBalance(db, 'platform_burn');
  if (!ca) return { status: `beta mode: ${Number(amount) / 1e9} SOL waiting for the token CA` };
  if (amount < minLamports) return { status: 'below minimum, accumulating' };
  const kp = treasuryKeypair();
  if (!kp) return { status: 'treasury key not configured' };
  if ((await deps.balance(kp.publicKey.toBase58())) < amount + RESERVE) {
    void alertAdmin(db, 'treasury_low_burn', `treasury balance is below the platform burn bucket (${Number(amount) / 1e9} SOL)`);
    return { status: 'treasury balance too low' };
  }
  try {
    const r = await deps.buy(kp, ca, amount);
    const burnTx = r.tokens > 0n ? await deps.burn(kp, ca, r.tokens) : undefined;
    db.prepare("INSERT INTO platform_ledger (ts, kind, bucket, lamports, tx, note) VALUES (?, 'platform_burn', 'platform_burn', ?, ?, ?)")
      .run(Date.now(), -Number(amount), r.tx, `bought ${r.tokens} and burned${burnTx ? ` (${burnTx})` : ''}`);
    return { status: 'ok', tx: r.tx, burnTx, lamports: amount.toString() };
  } catch (e) {
    void alertAdmin(db, 'platform_burn_fail', `platform token buyback failed: ${String((e as Error).message).slice(0, 200)}`, 'error');
    return { status: `failed: ${String((e as Error).message).slice(0, 200)}` };
  }
}

/**
 * Settles the daily prize for the last finished period (idempotent per period key): ranking at
 * the end of the period, the whole prize bucket buys back the coin of agent #1, bought coins are
 * burned. No eligible winner: the pool rolls over.
 */
export async function settlePrize(db: DB, now = Date.now(), deps: BuybackDeps = liveBuyback): Promise<Record<string, unknown>> {
  const s = getSettings(db);
  const hours = s.periods.prizeHours;
  const end = periodStart(now, hours);
  const start = end - hours * 3_600_000;
  const key = periodKey(start, hours);
  const existing = db.prepare('SELECT * FROM prizes WHERE day = ?').get(key) as { status: string } | undefined;
  if (existing && existing.status !== 'failed') return { day: key, status: existing.status, already: true };
  const pool = bucketBalance(db, 'prize');
  const ranked = rankDaily(await perfs(db, start, end), s.leaderboard);
  const d = dailyPrizeDecision(ranked, pool);
  const row = (status: string, extra: Record<string, unknown> = {}) => {
    db.prepare(`INSERT INTO prizes (day, agent_id, agent_name, mint, pnl_pct, pool_lamports, spent_lamports, tokens_bought, buy_tx, burn_tx, status, note, ts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET agent_id=excluded.agent_id, agent_name=excluded.agent_name, mint=excluded.mint, pnl_pct=excluded.pnl_pct,
      pool_lamports=excluded.pool_lamports, spent_lamports=excluded.spent_lamports, tokens_bought=excluded.tokens_bought, buy_tx=excluded.buy_tx, burn_tx=excluded.burn_tx,
      status=excluded.status, note=excluded.note, ts=excluded.ts`)
      .run(key, d.winner?.id ?? null, d.winner?.name ?? null, d.winner?.mint ?? null, d.winner?.pnlPct ?? null, Number(pool), Number(extra.spent ?? 0),
        (extra.tokens as string) ?? null, (extra.buyTx as string) ?? null, (extra.burnTx as string) ?? null, status, (extra.note as string) ?? d.reason, Date.now());
  };
  if (!d.winner || d.amount === 0n) { row('rollover'); return { day: key, status: 'rollover', reason: d.reason, pool: pool.toString() }; }
  const kp = treasuryKeypair();
  if (!kp) { row('failed', { note: 'treasury key not configured' }); return { day: key, status: 'failed', reason: 'treasury key not configured' }; }
  try {
    if ((await deps.balance(kp.publicKey.toBase58())) < d.amount + RESERVE) throw new Error('treasury balance is below the prize pool');
    const r = await deps.buy(kp, d.winner.mint!, d.amount);
    const burnTx = r.tokens > 0n ? await deps.burn(kp, d.winner.mint!, r.tokens) : null;
    db.prepare("INSERT INTO platform_ledger (ts, kind, bucket, lamports, agent_id, tx, note) VALUES (?, 'prize_payout', 'prize', ?, ?, ?, ?)")
      .run(Date.now(), -Number(d.amount), d.winner.id, r.tx, `daily prize ${key}: buyback of ${d.winner.ticker}`);
    db.prepare("INSERT INTO economy_events (agent_id, ts, kind, lamports, tokens, tx, note) VALUES (?, ?, 'prize_buyback', ?, ?, ?, ?)")
      .run(d.winner.id, Date.now(), Number(d.amount), r.tokens.toString(), r.tx, `daily prize ${key}`);
    row('paid', { spent: d.amount, tokens: r.tokens.toString(), buyTx: r.tx, burnTx });
    return { day: key, status: 'paid', winner: d.winner.name, amount: d.amount.toString(), buyTx: explorerTx(r.tx), burnTx: burnTx ? explorerTx(burnTx) : null };
  } catch (e) {
    const msg = String((e as Error).message).slice(0, 200);
    row('failed', { note: msg });
    void alertAdmin(db, 'prize_fail', `daily prize ${key} failed: ${msg}`, 'error');
    return { day: key, status: 'failed', reason: msg };
  }
}

export function prizeView(db: DB, limit = 10) {
  const rows = db.prepare('SELECT * FROM prizes ORDER BY ts DESC LIMIT ?').all(limit) as { buy_tx: string | null; burn_tx: string | null }[];
  return rows.map(r => ({ ...r, buyExplorer: r.buy_tx ? explorerTx(r.buy_tx) : null, burnExplorer: r.burn_tx ? explorerTx(r.burn_tx) : null }));
}
