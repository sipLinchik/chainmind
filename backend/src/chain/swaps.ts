// Builds agent swaps that go THROUGH the Chainmind program (it signs for the PDA and checks
// balances before/after). Routes: pump.fun bonding curve directly, or Jupiter (mainnet).
import { Connection, PublicKey, TransactionInstruction } from '@solana/web3.js';
import type { AddressLookupTableAccount } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import BN from 'bn.js';
import * as pump from '@pump-fun/pump-sdk';
import * as cm from './program.ts';
import { conn, executor, programId } from './conn.ts';
import * as jup from '../data/jupiter.ts';
import { mainnetRpcUrl } from '../config.ts';
import { marketFetch } from '../data/helius.ts';

const { PUMP_SDK, OnlinePumpSdk, getBuyTokenAmountFromSolAmount, getSellSolAmountFromTokenAmount } = pump;
const BUY_DISC = Buffer.from([102, 6, 61, 18, 1, 218, 235, 234]);
const SELL_DISC = Buffer.from([51, 230, 133, 164, 1, 127, 131, 173]);

export interface BuiltSwap { ixs: TransactionInstruction[]; alts: AddressLookupTableAccount[]; expectedOut: bigint; minOut: bigint; amountIn: bigint; route: string }

function pickPumpIx(ixs: TransactionInstruction[], disc: Buffer): TransactionInstruction {
  const ix = ixs.find(i => i.programId.equals(cm.PUMP) && Buffer.from(i.data.subarray(0, 8)).equals(disc));
  if (!ix) throw new Error('pump instruction not found in SDK output');
  return ix;
}

/** Is this mint still on the pump.fun bonding curve (cluster of the program)? */
export async function onPumpCurve(mint: PublicKey): Promise<boolean> {
  try {
    const bc = await new OnlinePumpSdk(conn()).fetchBondingCurve(mint);
    return !!bc && !bc.complete;
  } catch { return false; }
}

let _mainnetConn: Connection | null = null;
const memo = new Map<string, { at: number; p: Promise<unknown> }>();
function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.p as Promise<T>;
  const p = fn();
  memo.set(key, { at: Date.now(), p });
  p.catch(() => memo.delete(key));
  if (memo.size > 3000) for (const [k, v] of memo) if (Date.now() - v.at > 60_000) memo.delete(k);
  return p;
}
/**
 * SOL out for selling `tokens` straight on the pump.fun bonding curve, read from the market cluster
 * (mainnet: paper agents trade mainnet coins; live agents run on mainnet). null = not on the curve.
 * capByRealReserves (default, live): null when the curve does not hold that much real SOL.
 * Paper agents pass false: their buys never put SOL into the curve, so the virtual-reserve price is the
 * fair paper value of the position (otherwise every paper position on a drained curve reads as 0).
 */
export async function pumpCurveSellValue(mint: string, tokens: bigint, opts: { capByRealReserves?: boolean } = {}): Promise<bigint | null> {
  _mainnetConn ??= new Connection(mainnetRpcUrl(), { commitment: 'confirmed', fetch: marketFetch as typeof fetch, disableRetryOnRateLimit: true });
  const online = new OnlinePumpSdk(_mainnetConn);
  // curve state 3 s per mint (same as the quote cache: the exit decision and the sale see one number),
  // pump global + fee config 5 min (they change on protocol upgrades only)
  let bc;
  try { bc = await cached(`bc:${mint}`, 3_000, () => online.fetchBondingCurve(new PublicKey(mint))); } catch { return null; }
  if (!bc || bc.complete) return null;
  const [global, feeConfig] = await Promise.all([cached('pump:global', 300_000, () => online.fetchGlobal()), cached('pump:fee', 300_000, () => online.fetchFeeConfig())]);
  const sol = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: bc.tokenTotalSupply, bondingCurve: bc, amount: new BN(tokens.toString()) });
  const out = BigInt(sol.toString());
  // a real sale can never take more SOL than the curve really holds (paper positions never added theirs)
  if (opts.capByRealReserves !== false) {
    const real = BigInt(bc.realQuoteReserves.toString());
    if (out > real) return null;
  }
  return out;
}

export async function pumpBuy(agentId: PublicKey, mint: PublicKey, solIn: bigint, slippagePct: number, maxAmountIn: bigint, source: 'vault' | 'reward' = 'vault'): Promise<BuiltSwap> {
  const pid = programId(); const ex = executor().publicKey;
  const pdas = cm.agentPdas(pid, agentId);
  const auth = source === 'vault' ? pdas.vault : pdas.reward;
  const online = new OnlinePumpSdk(conn());
  const [global, feeConfig, state] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig(), online.fetchBuyState(mint, auth, TOKEN_2022_PROGRAM_ID)]);
  // tokens for solIn from the live curve reserves (constant product), fees and 2% safety margin deducted
  void getBuyTokenAmountFromSolAmount; void feeConfig;
  const vs = BigInt(state.bondingCurve.virtualQuoteReserves.toString());
  const vt = BigInt(state.bondingCurve.virtualTokenReserves.toString());
  const rt = BigInt(state.bondingCurve.realTokenReserves.toString());
  const solNet = (solIn * 9_800n) / 10_000n;
  let tokensOut = (vt * solNet) / (vs + solNet);
  if (tokensOut > rt) tokensOut = rt;
  const amount = new BN(tokensOut.toString());
  const sdkIxs = await PUMP_SDK.buyInstructions({ global, bondingCurveAccountInfo: state.bondingCurveAccountInfo, bondingCurve: state.bondingCurve,
    associatedUserAccountInfo: state.associatedUserAccountInfo, mint, user: auth, amount, solAmount: new BN(solIn.toString()), slippage: slippagePct, tokenProgram: TOKEN_2022_PROGRAM_ID });
  const buy = pickPumpIx(sdkIxs, BUY_DISC);
  const expectedOut = BigInt(amount.toString());
  const minOut = (expectedOut * BigInt(Math.round((100 - slippagePct) * 100))) / 10_000n;
  // spend cap checked by the program: sol + slippage + rent of pump's per-user accounts
  let amountIn = (solIn * BigInt(Math.round((100 + slippagePct) * 100))) / 10_000n + 5_000_000n;
  if (maxAmountIn > 0n && amountIn > maxAmountIn) amountIn = maxAmountIn;
  const vaultTok = cm.ata(auth, mint, cm.TOKEN_2022_PROGRAM);
  return {
    ixs: [
      cm.ixEnsureAta(pid, ex, agentId, source, NATIVE_MINT),
      cm.ixEnsureAta(pid, ex, agentId, source, mint, cm.TOKEN_2022_PROGRAM),
      cm.ixSwap({ programId: pid, executor: ex, id: agentId, side: 'buy', source, amountIn, minOut, tokenAccount: vaultTok, dexIx: buy }),
    ],
    alts: [], expectedOut, minOut, amountIn, route: 'pump.fun',
  };
}

export async function pumpSell(agentId: PublicKey, mint: PublicKey, tokens: bigint, slippagePct: number): Promise<BuiltSwap> {
  const pid = programId(); const ex = executor().publicKey;
  const pdas = cm.agentPdas(pid, agentId);
  const online = new OnlinePumpSdk(conn());
  const [global, feeConfig, state] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig(), online.fetchSellState(mint, pdas.vault, TOKEN_2022_PROGRAM_ID)]);
  const sol = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: state.bondingCurve.tokenTotalSupply, bondingCurve: state.bondingCurve, amount: new BN(tokens.toString()) });
  const sdkIxs = await PUMP_SDK.sellInstructions({ global, bondingCurveAccountInfo: state.bondingCurveAccountInfo, bondingCurve: state.bondingCurve,
    mint, user: pdas.vault, amount: new BN(tokens.toString()), solAmount: sol, slippage: slippagePct, tokenProgram: TOKEN_2022_PROGRAM_ID, mayhemMode: false });
  const sell = pickPumpIx(sdkIxs, SELL_DISC);
  const expectedOut = BigInt(sol.toString());
  const minOut = (expectedOut * BigInt(Math.round((100 - slippagePct) * 100))) / 10_000n;
  return {
    ixs: [cm.ixSwap({ programId: pid, executor: ex, id: agentId, side: 'sell', source: 'vault', amountIn: tokens, minOut, tokenAccount: cm.ata(pdas.vault, mint, cm.TOKEN_2022_PROGRAM), dexIx: sell })],
    alts: [], expectedOut, minOut, amountIn: tokens, route: 'pump.fun',
  };
}

function toIx(j: jup.JupIx): TransactionInstruction {
  return new TransactionInstruction({ programId: new PublicKey(j.programId), data: Buffer.from(j.data, 'base64'),
    keys: j.accounts.map(a => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })) });
}
async function loadAlts(addrs: string[]): Promise<AddressLookupTableAccount[]> {
  const out: AddressLookupTableAccount[] = [];
  for (const a of addrs) { const r = await conn().getAddressLookupTable(new PublicKey(a)); if (r.value) out.push(r.value); }
  return out;
}

/** Jupiter route for a PDA user: the program wraps SOL into the vault WSOL account, then CPIs Jupiter. */
export async function jupiterSwap(agentId: PublicKey, side: 'buy' | 'sell', mint: PublicKey, tokenProgram: PublicKey, amountIn: bigint, slippageBps: number, source: 'vault' | 'reward' = 'vault'): Promise<BuiltSwap> {
  const pid = programId(); const ex = executor().publicKey;
  const pdas = cm.agentPdas(pid, agentId);
  const auth = source === 'vault' ? pdas.vault : pdas.reward;
  const [inM, outM] = side === 'buy' ? [jup.SOL_MINT, mint.toBase58()] : [mint.toBase58(), jup.SOL_MINT];
  const q = await jup.withLane('trade', () => jup.quote(inM, outM, amountIn, slippageBps));
  const wsol = cm.ata(auth, NATIVE_MINT);
  const tok = cm.ata(auth, mint, tokenProgram);
  const si = await jup.swapInstructions(q, auth.toBase58(), side === 'buy' ? tok.toBase58() : wsol.toBase58());
  const pre = [cm.ixEnsureAta(pid, ex, agentId, source, NATIVE_MINT), cm.ixEnsureAta(pid, ex, agentId, source, mint, tokenProgram)];
  if (side === 'buy') pre.push(cm.ixWrap(pid, ex, agentId, source, amountIn));
  const swap = cm.ixSwap({ programId: pid, executor: ex, id: agentId, side, source, amountIn, minOut: BigInt(q.otherAmountThreshold), tokenAccount: tok, dexIx: toIx(si.swapInstruction) });
  return { ixs: [...pre, swap], alts: await loadAlts(si.addressLookupTableAddresses), expectedOut: BigInt(q.outAmount), minOut: BigInt(q.otherAmountThreshold), amountIn,
    route: 'jupiter:' + q.routePlan.map(r => r.swapInfo.label).join('>') };
}
