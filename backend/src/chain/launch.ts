// Agent launch: 1) agent account with frozen rules (our program), 2) coin on pump.fun created by
// the platform launcher, 3) creator fees routed natively by pump.fun fee sharing to program PDAs
// (bank inbox / reward pool) + platform wallet, admin revoked forever (cannot be changed).
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import * as pump from '@pump-fun/pump-sdk';
import * as cm from './program.ts';
import { conn, executor, programId, sendIxs } from './conn.ts';
import { onPumpCurve } from './swaps.ts';
const { creatorVaultPda } = pump;
/** creator fees below this are left to accrue (a distribution tx costs ~5 300 lamports) */
export const MIN_DISTRIBUTE_LAMPORTS = 200_000;

const { PUMP_SDK, feeSharingConfigPda } = pump;

export interface FeeSplit { bankBps: number; rewardBps: number; platformBps: number; royaltyBps?: number; royaltyWallet?: string }
export function feeSplit(platformFeeBps: number, mode: cm.CoinMode): FeeSplit {
  // ТЗ: 50 bank / 40 mode / 10 platform; lower platform share by tier goes to the bank.
  const rewardBps = mode === 'private' ? 0 : 4000;
  return { bankBps: 10_000 - rewardBps - platformFeeBps, rewardBps, platformBps: platformFeeBps };
}

export interface CreateAgentParams {
  mint: Keypair | null;               // coin agents: fresh mint keypair (its pubkey is the agent id)
  privateId?: PublicKey;              // private agents (no coin)
  creator: PublicKey; mode: cm.CoinMode; rulesJson: string; strategyHash: Buffer;
  maxTradeLamports: bigint; maxTradeBps: number; profitBps: number; platformFeeBps: number; parent?: PublicKey | null;
}

export async function createAgentOnchain(p: CreateAgentParams): Promise<{ sig: string; id: PublicKey; pdas: cm.AgentPdas }> {
  const id = p.mint ? p.mint.publicKey : p.privateId!;
  const ix = cm.ixCreateAgent({ programId: programId(), executor: executor().publicKey, id, creator: p.creator, mode: p.mode,
    maxTradeBps: p.maxTradeBps, profitBps: p.profitBps, platformFeeBps: p.platformFeeBps, maxTradeLamports: p.maxTradeLamports,
    strategyHash: p.strategyHash, parent: p.parent ?? null, rules: Buffer.from(p.rulesJson) });
  const sig = await sendIxs([ix], [executor()], { cuLimit: 120_000 });
  return { sig, id, pdas: cm.agentPdas(programId(), id) };
}

export interface CoinMeta { name: string; symbol: string; uri: string }

/** Creates the pump.fun coin and fixes the fee split. Two transactions (no lookup table needed). */
export async function launchCoin(mint: Keypair, meta: CoinMeta, pdas: cm.AgentPdas, platformWallet: PublicKey, split: FeeSplit, agentSig?: string): Promise<{ createSig: string; feeSig: string; sharingConfig: string; forwardSig: string | null }> {
  const ex = executor();
  const createIx = await PUMP_SDK.createV2Instruction({ mint: mint.publicKey, name: meta.name.slice(0, 32), symbol: meta.symbol.slice(0, 10), uri: meta.uri,
    creator: ex.publicKey, user: ex.publicKey, mayhemMode: false });
  const cfgIx = await PUMP_SDK.createFeeSharingConfig({ creator: ex.publicKey, mint: mint.publicKey, pool: null });
  const cfgAddr = feeSharingConfigPda(mint.publicKey);
  // resume after a partial launch: the coin and the sharing config may already exist (never create twice)
  const [mintInfo, cfgInfo] = await Promise.all([conn().getAccountInfo(mint.publicKey), conn().getAccountInfo(cfgAddr)]);
  let createSig = 'existing';
  if (!mintInfo) {
    try {
      createSig = await sendIxs([createIx, cfgIx], [ex, mint], { cuLimit: 400_000 });
    } catch (e) {
      if (!/too large/.test(String(e))) throw e;
      // the launcher stays the coin creator between the two txs, nobody else can claim the fees
      createSig = await sendIxs([createIx], [ex, mint], { cuLimit: 300_000 });
      await sendIxs([cfgIx], [ex], { cuLimit: 200_000 });
    }
  } else {
    if (!cfgInfo) await sendIxs([cfgIx], [ex], { cuLimit: 200_000 });
    // the create tx of the existing coin = the oldest signature of the mint (shown on the agent page)
    // (the agent account tx also names the mint: skip it)
    const sigs = (await conn().getSignaturesForAddress(mint.publicKey, { limit: 1000 }).catch(() => [])).filter(s => s.signature !== agentSig && !s.err);
    if (sigs.length) createSig = sigs[sigs.length - 1].signature;
  }
  const shareholders = [
    { address: pdas.inbox, shareBps: split.bankBps },
    ...(split.rewardBps ? [{ address: pdas.reward, shareBps: split.rewardBps }] : []),
    ...(split.platformBps ? [{ address: platformWallet, shareBps: split.platformBps }] : []),
    // fork royalty: the author of the original agent, fixed forever (admin revoked below)
    ...(split.royaltyBps && split.royaltyWallet ? [{ address: new PublicKey(split.royaltyWallet), shareBps: split.royaltyBps }] : []),
  ];
  // the same wallet twice (e.g. the author forks with the platform wallet) is merged into one share
  const merged = new Map<string, { address: PublicKey; shareBps: number }>();
  for (const s of shareholders) { const k = s.address.toBase58(); const m = merged.get(k); if (m) m.shareBps += s.shareBps; else merged.set(k, { ...s }); }
  shareholders.splice(0, shareholders.length, ...merged.values());
  const updIx = await PUMP_SDK.updateFeeSharesV2({ authority: ex.publicKey, mint: mint.publicKey, currentShareholders: [ex.publicKey],
    newShareholders: shareholders, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID });
  // mainnet pump: creator fees accrued since the create must be swept to the sharing config before the shares change
  // (CreatorFeesNotSwept otherwise); same tx, so nothing can slip in between
  const sweepIx = await PUMP_SDK.sweepCreatorFeeInstruction({ payer: ex.publicKey, mint: mint.publicKey, creator: cfgAddr, quoteMint: NATIVE_MINT });
  let feeSig: string;
  try {
    feeSig = await sendIxs([sweepIx, updIx], [ex], { cuLimit: 400_000 });
  } catch (e) {
    // shares already fixed: nothing to do again
    if (/AdminRevoked/i.test(String(e))) throw e;
    // fresh coin: its creator vault does not exist yet (AccountNotInitialized 0xbc4), nothing to sweep;
    // also clusters where the sweep is not needed
    feeSig = await sendIxs([updIx], [ex], { cuLimit: 300_000 });
  }
  // creator fees that accrued between the coin create and the share update were paid to the launcher (the only
  // shareholder until then): forward them by the same fixed shares, so the coin's fees are split 50/40/10 from the start
  const forwardSig = await forwardPreShareFees(feeSig, shareholders).catch(() => null);
  return { createSig, feeSig, sharingConfig: cfgAddr.toBase58(), forwardSig };
}

/** Lamports the executor received in the share-update tx (its post - pre balance plus the tx fee it paid). */
async function launcherGain(sig: string): Promise<bigint> {
  const ex = executor().publicKey.toBase58();
  for (let i = 0; i < 8; i++) {
    const tx = await conn().getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }).catch(() => null);
    if (tx?.meta) {
      const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses }).staticAccountKeys;
      const k = keys.findIndex(x => x.toBase58() === ex);
      if (k < 0) return 0n;
      return BigInt(tx.meta.postBalances[k] - tx.meta.preBalances[k] + (k === 0 ? tx.meta.fee : 0));
    }
    await new Promise(r => setTimeout(r, 1500));
  }
  return 0n;
}
export async function forwardPreShareFees(feeSig: string, shareholders: { address: PublicKey; shareBps: number }[]): Promise<string | null> {
  const gain = await launcherGain(feeSig);
  if (gain < 100_000n) return null;   // dust: not worth a tx
  const ex = executor();
  const ixs = shareholders.filter(s => !s.address.equals(ex.publicKey)).map(s => SystemProgram.transfer({ fromPubkey: ex.publicKey, toPubkey: s.address, lamports: gain * BigInt(s.shareBps) / 10_000n }))
    .filter(ix => (ix.data.readBigUInt64LE(4)) > 0n);
  return ixs.length ? sendIxs(ixs, [ex], { cuLimit: 20_000 }) : null;
}

export interface SharingInfo { adminRevoked: boolean; shareholders: { address: string; shareBps: number }[] }
export async function readSharingConfig(mint: PublicKey): Promise<SharingInfo | null> {
  const ai = await conn().getAccountInfo(feeSharingConfigPda(mint));
  if (!ai) return null;
  const sc = PUMP_SDK.decodeSharingConfig(ai) as unknown as { adminRevoked: boolean; shareholders: { address: PublicKey; shareBps: number }[] };
  return { adminRevoked: sc.adminRevoked, shareholders: sc.shareholders.map(s => ({ address: s.address.toBase58(), shareBps: s.shareBps })) };
}

/** Permissionless crank: sweep accrued creator fees and distribute them by the fixed shares. */
export async function distributeFees(mint: PublicKey): Promise<string | null> {
  const ex = executor();
  const addr = feeSharingConfigPda(mint);
  const ai = await conn().getAccountInfo(addr);
  if (!ai) return null;
  const sharingConfig = PUMP_SDK.decodeSharingConfig(ai);
  // nothing accrued on the bonding curve since the last run: skip (an empty sweep + distribute still costs
  // the executor ~5 300 lamports per agent per hour). Graduated coins accrue in the AMM vault: always run.
  if (await onPumpCurve(mint).catch(() => false)) {
    const vault = await conn().getBalance(creatorVaultPda(addr)).catch(() => 0);
    const rent0 = await conn().getMinimumBalanceForRentExemption(0);
    if (vault - rent0 < MIN_DISTRIBUTE_LAMPORTS) return null;
  }
  const ixs = [
    await PUMP_SDK.sweepCreatorFeeInstruction({ payer: ex.publicKey, mint, creator: addr, quoteMint: NATIVE_MINT }),
    await PUMP_SDK.distributeCreatorFeesV2({ mint, sharingConfig, sharingConfigAddress: addr, quoteMint: NATIVE_MINT, payer: ex.publicKey, shouldInitializeAta: false, quoteTokenProgram: TOKEN_PROGRAM_ID }),
  ];
  return sendIxs(ixs, [ex], { cuLimit: 300_000 });
}
