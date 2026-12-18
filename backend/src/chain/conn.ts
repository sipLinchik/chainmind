// Connection, executor key and a small send helper (priority fee, v0 + lookup tables, confirm).
import { readFileSync } from 'node:fs';
import bs58 from 'bs58';
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { AddressLookupTableAccount, TransactionInstruction } from '@solana/web3.js';
import { config, rpcUrl } from '../config.ts';
import { ERRORS } from './program.ts';
import { limitedFetch } from '../data/helius.ts';

let _conn: Connection | null = null;
export function conn(): Connection {
  if (!_conn) {
    const c = new Connection(rpcUrl(), { commitment: 'confirmed', fetch: limitedFetch as typeof fetch, disableRetryOnRateLimit: true });
    // rent per size changes only with a protocol upgrade: one RPC call per size per process
    // (it was asked on every agent tick, 40 agents = 160 calls a minute for a constant)
    const orig = c.getMinimumBalanceForRentExemption.bind(c);
    const memo = new Map<number, Promise<number>>();
    c.getMinimumBalanceForRentExemption = (n: number, cm?: Parameters<typeof orig>[1]) => {
      let p = memo.get(n);
      if (!p) { p = orig(n, cm); memo.set(n, p); p.catch(() => memo.delete(n)); }
      return p;
    };
    _conn = c;
  }
  return _conn;
}
export function programId(): PublicKey { return new PublicKey(config.programId); }

let _exec: Keypair | null = null;
/** The executor can create agents, trade by the rules and log decisions. It cannot withdraw. */
export function executor(): Keypair {
  if (_exec) return _exec;
  if (!config.executorKeypath) throw new Error('EXECUTOR_KEYPAIR is not set');
  _exec = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(config.executorKeypath, 'utf8'))));
  return _exec;
}
export function hasExecutor(): boolean {
  try { executor(); return true; } catch { return false; }
}

export const explorerTx = (sig: string) => `https://solscan.io/tx/${sig}${config.cluster === 'devnet' ? '?cluster=devnet' : ''}`;
export const explorerAddr = (a: string) => `https://solscan.io/account/${a}${config.cluster === 'devnet' ? '?cluster=devnet' : ''}`;

const FOREIGN_ERRORS: Record<string, Record<number, string>> = {
  pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ: { 6009: 'pump.fun fees: SharingConfigAdminRevoked' },
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': { 6002: 'pump.fun: TooMuchSolRequired', 6003: 'pump.fun: TooLittleSolReceived' },
};
export function decodeProgramError(e: unknown): string {
  const err = e as { message?: string; logs?: string[]; transactionLogs?: string[] };
  const logs = err?.logs ?? err?.transactionLogs ?? [];
  const failed = [...logs].reverse().map(l => /^Program (\w+) failed: custom program error: 0x([0-9a-f]+)/i.exec(l)).find(Boolean);
  // the innermost failing program is the first "failed" line in execution order
  const first = logs.map(l => /^Program (\w+) failed: custom program error: 0x([0-9a-f]+)/i.exec(l)).find(Boolean) ?? failed;
  if (first) {
    const prog = first[1]; const code = parseInt(first[2], 16);
    if (prog === config.programId) return ERRORS[code] ? `${ERRORS[code]} (${code})` : `chainmind error ${code}`;
    return FOREIGN_ERRORS[prog]?.[code] ? `${FOREIGN_ERRORS[prog][code]} (${code})` : `${prog.slice(0, 6)}.. error ${code}`;
  }
  const s = String(err?.message ?? e);
  const m = /custom program error: 0x([0-9a-f]+)/i.exec(s);
  if (!m) return s.slice(0, 300);
  const code = parseInt(m[1], 16);
  return ERRORS[code] ? `${ERRORS[code]} (${code}) [program not identified]` : `custom error ${code}`;
}

/** Priority fees (micro-lamports per CU), admin > Settings > network. Minimal where speed does not matter;
 * pump-curve buys (sniping) pay more. Owner decision 2026-12-16: cut costs. */
export const priorityFees = { defaultMicro: 1_000, tradeMicro: 5_000, snipeMicro: 20_000 };
export function setPriorityFees(p: Partial<typeof priorityFees>) { Object.assign(priorityFees, p); }

export async function sendIxs(ixs: TransactionInstruction[], signers: Keypair[], opts: { cuLimit?: number; cuPriceMicro?: number; alts?: AddressLookupTableAccount[]; onSigned?: (sig: string) => void } = {}): Promise<string> {
  // mainnet RPC pools: the preflight node can lag behind the node that gave the blockhash ("Blockhash not found");
  // nothing was sent in that case, so a retry with a fresh blockhash is safe
  for (let attempt = 0; ; attempt++) {
    try { return await sendIxsOnce(ixs, signers, opts); }
    catch (e) { if (attempt >= 2 || !/Blockhash not found/i.test(String(e))) throw e; await new Promise(r => setTimeout(r, 800 * (attempt + 1))); }
  }
}
async function sendIxsOnce(ixs: TransactionInstruction[], signers: Keypair[], opts: { cuLimit?: number; cuPriceMicro?: number; alts?: AddressLookupTableAccount[]; onSigned?: (sig: string) => void }): Promise<string> {
  const c = conn();
  const pre = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: opts.cuLimit ?? 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: opts.cuPriceMicro ?? priorityFees.defaultMicro }),
  ];
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({ payerKey: signers[0].publicKey, recentBlockhash: blockhash, instructions: [...pre, ...ixs] }).compileToV0Message(opts.alts ?? []);
  const tx = new VersionedTransaction(msg);
  tx.sign(signers);
  let raw: Uint8Array;
  try { raw = tx.serialize(); } catch { throw new Error('transaction too large (serialize overflow)'); }
  if (raw.length > 1232) throw new Error(`transaction too large: ${raw.length} bytes`);
  // the signature is known before sending: callers that must never lose track of a landed tx record it first
  opts.onSigned?.(bs58.encode(tx.signatures[0]));
  const sig = await c.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  await confirmSig(c, sig, lastValidBlockHeight);
  return sig;
}

/**
 * Confirmation over plain HTTP polling (getSignatureStatuses through the RPC chain) instead of the web3.js
 * websocket: the websocket is bound to one endpoint, so when that endpoint is down / rate limited a landed
 * tx was only noticed at blockhash expiry (~90 s). Polling follows the chain failover. Throws on tx error
 * or when the blockhash expired without the tx landing (then it never will).
 */
export async function confirmSig(c: Connection, sig: string, lastValidBlockHeight: number, timeoutMs = 120_000): Promise<void> {
  const t0 = Date.now();
  for (let i = 0; ; i++) {
    await new Promise(r => setTimeout(r, i === 0 ? 400 : 800));
    const st = await c.getSignatureStatuses([sig]).then(r => r.value[0]).catch(() => undefined);
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
      if (st.err) throw new Error(`tx ${sig} failed: ${JSON.stringify(st.err)}`);
      return;
    }
    if (i % 4 === 3) {
      const h = await c.getBlockHeight('confirmed').catch(() => 0);
      if (h > lastValidBlockHeight) {
        const last = await c.getSignatureStatuses([sig], { searchTransactionHistory: true }).then(r => r.value[0]).catch(() => null);
        if (last && !last.err && last.confirmationStatus) return;
        if (last?.err) throw new Error(`tx ${sig} failed: ${JSON.stringify(last.err)}`);
        throw new Error(`tx ${sig} expired: blockhash too old, not landed`);
      }
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`tx ${sig} not confirmed in ${Math.round(timeoutMs / 1000)} s`);
  }
}
