// Agent lifecycle: draft (edit strategy until happy) -> launch (rules on-chain + coin) -> live.
import { randomUUID } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import type { DB, AgentRow } from '../db.ts';
import { getAgent, logDecision } from '../db.ts';
import { compileStrategy } from '../strategy/compile.ts';
import type { CompileResult } from '../strategy/compile.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { config } from '../config.ts';
import * as cm from '../chain/program.ts';
import { conn, explorerAddr, explorerTx, hasExecutor, programId } from '../chain/conn.ts';
import { createAgentOnchain, launchCoin, readSharingConfig } from '../chain/launch.ts';
import type { FeeSplit } from '../chain/launch.ts';
import { getSettings } from '../platform/settings.ts';
import { feeSplitFor } from '../platform/economics.ts';
import { treasuryAddress } from '../platform/treasury.ts';
import { NONE } from '../platform/features.ts';
import { finalize } from '../strategy/compile.ts';
import { describeRules } from '../strategy/rules.ts';
import { learningCompile, activeVersion } from '../learn/learn.ts';
import type { Visible } from '../platform/features.ts';

export class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

export interface DraftInput {
  strategy: string; name: string; ticker: string; description?: string; imageUrl?: string;
  mode: 'burn' | 'holders' | 'private'; creatorWallet: string; parentId?: string | null;
  /** rulesHash of the preview the user approved (409 if the strategy reads differently now) */
  expectRulesHash?: string;
  /** logged-in owner (platform user) */
  ownerUserId?: string | null;
  /** platform share of creator fees from the creator's tier (fixed at launch) */
  platformFeeBps?: number;
  /** private agents: the portfolio wallet the agent trades */
  walletId?: string | null;
  source?: 'web' | 'x';
  /** self-learning trader (hidden update): rules get the learn block with corridors, written onchain at launch */
  selfLearning?: boolean;
  x?: { authorId: string; handle: string; tweetId: string };
}

/**
 * Fee split of this agent as fixed at creation (admin settings + creator tier at that moment).
 * Forks: the royalty to the author of the original comes out of the bank share.
 */
export function splitOf(a: Pick<AgentRow, 'reward_bps' | 'platform_fee_bps' | 'mode'> & Partial<Pick<AgentRow, 'royalty_bps' | 'royalty_wallet'>>): FeeSplit {
  const rewardBps = a.mode === 'private' ? 0 : a.reward_bps;
  const bank = 10_000 - rewardBps - a.platform_fee_bps;
  const royalty = a.royalty_wallet && a.royalty_bps ? Math.min(a.royalty_bps, bank) : 0;
  return { bankBps: bank - royalty, rewardBps, platformBps: a.platform_fee_bps, ...(royalty ? { royaltyBps: royalty, royaltyWallet: a.royalty_wallet! } : {}) };
}

export function assertWallet(w: string) {
  try { new PublicKey(w); } catch { throw new HttpError(400, 'creatorWallet is not a valid Solana address'); }
}

/** Self-learning agents stay off the public lists while their update is not "on" (like the official trader). */
function markLearning(db: DB, id: string, on: boolean) {
  const hide = on && getSettings(db).hiddenFeatures.selfLearning !== 'on';
  db.prepare('UPDATE agents SET learning = ?, hidden = CASE WHEN ? THEN 1 WHEN learning = 1 AND ? = 0 THEN 0 ELSE hidden END WHERE id = ?').run(on ? 1 : 0, hide ? 1 : 0, on ? 1 : 0, id);
}

export async function createDraft(db: DB, llm: LlmClient, inp: DraftInput): Promise<AgentRow> {
  assertWallet(inp.creatorWallet);
  const comp0 = await compileStrategy(inp.strategy, { llm });
  const comp = inp.selfLearning ? learningCompile(comp0, inp.strategy) : comp0;
  // the user approved a preview: never store different rules than the ones shown
  if (inp.expectRulesHash && comp.onchain.rulesHash !== inp.expectRulesHash)
    throw new HttpError(409, 'the strategy was read differently this time: press "Check strategy" again and review the rules');
  const id = randomUUID().replace(/-/g, '').slice(0, 16);
  const now = Date.now();
  const s = getSettings(db);
  const split = feeSplitFor(s, inp.mode, inp.platformFeeBps ?? s.fees.platformBps);
  // fork: the author of the original gets a share of the fork's creator fees forever (fixed at launch)
  const parent = inp.parentId ? getAgent(db, inp.parentId) : null;
  if (inp.parentId && (!parent || parent.status !== 'live' || parent.mode === 'private' || parent.official)) throw new HttpError(400, 'only a live agent with a coin can be forked');
  const royaltyBps = parent && inp.mode !== 'private' ? s.forkRoyaltyBps : 0;
  db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, description, image_url, mode, strategy_text, compile_json, parent_id,
    platform_fee_bps, profit_bps, reward_bps, owner_user_id, royalty_bps, royalty_wallet, wallet_id, source, x_author_id, x_author_handle, x_tweet_id, created_at, updated_at)
    VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, inp.creatorWallet, inp.name, inp.ticker.toUpperCase(), inp.description ?? '', inp.imageUrl ?? '', inp.mode, inp.strategy, JSON.stringify(comp),
      parent?.id ?? null, split.platformBps, s.profitShareBps, s.fees.rewardBps, inp.ownerUserId ?? null, royaltyBps, royaltyBps ? parent!.creator_wallet : null,
      inp.walletId ?? null, inp.source ?? 'web', inp.x?.authorId ?? null, inp.x?.handle ?? null, inp.x?.tweetId ?? null, now, now);
  if (comp.rules.learn) markLearning(db, id, true);
  return getAgent(db, id)!;
}

export async function updateDraft(db: DB, llm: LlmClient, id: string, patch: Partial<DraftInput>): Promise<AgentRow> {
  const a = getAgent(db, id);
  if (!a) throw new HttpError(404, 'agent not found');
  if (a.status !== 'draft') throw new HttpError(409, 'rules are frozen after launch: create a new agent instead');
  const strategy = patch.strategy ?? a.strategy_text;
  const old = JSON.parse(a.compile_json) as CompileResult;
  const learning = patch.selfLearning ?? !!old.rules.learn;
  const comp0 = patch.strategy != null ? await compileStrategy(strategy, { llm }) : old;
  const plain = comp0.rules.learn ? finalize(comp0.engine, strategy, (({ learn: _l, ...r }) => r)(comp0.rules), comp0.unsupported, comp0.defaults) : comp0;
  const comp = learning ? learningCompile(plain, strategy) : plain;
  db.prepare(`UPDATE agents SET strategy_text = ?, compile_json = ?, name = ?, ticker = ?, description = ?, image_url = ?, mode = ?, updated_at = ? WHERE id = ?`)
    .run(strategy, JSON.stringify(comp), patch.name ?? a.name, (patch.ticker ?? a.ticker).toUpperCase(), patch.description ?? a.description,
      patch.imageUrl ?? a.image_url, patch.mode ?? a.mode, Date.now(), a.id);
  markLearning(db, a.id, !!comp.rules.learn);
  return getAgent(db, a.id)!;
}

export async function launchAgent(db: DB, id: string, publicBaseUrl: string): Promise<AgentRow> {
  const a = getAgent(db, id);
  if (!a) throw new HttpError(404, 'agent not found');
  if (a.status === 'live') return a;
  if (a.status !== 'draft' && a.status !== 'failed') throw new HttpError(409, `cannot launch from status ${a.status}`);
  if (!hasExecutor()) throw new HttpError(503, 'launch is not available: executor key is not configured');
  const comp = JSON.parse(a.compile_json) as CompileResult;
  const launch = JSON.parse(a.launch_json) as Record<string, string>;
  db.prepare("UPDATE agents SET status = 'launching', error = NULL, updated_at = ? WHERE id = ?").run(Date.now(), a.id);
  try {
    // mint keypair kept only until the coin exists (it has no power after create_v2)
    const mint = a.mode === 'private' ? null : launch.mintSecret ? Keypair.fromSecretKey(bs58.decode(launch.mintSecret)) : Keypair.generate();
    const privateId = a.mode === 'private' ? (launch.privateId ? new PublicKey(launch.privateId) : Keypair.generate().publicKey) : undefined;
    if (mint) launch.mintSecret = bs58.encode(mint.secretKey);
    if (privateId) launch.privateId = privateId.toBase58();
    const idKey = mint ? mint.publicKey : privateId!;
    const pdas = cm.agentPdas(programId(), idKey);
    db.prepare('UPDATE agents SET launch_json = ?, mint = ?, agent_pda = ?, vault = ?, inbox = ?, reward = ? WHERE id = ?')
      .run(JSON.stringify(launch), mint ? mint.publicKey.toBase58() : null, pdas.agent.toBase58(), pdas.vault.toBase58(), pdas.inbox.toBase58(), pdas.reward.toBase58(), a.id);

    if (!launch.agentSig) {
      const parent = a.parent_id ? getAgent(db, a.parent_id) : null;
      // private agents: the onchain record names the portfolio wallet the rules trade
      const tradeWallet = a.mode === 'private' && a.wallet_id ? (db.prepare('SELECT address FROM wallets WHERE id = ?').get(a.wallet_id) as { address: string } | undefined)?.address : undefined;
      if (a.mode === 'private' && !tradeWallet) throw new Error('private agent has no trading wallet');
      const r = await createAgentOnchain({ mint, privateId, creator: new PublicKey(tradeWallet ?? a.creator_wallet), mode: a.mode, rulesJson: comp.onchain.rulesJson,
        strategyHash: Buffer.from(comp.onchain.strategyHash, 'hex'), maxTradeLamports: BigInt(comp.onchain.maxTradeLamports), maxTradeBps: comp.onchain.maxTradeBps,
        profitBps: a.profit_bps, platformFeeBps: a.platform_fee_bps, parent: parent?.agent_pda ? new PublicKey(parent.agent_pda) : null });
      launch.agentSig = r.sig;
      db.prepare('UPDATE agents SET launch_json = ? WHERE id = ?').run(JSON.stringify(launch), a.id);
    }
    if (mint && !launch.feeSig) {
      const platform = treasuryAddress();
      if (!platform) throw new Error('platform wallet is not configured');
      const r = await launchCoin(mint, { name: a.name, symbol: a.ticker, uri: `${publicBaseUrl}/v1/agents/${a.id}/metadata.json` }, pdas,
        new PublicKey(platform), splitOf(a), launch.agentSig);
      launch.coinSig = r.createSig; launch.feeSig = r.feeSig; launch.sharingConfig = r.sharingConfig;
      if (r.forwardSig) launch.preShareFeesSig = r.forwardSig;
      delete launch.mintSecret;
    }
    db.prepare("UPDATE agents SET status = 'live', launch_json = ?, launched_at = ?, run_state = 'idle', updated_at = ? WHERE id = ?")
      .run(JSON.stringify(launch), Date.now(), Date.now(), a.id);
    logDecision(db, a.id, 'wait', a.mode === 'private'
      ? 'Agent started: rules are on-chain and cannot be changed. It trades the SOL in your wallet.'
      : comp.rules.learn
        ? 'Agent launched: rules and self-learning ranges are onchain. Only the agent tunes itself, inside those ranges. Waiting for the starting bank.'
        : 'Agent launched: rules are on-chain and cannot be changed. Waiting for the starting bank.', { tx: launch.agentSig });
  } catch (e) {
    db.prepare("UPDATE agents SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(String((e as Error).message).slice(0, 500), Date.now(), a.id);
    throw new HttpError(502, `launch failed: ${String((e as Error).message).slice(0, 300)}`);
  }
  return getAgent(db, a.id)!;
}

export function agentView(db: DB, a: AgentRow, vis: Visible = NONE) {
  const comp = JSON.parse(a.compile_json) as CompileResult;
  const launch = JSON.parse(a.launch_json) as Record<string, string>;
  const pos = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN status='closed' THEN exit_lamports - cost_lamports END),0) realized, SUM(CASE WHEN status='closed' THEN 1 ELSE 0 END) closed FROM positions WHERE agent_id = ?").get(a.id) as { n: number; realized: number; closed: number };
  const split = splitOf(a);
  if (!vis.forkRoyalties) { delete split.royaltyBps; delete split.royaltyWallet; }
  // hidden updates add their fields only when visible to this request
  // the official $CHAINMIND trader: funded by the team (80% of $CHAINMIND creator fees), 80% of profit burns $CHAINMIND; not forkable
  const official = a.official && vis.chainmindTrader ? {
    kind: 'chainmind-trader', label: 'Official · $CHAINMIND trader', ca: a.mint, depositAddress: a.inbox, bank: a.vault, buybackPool: a.reward,
    feesToBankBps: 8000, profitBurnBps: a.profit_bps, minBankLamports: getSettings(db).chainmindTrader.minBankLamports, dailyPrize: false,
  } : undefined;
  const fork = vis.forkRoyalties && !a.official ? {
    parentId: a.parent_id, royaltyBps: a.royalty_bps, royaltyWallet: a.royalty_wallet,
    forks: (db.prepare("SELECT COUNT(*) n FROM agents WHERE parent_id = ? AND status != 'draft' AND hidden = 0").get(a.id) as { n: number }).n,
  } : undefined;
  const priv = vis.privateAgents && a.mode === 'private' ? {
    wallet: (db.prepare('SELECT id, address, label FROM wallets WHERE id = ?').get(a.wallet_id ?? '') as { id: string; address: string; label: string } | undefined) ?? null,
    stoppedAt: a.stopped_at,
  } : undefined;
  const x = vis.launchFromX && a.source === 'x' ? { authorHandle: a.x_author_handle, authorId: a.x_author_id, tweetId: a.x_tweet_id, tweetUrl: a.x_tweet_id ? `https://x.com/${a.x_author_handle ?? 'i'}/status/${a.x_tweet_id}` : null, claimed: !!a.owner_user_id } : undefined;
  // self-learning: the version it trades by now (1 = the creator's rules); history at /v1/agents/:id/learning
  const av = vis.selfLearning && comp.rules.learn ? activeVersion(a.id) : null;
  const learning = vis.selfLearning && comp.rules.learn ? {
    enabled: true, version: av?.version ?? 1, rulesHash: av?.hash ?? comp.onchain.rulesHash, rules: av?.rules ?? comp.rules, understood: av ? describeRules(av.rules) : comp.understood,
  } : undefined;
  return {
    id: a.id, status: a.status, runState: a.run_state, name: a.name, ticker: a.ticker, description: a.description, imageUrl: a.image_url,
    mode: a.mode, creatorWallet: a.creator_wallet, createdAt: a.created_at, launchedAt: a.launched_at, error: a.error,
    ...(fork ? { fork } : {}), ...(learning ? { learning } : {}), ...(priv ? { private: priv } : {}), ...(x ? { x } : {}), ...(official ? { official } : {}),
    strategy: a.strategy_text,
    understood: comp.understood, notExecutable: comp.unsupported, defaults: comp.defaults, rules: comp.rules, parser: comp.engine,
    economics: { platformFeeBps: a.platform_fee_bps, profitShareBps: a.profit_bps, feeSplit: split,
      paper: config.executionMode === 'paper' ? { highWaterMarkLamports: a.paper_hwm, profitSharedLamports: a.paper_profit_shared } : null },
    onchain: {
      cluster: config.cluster, programId: config.programId, rulesHash: comp.onchain.rulesHash, strategyHash: comp.onchain.strategyHash, rulesBytes: comp.onchain.rulesBytes,
      agent: a.agent_pda, bank: a.vault, depositAddress: a.inbox, rewardPool: a.reward, mint: a.mint,
      links: a.agent_pda ? { agent: explorerAddr(a.agent_pda), bank: explorerAddr(a.vault!), mint: a.mint ? explorerAddr(a.mint) : null,
        createTx: launch.agentSig ? explorerTx(launch.agentSig) : null, coinTx: launch.coinSig ? explorerTx(launch.coinSig) : null, feeSharingTx: launch.feeSig ? explorerTx(launch.feeSig) : null } : null,
      pumpFun: a.mint && config.cluster === 'mainnet-beta' ? `https://pump.fun/coin/${a.mint}` : null,
    },
    stats: { positions: pos.n, closedTrades: pos.closed, realizedPnlLamports: pos.realized, paperBankLamports: config.executionMode === 'paper' ? a.paper_bank : null },
    execution: config.executionMode,
  };
}

/** Reads the agent account and pump.fun fee sharing from chain and checks them against the DB. */
export async function verifyOnchain(a: AgentRow, vis: Visible = NONE) {
  if (!a.agent_pda) throw new HttpError(409, 'agent is not launched');
  const comp = JSON.parse(a.compile_json) as CompileResult;
  const c = conn();
  const [acc, inbox, vault, reward] = await Promise.all([c.getAccountInfo(new PublicKey(a.agent_pda)), c.getBalance(new PublicKey(a.inbox!)), c.getBalance(new PublicKey(a.vault!)), c.getBalance(new PublicKey(a.reward!))]);
  if (!acc) throw new HttpError(404, 'agent account not found on-chain');
  const d = cm.decodeAgent(acc.data);
  // the official $CHAINMIND trader has no fee sharing of its own (the team funds it by hand)
  const sharing = a.mint && !a.official ? await readSharingConfig(new PublicKey(a.mint)).catch(() => null) : null;
  return {
    agentAccount: a.agent_pda, owner: acc.owner.toBase58(),
    rulesOnchain: d.rules.toString('utf8'), rulesHashOnchain: d.rulesHash, rulesMatchCompiled: d.rulesHash === comp.onchain.rulesHash,
    creator: d.creator, mode: d.mode, mint: d.mint, ...(vis.forkRoyalties ? { parent: d.parent } : {}), createdSlot: d.createdSlot.toString(),
    limits: { maxTradeLamports: d.maxTradeLamports.toString(), maxTradeBps: d.maxTradeBps, profitBps: d.profitBps, platformFeeBps: d.platformFeeBps },
    counters: { highWaterMark: d.hwm.toString(), totalDeposited: d.totalIn.toString(), profitShared: d.profitShared.toString(), paidOut: d.paidOut.toString(), decisionsLogged: d.logCount.toString(), decisionLogHash: d.logHash },
    // bank = raw lamports of the vault PDA; tradable = above its rent-exempt minimum (what the agent can trade)
    balances: { bank: vault, bankTradable: Math.max(0, vault - 890_880), depositInbox: inbox, rewardPool: reward },
    feeSharing: sharing,
    immutable: 'The program has no instruction that rewrites rules; the agent bank is a PDA without a private key and has no withdraw instruction.',
  };
}
