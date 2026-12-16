// Portfolio: trading wallets of a user (generate / import / export / balances / history /
// withdraw). Keys are stored encrypted; only export returns a key, after explicit confirmation.
import { randomUUID } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import type { DB } from '../db.ts';
import { encryptSecret, keypairFrom, parsePrivateKey } from './keystore.ts';
import { solBalance, tokenBalances, transferSol, transferToken } from '../chain/wallet.ts';
import { conn, explorerTx } from '../chain/conn.ts';
import { HttpError } from '../services/agents.ts';

export interface WalletRow { id: string; user_id: string; address: string; label: string; enc_secret: string; origin: string; archived: number; created_at: number }
export const MAX_WALLETS = 20;
// Exact fee of a SOL withdrawal tx (transferSol: 1 signature, cuLimit 10_000 at 20_000 micro-lamports):
// "max" must leave exactly 0, any remainder below rent-exempt minimum makes the tx fail.
export const WITHDRAW_FEE = 5_000n + 200n;
const RENT_MIN = 890_880n; // rent-exempt minimum of a system account (0 data)

export function walletsOf(db: DB, userId: string): WalletRow[] {
  return db.prepare('SELECT * FROM wallets WHERE user_id = ? AND archived = 0 ORDER BY created_at').all(userId) as unknown as WalletRow[];
}
export function mustWallet(db: DB, userId: string, walletId: string): WalletRow {
  const w = db.prepare('SELECT * FROM wallets WHERE (id = ? OR address = ?) AND user_id = ? AND archived = 0').get(walletId, walletId, userId) as WalletRow | undefined;
  if (!w) throw new HttpError(404, 'wallet not found');
  return w;
}
export function walletKeypair(w: WalletRow): Keypair { return keypairFrom(w.enc_secret, w.address); }

export function logWalletEvent(db: DB, w: Pick<WalletRow, 'id' | 'user_id'>, kind: string, e: { lamports?: bigint | number | null; mint?: string | null; tokenAmount?: string | null; counterparty?: string | null; tx?: string | null; status?: string; note?: string | null } = {}) {
  db.prepare('INSERT INTO wallet_events (wallet_id, user_id, ts, kind, amount_lamports, mint, token_amount, counterparty, tx, status, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(w.id, w.user_id, Date.now(), kind, e.lamports == null ? null : Number(e.lamports), e.mint ?? null, e.tokenAmount ?? null, e.counterparty ?? null, e.tx ?? null, e.status ?? 'ok', e.note ?? null);
  invalidateWalletView(w.id);
}

function insertWallet(db: DB, userId: string, kp: Keypair, origin: 'generated' | 'imported', label: string): WalletRow {
  if (walletsOf(db, userId).length >= MAX_WALLETS) throw new HttpError(400, `up to ${MAX_WALLETS} wallets`);
  const address = kp.publicKey.toBase58();
  const existing = db.prepare('SELECT * FROM wallets WHERE address = ?').get(address) as WalletRow | undefined;
  if (existing && existing.user_id !== userId) throw new HttpError(409, 'this wallet is already used by another account');
  if (existing) {
    db.prepare('UPDATE wallets SET archived = 0, label = ? WHERE id = ?').run(label || existing.label, existing.id);
    return mustWallet(db, userId, existing.id);
  }
  const id = randomUUID().replace(/-/g, '').slice(0, 16);
  db.prepare('INSERT INTO wallets (id, user_id, address, label, enc_secret, origin, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, userId, address, label, encryptSecret(kp.secretKey, address), origin, Date.now());
  const w = mustWallet(db, userId, id);
  logWalletEvent(db, w, origin === 'generated' ? 'generate' : 'import');
  return w;
}

export function generateWallet(db: DB, userId: string, label = ''): WalletRow {
  return insertWallet(db, userId, Keypair.generate(), 'generated', label || `Wallet ${walletsOf(db, userId).length + 1}`);
}
export function importWallet(db: DB, userId: string, privateKey: string, label = ''): WalletRow {
  let kp: Keypair;
  try { kp = parsePrivateKey(privateKey); } catch (e) { throw new HttpError(400, (e as Error).message); }
  return insertWallet(db, userId, kp, 'imported', label || `Imported ${kp.publicKey.toBase58().slice(0, 4)}`);
}

/** Export needs the address typed back as confirmation; every export is logged. */
export function exportWallet(db: DB, userId: string, walletId: string, confirmAddress: string): { address: string; privateKey: string } {
  const w = mustWallet(db, userId, walletId);
  if (confirmAddress.trim() !== w.address) throw new HttpError(400, 'type the wallet address to confirm the export');
  const kp = walletKeypair(w);
  logWalletEvent(db, w, 'export', { note: 'private key exported' });
  return { address: w.address, privateKey: bs58.encode(kp.secretKey) };
}

export function archiveWallet(db: DB, userId: string, walletId: string) {
  const w = mustWallet(db, userId, walletId);
  const busy = db.prepare("SELECT COUNT(*) n FROM copies WHERE wallet_id = ? AND status = 'active'").get(w.id) as { n: number };
  if (busy.n) throw new HttpError(409, 'stop copy trading on this wallet first');
  db.prepare('UPDATE wallets SET archived = 1 WHERE id = ?').run(w.id);
}

// Balances shown in the portfolio: 3 RPC calls per wallet. Under load (30 users polling) that alone
// saturated the RPC limit, so the view is cached 5 s per wallet and dropped on every wallet action
// (logWalletEvent). Checks before transfers always read fresh balances (solBalance directly).
const viewCache = new Map<string, { at: number; p: Promise<[number | null, Awaited<ReturnType<typeof tokenBalances>> | null]> }>();
export function invalidateWalletView(walletId: string) { viewCache.delete(walletId); }
export async function walletView(w: WalletRow, withTokens = true) {
  let hit = withTokens ? viewCache.get(w.id) : undefined;
  if (!hit || Date.now() - hit.at > 5_000) {
    const p = Promise.all([
      solBalance(w.address).catch(() => null),
      withTokens ? tokenBalances(w.address).catch(() => null) : Promise.resolve(null),
    ]);
    hit = { at: Date.now(), p };
    if (withTokens) { viewCache.set(w.id, hit); if (viewCache.size > 5000) viewCache.clear(); }
  }
  const [sol, tokens] = await hit.p;
  return { id: w.id, address: w.address, label: w.label, origin: w.origin, createdAt: w.created_at, solLamports: sol, tokens };
}

export async function withdraw(db: DB, userId: string, walletId: string, body: { to: string; mint?: string | null; amount: string | 'max' }): Promise<{ tx: string; explorer: string; amount: string }> {
  const w = mustWallet(db, userId, walletId);
  try { new PublicKey(body.to); } catch { throw new HttpError(400, 'destination is not a valid Solana address'); }
  if (body.to === w.address) throw new HttpError(400, 'destination is the same wallet');
  const kp = walletKeypair(w);
  let tx: string; let amount: bigint;
  try {
    if (!body.mint) {
      const bal = BigInt(await solBalance(w.address));
      amount = body.amount === 'max' ? bal - WITHDRAW_FEE : BigInt(body.amount);
      if (amount <= 0n || amount + WITHDRAW_FEE > bal) throw new HttpError(400, 'not enough SOL (keep ~0.0000052 SOL for the network fee)');
      const left = bal - amount - WITHDRAW_FEE;
      if (left > 0n && left < RENT_MIN) throw new HttpError(400, `leave at least ${Number(RENT_MIN) / 1e9} SOL in the wallet or use "Withdraw all"`);
      if (amount < RENT_MIN && BigInt(await solBalance(body.to)) === 0n) throw new HttpError(400, `the destination is an empty account: send at least ${Number(RENT_MIN) / 1e9} SOL`);
      tx = await transferSol(kp, body.to, amount);
    } else {
      const bals = await tokenBalances(w.address);
      const t = bals.find(b => b.mint === body.mint);
      if (!t) throw new HttpError(400, 'no balance of this token');
      amount = body.amount === 'max' ? BigInt(t.amount) : BigInt(body.amount);
      if (amount <= 0n || amount > BigInt(t.amount)) throw new HttpError(400, 'not enough tokens');
      tx = await transferToken(kp, body.to, body.mint, amount);
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    logWalletEvent(db, w, 'withdraw', { mint: body.mint ?? null, counterparty: body.to, status: 'failed', note: String((e as Error).message).slice(0, 200) });
    throw new HttpError(502, `withdrawal failed: ${String((e as Error).message).slice(0, 160)}`);
  }
  logWalletEvent(db, w, 'withdraw', { lamports: body.mint ? null : amount, mint: body.mint ?? null, tokenAmount: body.mint ? amount.toString() : null, counterparty: body.to, tx });
  return { tx, explorer: explorerTx(tx), amount: amount.toString() };
}

/** Platform actions + on-chain signatures (deposits from anywhere show up here). */
export async function walletHistory(db: DB, userId: string, walletId: string, limit = 50) {
  const w = mustWallet(db, userId, walletId);
  const own = db.prepare('SELECT ts, kind, amount_lamports, mint, token_amount, counterparty, tx, status, note FROM wallet_events WHERE wallet_id = ? ORDER BY id DESC LIMIT ?').all(w.id, limit) as { ts: number; tx: string | null }[];
  // copied trades of this wallet belong to its history too
  const copies = db.prepare(`SELECT ct.ts, 'copy_' || ct.side AS kind, ct.lamports AS amount_lamports, ct.mint, ct.qty AS token_amount, NULL AS counterparty, ct.tx, ct.status,
      'copy of ' || COALESCE(a.name, ct.agent_id) || ' · ' || COALESCE(ct.symbol, substr(ct.mint, 1, 4)) || ' · ' || ct.mode || CASE WHEN ct.fee_lamports > 0 THEN ' · fee ' || printf('%.9f', ct.fee_lamports / 1e9) || ' SOL' ELSE '' END AS note
    FROM copy_trades ct LEFT JOIN agents a ON a.id = ct.agent_id WHERE ct.wallet_id = ? ORDER BY ct.id DESC LIMIT ?`).all(w.id, limit) as { ts: number; tx: string | null }[];
  const events = [...own, ...copies].sort((x, y) => y.ts - x.ts).slice(0, limit);
  const known = new Set(events.map(e => e.tx).filter(Boolean));
  let chain: { signature: string; blockTime?: number | null; err: unknown }[] = [];
  try { chain = await conn().getSignaturesForAddress(new PublicKey(w.address), { limit }); } catch { /* rpc down: platform log only */ }
  const onchain = chain.filter(s => !known.has(s.signature)).map(s => ({ ts: (s.blockTime ?? 0) * 1000, kind: 'onchain', tx: s.signature, status: s.err ? 'failed' : 'ok' }));
  return { events: events.map(e => ({ ...e, explorer: e.tx ? explorerTx(e.tx) : null })), onchain: onchain.map(e => ({ ...e, explorer: explorerTx(e.tx) })) };
}
