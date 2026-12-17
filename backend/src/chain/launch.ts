// Agent launch: 1) agent account with frozen rules (our program), 2) coin on pump.fun created by
// the platform launcher, 3) creator fees routed natively by pump.fun fee sharing to program PDAs
// (bank inbox / reward pool) + platform wallet, admin revoked forever (cannot be changed).
import { Keypair, PublicKey } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import * as pump from '@pump-fun/pump-sdk';
import * as cm from './program.ts';
import { conn, executor, programId, sendIxs } from './conn.ts';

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
export async function launchCoin(mint: Keypair, meta: CoinMeta, pdas: cm.AgentPdas, platformWallet: PublicKey, split: FeeSplit, agentSig?: string): Promise<{ createSig: string; feeSig: string; sharingConfig: string }> {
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
    if (/AdminRevoked|already/i.test(String(e))) throw e;
    feeSig = await sendIxs([updIx], [ex], { cuLimit: 300_000 });   // clusters where the sweep is not needed / not possible
  }
  return { createSig, feeSig, sharingConfig: cfgAddr.toBase58() };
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
  const ixs = [
    await PUMP_SDK.sweepCreatorFeeInstruction({ payer: ex.publicKey, mint, creator: addr, quoteMint: NATIVE_MINT }),
    await PUMP_SDK.distributeCreatorFeesV2({ mint, sharingConfig, sharingConfigAddress: addr, quoteMint: NATIVE_MINT, payer: ex.publicKey, shouldInitializeAta: false, quoteTokenProgram: TOKEN_PROGRAM_ID }),
  ];
  return sendIxs(ixs, [ex], { cuLimit: 300_000 });
}
