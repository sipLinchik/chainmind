// Plain-keypair wallet operations (portfolio wallets, platform treasury): balances, transfers,
// SOL<->token swaps (pump.fun curve directly on any cluster; Jupiter on mainnet), burns, prices.
import { PublicKey, SystemProgram, VersionedTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import type { Keypair, TransactionInstruction } from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, createBurnCheckedInstruction,
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getMint,
} from '@solana/spl-token';
import BN from 'bn.js';
import * as pump from '@pump-fun/pump-sdk';
import { conn, sendIxs, confirmSig } from './conn.ts';
import * as jup from '../data/jupiter.ts';
import { config } from '../config.ts';
import { trackApi } from '../platform/usage.ts';

const { PUMP_SDK, OnlinePumpSdk, getSellSolAmountFromTokenAmount } = pump;

export interface TokenBalance { mint: string; amount: string; decimals: number; uiAmount: number; tokenProgram: string }

export async function tokenProgramOf(mint: PublicKey): Promise<PublicKey> {
  const ai = await conn().getAccountInfo(mint);
  if (!ai) throw new Error('token not found on this network');
  if (ai.owner.equals(TOKEN_2022_PROGRAM_ID)) return TOKEN_2022_PROGRAM_ID;
  if (ai.owner.equals(TOKEN_PROGRAM_ID)) return TOKEN_PROGRAM_ID;
  throw new Error('address is not a token mint');
}

export async function solBalance(addr: string): Promise<number> {
  trackApi('rpc');
  return conn().getBalance(new PublicKey(addr));
}

export async function tokenBalances(owner: string): Promise<TokenBalance[]> {
  const o = new PublicKey(owner);
  trackApi('rpc', 2);
  const [a, b] = await Promise.all([
    conn().getParsedTokenAccountsByOwner(o, { programId: TOKEN_PROGRAM_ID }),
    conn().getParsedTokenAccountsByOwner(o, { programId: TOKEN_2022_PROGRAM_ID }),
  ]);
  const out = new Map<string, TokenBalance>();
  for (const [list, prog] of [[a.value, TOKEN_PROGRAM_ID], [b.value, TOKEN_2022_PROGRAM_ID]] as const) {
    for (const acc of list) {
      const info = (acc.account.data as { parsed: { info: { mint: string; tokenAmount: { amount: string; decimals: number; uiAmount: number | null } } } }).parsed.info;
      if (info.tokenAmount.amount === '0') continue;
      const prev = out.get(info.mint);
      const amount = (BigInt(prev?.amount ?? '0') + BigInt(info.tokenAmount.amount)).toString();
      out.set(info.mint, { mint: info.mint, amount, decimals: info.tokenAmount.decimals, uiAmount: Number(amount) / 10 ** info.tokenAmount.decimals, tokenProgram: prog.toBase58() });
    }
  }
  return [...out.values()];
}

/** Raw balance of one mint across one owner (all token accounts). */
export async function tokenBalanceOf(owner: string, mint: string): Promise<bigint> {
  trackApi('rpc');
  const r = await conn().getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(mint) });
  return r.value.reduce((s, a) => s + BigInt((a.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount), 0n);
}

export async function transferSol(from: Keypair, to: string, lamports: bigint): Promise<string> {
  return sendIxs([SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: new PublicKey(to), lamports })], [from], { cuLimit: 10_000, cuPriceMicro: 20_000 }); // fixed: withdraw "max" relies on the exact fee (WITHDRAW_FEE)
}

export async function transferToken(from: Keypair, to: string, mint: string, amount: bigint): Promise<string> {
  const m = new PublicKey(mint); const dest = new PublicKey(to);
  const tp = await tokenProgramOf(m);
  const info = await getMint(conn(), m, 'confirmed', tp);
  const src = getAssociatedTokenAddressSync(m, from.publicKey, true, tp);
  const dst = getAssociatedTokenAddressSync(m, dest, true, tp);
  return sendIxs([
    createAssociatedTokenAccountIdempotentInstruction(from.publicKey, dst, dest, m, tp),
    createTransferCheckedInstruction(src, m, dst, from.publicKey, amount, info.decimals, [], tp),
  ], [from], { cuLimit: 80_000 });
}

export async function burnToken(owner: Keypair, mint: string, amount: bigint): Promise<string> {
  const m = new PublicKey(mint);
  const tp = await tokenProgramOf(m);
  const info = await getMint(conn(), m, 'confirmed', tp);
  const ata = getAssociatedTokenAddressSync(m, owner.publicKey, true, tp);
  return sendIxs([createBurnCheckedInstruction(ata, m, owner.publicKey, amount, info.decimals, [], tp)], [owner], { cuLimit: 30_000 });
}

/** Bonding curve state if the mint is still on the pump.fun curve on this cluster. */
async function curveOf(mint: PublicKey) {
  try {
    const bc = await new OnlinePumpSdk(conn()).fetchBondingCurve(mint);
    return bc && !bc.complete ? bc : null;
  } catch { return null; }
}

/** USD price per whole token: pump.fun curve (any cluster) or Jupiter (mainnet market). */
export async function tokenPriceUsd(mint: string, solUsd: () => Promise<number>): Promise<{ usd: number | null; source: string; decimals: number | null }> {
  const m = new PublicKey(mint);
  const bc = await curveOf(m);
  if (bc) {
    const vs = Number(bc.virtualQuoteReserves.toString()) / LAMPORTS_PER_SOL;
    const vt = Number(bc.virtualTokenReserves.toString()) / 1e6;
    const sol = await solUsd().catch(() => 0);
    return { usd: vt > 0 && sol > 0 ? (vs / vt) * sol : null, source: 'pump.fun curve', decimals: 6 };
  }
  try {
    trackApi('jupiter');
    const p = await jup.prices([mint]);
    if (p[mint]?.usdPrice) {
      let decimals: number | null = null;
      try { const [t] = await jup.tokens([mint]); decimals = t?.decimals ?? null; } catch { /* optional */ }
      return { usd: p[mint].usdPrice, source: 'jupiter', decimals };
    }
  } catch { /* no price */ }
  return { usd: null, source: 'none', decimals: null };
}

export interface SwapResult { tx: string; route: string; inAmount: bigint; expectedOut: bigint }

/** Quote SOL -> token (no tx). */
export async function quoteBuy(mint: string, lamports: bigint, slippageBps: number): Promise<{ expectedOut: bigint; route: string }> {
  const m = new PublicKey(mint);
  const bc = await curveOf(m);
  if (bc) {
    const vs = BigInt(bc.virtualQuoteReserves.toString()); const vt = BigInt(bc.virtualTokenReserves.toString());
    const net = (lamports * 9_800n) / 10_000n;
    return { expectedOut: (vt * net) / (vs + net), route: 'pump.fun' };
  }
  if (config.cluster !== 'mainnet-beta') throw new Error('no swap route for this token on devnet');
  trackApi('jupiter');
  const q = await jup.withLane('trade', () => jup.quote(jup.SOL_MINT, mint, lamports, slippageBps));
  return { expectedOut: BigInt(q.outAmount), route: 'jupiter:' + q.routePlan.map(r => r.swapInfo.label).join('>') };
}

/** SOL -> token from a plain wallet. pump.fun curve directly, otherwise Jupiter (mainnet). */
export async function buyToken(kp: Keypair, mint: string, lamports: bigint, slippageBps: number): Promise<SwapResult> {
  const m = new PublicKey(mint);
  const bc = await curveOf(m);
  if (bc) {
    const online = new OnlinePumpSdk(conn());
    const tp = await tokenProgramOf(m);
    const [global, state] = await Promise.all([online.fetchGlobal(), online.fetchBuyState(m, kp.publicKey, tp)]);
    const vs = BigInt(state.bondingCurve.virtualQuoteReserves.toString()); const vt = BigInt(state.bondingCurve.virtualTokenReserves.toString());
    const rt = BigInt(state.bondingCurve.realTokenReserves.toString());
    const net = (lamports * 9_800n) / 10_000n;
    let out = (vt * net) / (vs + net); if (out > rt) out = rt;
    const ixs: TransactionInstruction[] = await PUMP_SDK.buyInstructions({ global, bondingCurveAccountInfo: state.bondingCurveAccountInfo, bondingCurve: state.bondingCurve,
      associatedUserAccountInfo: state.associatedUserAccountInfo, mint: m, user: kp.publicKey, amount: new BN(out.toString()), solAmount: new BN(lamports.toString()),
      slippage: slippageBps / 100, tokenProgram: tp });
    const tx = await sendIxs(ixs, [kp], { cuLimit: 300_000 });
    return { tx, route: 'pump.fun', inAmount: lamports, expectedOut: out };
  }
  return jupiterSwap(kp, jup.SOL_MINT, mint, lamports, slippageBps);
}

/** token -> SOL from a plain wallet. */
export async function sellToken(kp: Keypair, mint: string, amount: bigint, slippageBps: number): Promise<SwapResult> {
  const m = new PublicKey(mint);
  const bc = await curveOf(m);
  if (bc) {
    const online = new OnlinePumpSdk(conn());
    const tp = await tokenProgramOf(m);
    const [global, feeConfig, state] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig(), online.fetchSellState(m, kp.publicKey, tp)]);
    const sol = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: state.bondingCurve.tokenTotalSupply, bondingCurve: state.bondingCurve, amount: new BN(amount.toString()) });
    const ixs: TransactionInstruction[] = await PUMP_SDK.sellInstructions({ global, bondingCurveAccountInfo: state.bondingCurveAccountInfo, bondingCurve: state.bondingCurve,
      mint: m, user: kp.publicKey, amount: new BN(amount.toString()), solAmount: sol, slippage: slippageBps / 100, tokenProgram: tp, mayhemMode: false });
    const tx = await sendIxs(ixs, [kp], { cuLimit: 300_000 });
    return { tx, route: 'pump.fun', inAmount: amount, expectedOut: BigInt(sol.toString()) };
  }
  return jupiterSwap(kp, mint, jup.SOL_MINT, amount, slippageBps);
}

async function jupiterSwap(kp: Keypair, inputMint: string, outputMint: string, amount: bigint, slippageBps: number): Promise<SwapResult> {
  if (config.cluster !== 'mainnet-beta') throw new Error('no swap route for this token on devnet');
  if (!config.jupiterKey) throw new Error('swaps are not available right now');
  const q = await jup.withLane('trade', () => jup.quote(inputMint, outputMint, amount, slippageBps));
  const r = await jup.pacedFetch('/swap/v1/swap', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quoteResponse: q, userPublicKey: kp.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: 'auto' }),
  }, 'trade');
  if (!r.ok) throw new Error(`swap route failed (${r.status})`);
  const { swapTransaction } = await r.json() as { swapTransaction: string };
  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, 'base64'));
  tx.sign([kp]);
  const c = conn();
  const sig = await c.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  const bh = await c.getLatestBlockhash('confirmed');
  await confirmSig(c, sig, bh.lastValidBlockHeight).catch((e: unknown) => { throw new Error(/failed/.test(String(e)) ? `swap ${sig} failed` : String((e as Error).message)); });
  return { tx: sig, route: 'jupiter:' + q.routePlan.map(x => x.swapInfo.label).join('>'), inAmount: amount, expectedOut: BigInt(q.outAmount) };
}

/** Tokens of `mint` an owner gained in a confirmed tx (0 if unknown). Reads the tx itself: a balance read
 *  right after a tx can hit a lagging RPC node (seen on mainnet: new token accounts "not found"). */
export async function ownerTokenGainInTx(sig: string, owner: string, mint: string): Promise<bigint> {
  for (let i = 0; i < 6; i++) {
    const t = await conn().getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }).catch(() => null);
    if (t?.meta) {
      const amt = (xs: typeof t.meta.postTokenBalances) => BigInt(xs?.find(b => b.mint === mint && b.owner === owner)?.uiTokenAmount.amount ?? '0');
      const g = amt(t.meta.postTokenBalances) - amt(t.meta.preTokenBalances);
      return g > 0n ? g : 0n;
    }
    await new Promise(r => setTimeout(r, 1500));
  }
  return 0n;
}
