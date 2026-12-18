// Hidden update "$CHAINMIND trader": the platform's own agent for the platform token.
// - Agent id = the $CHAINMIND mint (no new coin): its accounts are PDAs of the mint, so the bank
//   address is fixed by the CA and known before the agent exists.
// - Funding: the team claims the $CHAINMIND creator fees and sends 80% to the deposit inbox by hand
//   (deposits raise the high-water mark: they are capital, not profit). No pump.fun fee sharing.
// - Profit above the high-water mark: 80% (onchain profit_bps) buys back and burns $CHAINMIND
//   (mode burn, the same SettleProfit + reward-pool buyback as every burn agent), 20% stays in the bank.
// - Not in the daily prize race (no prize for the platform's own agent).
import { randomUUID } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { getAgent, logDecision } from '../db.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { compileStrategy } from '../strategy/compile.ts';
import * as cm from '../chain/program.ts';
import { hasExecutor, programId } from '../chain/conn.ts';
import { createAgentOnchain } from '../chain/launch.ts';
import { getSettings, syncOfficialVisibility, audit } from '../platform/settings.ts';
import { treasuryAddress } from '../platform/treasury.ts';
import { HttpError } from './agents.ts';

export const OFFICIAL_NAME = 'Chainmind Trader';
export const OFFICIAL_TICKER = 'CHAINMIND';
/** share of profit above the high-water mark that buys back and burns $CHAINMIND (onchain, fixed) */
export const OFFICIAL_PROFIT_BPS = 8000;
/** share of the $CHAINMIND creator fees the team sends to the bank by hand (the rest stays with the team) */
export const OFFICIAL_FEES_TO_BANK_BPS = 8000;
export const OFFICIAL_IMAGE = 'https://app.usechainmind.xyz/brand/cm-mark-108.png';

/** The owner's strategy in words, compiled by the same parser as every agent. */
export const OFFICIAL_STRATEGY = 'Buy safe new pump.fun coins and take +20%. Skip a coin if the bundled supply is above 15%, ' +
  'if insiders hold more than 10%, if the top 10 holders own more than 30%, or if the dev wallet holds more than 5%. ' +
  'Mint and freeze authority must be disabled. Only coins younger than 60 minutes with at least 25 holders. ' +
  'Position size 10% of the bank, at most 3 open positions, slippage 10%. ' +
  'Take profit at +20%, stop loss at -12%, close any position after 3 hours.';

export const OFFICIAL_DESCRIPTION = 'The official trader of $CHAINMIND. 80% of the $CHAINMIND creator fees fund its bank; 80% of its profit buys back and burns $CHAINMIND.';

export function officialAgent(db: DB): AgentRow | undefined {
  return db.prepare('SELECT * FROM agents WHERE official = 1 ORDER BY created_at LIMIT 1').get() as AgentRow | undefined;
}

/** Addresses of the official agent, derived from the $CHAINMIND mint (valid before the agent exists). */
export function officialAddresses(ca: string) {
  const id = new PublicKey(ca);
  const p = cm.agentPdas(programId(), id);
  return { ca, agent: p.agent.toBase58(), bank: p.vault.toBase58(), depositAddress: p.inbox.toBase58(), buybackPool: p.reward.toBase58() };
}

/** Public block of the official agent (agent view / platform info). */
export function officialInfo(db: DB, a: AgentRow) {
  const s = getSettings(db);
  return {
    kind: 'chainmind-trader' as const, label: 'Official · $CHAINMIND trader', ca: a.mint,
    depositAddress: a.inbox, bank: a.vault, buybackPool: a.reward,
    feesToBankBps: OFFICIAL_FEES_TO_BANK_BPS, profitBurnBps: a.profit_bps, minBankLamports: s.chainmindTrader.minBankLamports,
    dailyPrize: false,
  };
}

/**
 * Creates the official agent: a draft with the owner's strategy, then the agent account onchain
 * (id = $CHAINMIND mint, mode burn, profit share 80%, no platform fee). Idempotent: a second call
 * resumes a half-done creation or returns the existing agent.
 */
export async function createOfficialTrader(db: DB, llm: LlmClient, actor: string, opts: { strategy?: string; dryRun?: boolean } = {}) {
  const s = getSettings(db);
  const ca = s.platformTokenCa;
  if (!ca) throw new HttpError(409, 'set the $CHAINMIND CA first (admin > token)');
  const addrs = officialAddresses(ca);
  const comp = await compileStrategy(opts.strategy ?? OFFICIAL_STRATEGY, { llm });
  if (opts.dryRun) return { dryRun: true, addresses: addrs, understood: comp.understood, unsupported: comp.unsupported, defaults: comp.defaults, rules: comp.rules, onchain: comp.onchain };
  let a = officialAgent(db);
  if (a?.status === 'live') return { agent: a, addresses: addrs };
  if (!hasExecutor()) throw new HttpError(503, 'executor key is not configured');
  const creator = treasuryAddress();
  if (!creator) throw new HttpError(503, 'platform wallet is not configured');
  const now = Date.now();
  if (!a) {
    const id = randomUUID().replace(/-/g, '').slice(0, 16);
    db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, description, image_url, mode, strategy_text, compile_json, mint, agent_pda, vault, inbox, reward,
      platform_fee_bps, profit_bps, reward_bps, source, official, hidden, created_at, updated_at)
      VALUES (?, 'launching', ?, ?, ?, ?, ?, 'burn', ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 'platform', 1, 1, ?, ?)`)
      .run(id, creator, OFFICIAL_NAME, OFFICIAL_TICKER, OFFICIAL_DESCRIPTION, OFFICIAL_IMAGE, opts.strategy ?? OFFICIAL_STRATEGY, JSON.stringify(comp),
        ca, addrs.agent, addrs.bank, addrs.depositAddress, addrs.buybackPool, OFFICIAL_PROFIT_BPS, now, now);
    a = getAgent(db, id)!;
  }
  const launch = JSON.parse(a.launch_json || '{}') as Record<string, string>;
  const c = JSON.parse(a.compile_json) as typeof comp;
  try {
    if (!launch.agentSig) {
      const r = await createAgentOnchain({ mint: null, privateId: new PublicKey(ca), creator: new PublicKey(creator), mode: 'burn', rulesJson: c.onchain.rulesJson,
        strategyHash: Buffer.from(c.onchain.strategyHash, 'hex'), maxTradeLamports: BigInt(c.onchain.maxTradeLamports), maxTradeBps: c.onchain.maxTradeBps,
        profitBps: OFFICIAL_PROFIT_BPS, platformFeeBps: 0, parent: null });
      launch.agentSig = r.sig;
    }
    db.prepare("UPDATE agents SET status = 'live', launch_json = ?, launched_at = ?, run_state = 'idle', error = NULL, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(launch), now, now, a.id);
    logDecision(db, a.id, 'wait', 'Agent started: rules are onchain and cannot be changed. Waiting for the bank: 80% of the $CHAINMIND creator fees land here.', { tx: launch.agentSig });
    audit(db, actor, 'official.create', { agent: a.id, agentAccount: addrs.agent, tx: launch.agentSig });
  } catch (e) {
    db.prepare("UPDATE agents SET status = 'failed', launch_json = ?, error = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(launch), String((e as Error).message).slice(0, 500), Date.now(), a.id);
    throw new HttpError(502, `creation failed: ${String((e as Error).message).slice(0, 300)}`);
  }
  syncOfficialVisibility(db);
  return { agent: getAgent(db, a.id)!, addresses: addrs };
}
