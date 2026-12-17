// Client for the Chainmind on-chain program (app/program/programs/chainmind).
// Layout constants mirror state.rs. Keep both in sync.
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import type { AccountMeta } from '@solana/web3.js';
import { createHash } from 'node:crypto';

export const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const TOKEN_2022_PROGRAM = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
export const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const WSOL_MINT = new PublicKey('So11111111111111111111111111111111111111112');
export const BPF_UPGRADEABLE_LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const JUPITER_V6 = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
export const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
export const PUMP_AMM = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');

export const IX = {
  INIT_CONFIG: 0, SET_EXECUTOR: 1, SET_PAUSED: 2, SET_ADMIN: 3, CREATE_AGENT: 4, SWEEP_INBOX: 5,
  ENSURE_ATA: 6, WRAP: 7, CLOSE_TOKEN_ACCOUNT: 8, SWAP: 9, SETTLE_PROFIT: 10, PAYOUT_HOLDERS: 11,
  BURN: 12, LOG_DECISIONS: 13, PAY_GAS: 14,
} as const;
/** Hard cap in the program (MAX_GAS_PER_TX): network fee one trade may refund to the executor from the bank. */
export const MAX_GAS_PER_TX = 20_000n;
export const SYSVAR_INSTRUCTIONS = new PublicKey('Sysvar1nstructions1111111111111111111111111');

export const MODE = { burn: 0, holders: 1, private: 2 } as const;
export type CoinMode = keyof typeof MODE;
export const SOURCE = { vault: 0, reward: 1 } as const;
export const SIDE = { buy: 0, sell: 1 } as const;

export const ERRORS: Record<number, string> = {
  6000: 'InvalidInstruction', 6001: 'NotAdmin', 6002: 'NotExecutor', 6003: 'Paused', 6004: 'BadConfig',
  6005: 'BadAgent', 6006: 'BadPda', 6007: 'BadMode', 6008: 'BadRules', 6009: 'BadParams',
  6010: 'NotWhitelisted', 6011: 'BadTokenAccount', 6012: 'TradeTooLarge', 6013: 'SpentTooMuch',
  6014: 'ReceivedTooLittle', 6015: 'ForeignBalanceDecreased', 6016: 'OverShare', 6017: 'DuplicateHolder',
  6018: 'NothingToDo', 6019: 'InsufficientNative', 6020: 'Math', 6021: 'BadProgramData', 6022: 'AlreadyInitialized',
  6023: 'GasTooHigh', 6024: 'GasWithoutSwap',
};

export const AGENT_HEADER_LEN = 304;
export const IMMUTABLE_END = 232;
export const MAX_RULES_LEN = 1600;

const u8 = (n: number) => Buffer.from([n]);
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const w = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: false });

export function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

export function configPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], programId)[0];
}
export function programDataPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_UPGRADEABLE_LOADER)[0];
}
export interface AgentPdas { agent: PublicKey; vault: PublicKey; inbox: PublicKey; reward: PublicKey }
export function agentPdas(programId: PublicKey, id: PublicKey): AgentPdas {
  const agent = PublicKey.findProgramAddressSync([Buffer.from('agent'), id.toBuffer()], programId)[0];
  const sub = (s: string) => PublicKey.findProgramAddressSync([Buffer.from(s), agent.toBuffer()], programId)[0];
  return { agent, vault: sub('vault'), inbox: sub('inbox'), reward: sub('reward') };
}
export function ata(owner: PublicKey, mint: PublicKey, tokenProgram = TOKEN_PROGRAM): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];
}

const ix = (programId: PublicKey, keys: AccountMeta[], data: Buffer) => new TransactionInstruction({ programId, keys, data });

export function ixInitConfig(programId: PublicKey, payer: PublicKey, admin: PublicKey, executor: PublicKey) {
  return ix(programId, [w(payer, true), r(admin, true), w(configPda(programId)), r(programDataPda(programId)), r(SystemProgram.programId)],
    Buffer.concat([u8(IX.INIT_CONFIG), executor.toBuffer()]));
}
export function ixSetExecutor(programId: PublicKey, admin: PublicKey, executor: PublicKey) {
  return ix(programId, [r(admin, true), w(configPda(programId)), r(executor)], u8(IX.SET_EXECUTOR));
}
export function ixSetAdmin(programId: PublicKey, admin: PublicKey, newAdmin: PublicKey) {
  return ix(programId, [r(admin, true), w(configPda(programId)), r(newAdmin)], u8(IX.SET_ADMIN));
}
export function ixSetPaused(programId: PublicKey, admin: PublicKey, paused: boolean) {
  return ix(programId, [r(admin, true), w(configPda(programId))], Buffer.concat([u8(IX.SET_PAUSED), u8(paused ? 1 : 0)]));
}

export interface CreateAgentArgs {
  programId: PublicKey; executor: PublicKey; id: PublicKey; creator: PublicKey; mode: CoinMode;
  maxTradeBps: number; profitBps: number; platformFeeBps: number; maxTradeLamports: bigint;
  strategyHash: Uint8Array; parent?: PublicKey | null; rules: Uint8Array;
}
export function ixCreateAgent(a: CreateAgentArgs) {
  const p = agentPdas(a.programId, a.id);
  if (a.rules.length === 0 || a.rules.length > MAX_RULES_LEN) throw new Error(`rules length ${a.rules.length} out of range`);
  const data = Buffer.concat([
    u8(IX.CREATE_AGENT), u8(MODE[a.mode]), u16(a.maxTradeBps), u16(a.profitBps), u16(a.platformFeeBps), u64(a.maxTradeLamports),
    Buffer.from(a.strategyHash), (a.parent ?? PublicKey.default).toBuffer(), u16(a.rules.length), Buffer.from(a.rules),
  ]);
  return ix(a.programId, [w(a.executor, true), r(configPda(a.programId)), w(p.agent), w(p.vault), w(p.inbox), w(p.reward),
    r(a.creator), r(a.id), r(SystemProgram.programId)], data);
}
export function ixSweepInbox(programId: PublicKey, id: PublicKey) {
  const p = agentPdas(programId, id);
  return ix(programId, [w(p.agent), w(p.inbox), w(p.vault), r(SystemProgram.programId)], u8(IX.SWEEP_INBOX));
}
function authorityOf(p: AgentPdas, source: keyof typeof SOURCE) { return source === 'vault' ? p.vault : p.reward; }
export function ixEnsureAta(programId: PublicKey, executor: PublicKey, id: PublicKey, source: keyof typeof SOURCE, mint: PublicKey, tokenProgram = TOKEN_PROGRAM) {
  const p = agentPdas(programId, id); const auth = authorityOf(p, source);
  return ix(programId, [r(executor, true), r(configPda(programId)), r(p.agent), w(auth), w(ata(auth, mint, tokenProgram)), r(mint),
    r(SystemProgram.programId), r(tokenProgram), r(ATA_PROGRAM)], Buffer.concat([u8(IX.ENSURE_ATA), u8(SOURCE[source])]));
}
export function ixWrap(programId: PublicKey, executor: PublicKey, id: PublicKey, source: keyof typeof SOURCE, lamports: bigint) {
  const p = agentPdas(programId, id); const auth = authorityOf(p, source);
  return ix(programId, [r(executor, true), r(configPda(programId)), r(p.agent), w(auth), w(ata(auth, WSOL_MINT)), r(SystemProgram.programId), r(TOKEN_PROGRAM)],
    Buffer.concat([u8(IX.WRAP), u8(SOURCE[source]), u64(lamports)]));
}
export function ixCloseTokenAccount(programId: PublicKey, executor: PublicKey, id: PublicKey, source: keyof typeof SOURCE, tokenAccount: PublicKey, tokenProgram = TOKEN_PROGRAM) {
  const p = agentPdas(programId, id); const auth = authorityOf(p, source);
  return ix(programId, [r(executor, true), r(configPda(programId)), r(p.agent), w(auth), w(tokenAccount), r(tokenProgram)],
    Buffer.concat([u8(IX.CLOSE_TOKEN_ACCOUNT), u8(SOURCE[source])]));
}
export interface SwapArgs {
  programId: PublicKey; executor: PublicKey; id: PublicKey; side: keyof typeof SIDE; source: keyof typeof SOURCE;
  amountIn: bigint; minOut: bigint; tokenAccount: PublicKey; dexIx: TransactionInstruction; wsolAccount?: PublicKey;
}
/** Wraps a DEX instruction (Jupiter/pump/pump_amm) built for user = authority PDA. */
export function ixSwap(a: SwapArgs) {
  const p = agentPdas(a.programId, a.id); const auth = authorityOf(p, a.source);
  // the authority PDA cannot sign the outer tx: strip its signer flag, the program signs in CPI
  const inner = a.dexIx.keys.map(k => ({ ...k, isSigner: k.pubkey.equals(auth) ? false : k.isSigner }));
  return ix(a.programId, [r(a.executor, true), r(configPda(a.programId)), r(p.agent), w(auth), w(a.wsolAccount ?? ata(auth, WSOL_MINT)),
    w(a.tokenAccount), r(a.dexIx.programId), ...inner],
  Buffer.concat([u8(IX.SWAP), u8(SIDE[a.side]), u8(SOURCE[a.source]), u64(a.amountIn), u64(a.minOut), Buffer.from(a.dexIx.data)]));
}
/** PayGas: refund the network fee of the Swap in the same tx from the agent bank to the executor (<= MAX_GAS_PER_TX). */
export function ixPayGas(programId: PublicKey, executor: PublicKey, id: PublicKey, lamports: bigint) {
  const p = agentPdas(programId, id);
  return ix(programId, [w(executor, true), r(configPda(programId)), r(p.agent), w(p.vault), r(SYSVAR_INSTRUCTIONS), r(SystemProgram.programId)],
    Buffer.concat([u8(IX.PAY_GAS), u64(lamports)]));
}
export function ixSettleProfit(programId: PublicKey, id: PublicKey, vaultWsol?: PublicKey | null) {
  const p = agentPdas(programId, id);
  return ix(programId, [w(p.agent), w(p.vault), r(vaultWsol ?? SystemProgram.programId), w(p.reward), r(SystemProgram.programId)], u8(IX.SETTLE_PROFIT));
}
export function ixPayoutHolders(programId: PublicKey, executor: PublicKey, id: PublicKey, mint: PublicKey,
  payouts: { tokenAccount: PublicKey; wallet: PublicKey; lamports: bigint }[]) {
  const p = agentPdas(programId, id);
  const keys = [r(executor, true), r(configPda(programId)), w(p.agent), w(p.reward), r(mint), r(SystemProgram.programId)];
  for (const x of payouts) keys.push(r(x.tokenAccount), w(x.wallet));
  return ix(programId, keys, Buffer.concat([u8(IX.PAYOUT_HOLDERS), u8(payouts.length), ...payouts.map(x => u64(x.lamports))]));
}
export function ixBurn(programId: PublicKey, id: PublicKey, mint: PublicKey, tokenProgram = TOKEN_2022_PROGRAM) {
  const p = agentPdas(programId, id);
  return ix(programId, [w(p.agent), r(p.reward), w(ata(p.reward, mint, tokenProgram)), w(mint), r(tokenProgram)], u8(IX.BURN));
}
export function ixLogDecisions(programId: PublicKey, executor: PublicKey, id: PublicKey, batchHash: Uint8Array, count: number) {
  const p = agentPdas(programId, id);
  return ix(programId, [r(executor, true), r(configPda(programId)), w(p.agent)], Buffer.concat([u8(IX.LOG_DECISIONS), Buffer.from(batchHash), u32(count)]));
}

// ------------------------------------------------------------ decoders
export interface OnchainAgent {
  version: number; mode: CoinMode; id: string; creator: string; mint: string | null; parent: string | null;
  strategyHash: string; rulesHash: string; maxTradeLamports: bigint; maxTradeBps: number; profitBps: number;
  platformFeeBps: number; createdSlot: bigint; createdTs: number; hwm: bigint; totalIn: bigint; profitShared: bigint;
  logCount: bigint; logHash: string; paidOut: bigint; rules: Buffer;
}
export function decodeAgent(d: Buffer): OnchainAgent {
  if (d.length < AGENT_HEADER_LEN || d[0] !== 0xa1) throw new Error('not a Chainmind agent account');
  const pk = (o: number) => new PublicKey(d.subarray(o, o + 32));
  const isZero = (o: number) => d.subarray(o, o + 32).every(b => b === 0);
  const modes: CoinMode[] = ['burn', 'holders', 'private'];
  const rulesLen = d.readUInt16LE(214);
  return {
    version: d[1], mode: modes[d[2]], id: pk(8).toBase58(), creator: pk(40).toBase58(),
    mint: isZero(72) ? null : pk(72).toBase58(), parent: isZero(104) ? null : pk(104).toBase58(),
    strategyHash: d.subarray(136, 168).toString('hex'), rulesHash: d.subarray(168, 200).toString('hex'),
    maxTradeLamports: d.readBigUInt64LE(200), maxTradeBps: d.readUInt16LE(208), profitBps: d.readUInt16LE(210),
    platformFeeBps: d.readUInt16LE(212), createdSlot: d.readBigUInt64LE(216), createdTs: Number(d.readBigUInt64LE(224)),
    hwm: d.readBigUInt64LE(232), totalIn: d.readBigUInt64LE(240), profitShared: d.readBigUInt64LE(248),
    logCount: d.readBigUInt64LE(256), logHash: d.subarray(264, 296).toString('hex'), paidOut: d.readBigUInt64LE(296),
    rules: d.subarray(AGENT_HEADER_LEN, AGENT_HEADER_LEN + rulesLen),
  };
}
export function decodeConfig(d: Buffer) {
  if (d.length !== 72 || d[0] !== 0xc0) throw new Error('not a Chainmind config account');
  return { paused: d[2] !== 0, admin: new PublicKey(d.subarray(8, 40)).toBase58(), executor: new PublicKey(d.subarray(40, 72)).toBase58() };
}
