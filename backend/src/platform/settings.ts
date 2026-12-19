// Admin-editable product settings (no redeploy). Stored as one JSON document in kv; every change
// is validated against the schema and written to the admin audit log.
import { z } from 'zod';
import type { DB } from '../db.ts';
import { kvGet, kvSet } from '../db.ts';

const bps = z.number().int().min(0).max(10_000);
const Feature = z.enum(['off', 'admin', 'on']);

export const TierSchema = z.object({
  id: z.string().min(1).max(20),
  name: z.string().min(1).max(30),
  minUsd: z.number().min(0),
  /** max agents copied at once; null = unlimited */
  copyAgents: z.number().int().min(0).nullable(),
  /** platform share of creator fees of this user's new agents */
  platformFeeBps: bps,
  /** fee on each copied trade (goes to platform token buyback) */
  copyFeeBps: bps,
  /** private agents (hidden update 3); null = unlimited */
  privateAgents: z.number().int().min(0).nullable(),
}).strict();
export type Tier = z.infer<typeof TierSchema>;

export const SettingsSchema = z.object({
  /** platform token contract address; empty = beta mode (tier set by admin, no price / swap) */
  platformTokenCa: z.string().max(64),
  fees: z.object({
    /** creator fees split for new agents: bank / mode (burn or holders) / platform (default; tiers override platform) */
    bankBps: bps, rewardBps: bps, platformBps: bps,
  }).strict(),
  /** share of agent profit above the high-water mark that goes by the coin mode */
  profitShareBps: bps,
  /** how the platform share is split */
  platformSplit: z.object({ platformTokenBurnBps: bps, dailyPrizeBps: bps }).strict(),
  periods: z.object({
    settleMinutes: z.number().int().min(5).max(1440),
    payoutMinutes: z.number().int().min(5).max(1440),
    prizeHours: z.number().int().min(1).max(168),
  }).strict(),
  holders: z.object({
    /** min share of supply (bps) to receive a payout */
    minShareBps: bps,
    /** min single payout in lamports (dust filter) */
    minPayoutLamports: z.number().int().min(0),
  }).strict(),
  leaderboard: z.object({
    minBankLamports: z.number().int().min(0),
    minTradesDay: z.number().int().min(0),
    newAgentHours: z.number().int().min(1).max(720),
  }).strict(),
  // launchFeeLamports: paid by the creator at launch to the platform executor (coin + agent accounts rent and fees)
  agents: z.object({ minStartBankLamports: z.number().int().min(0), launchFeeLamports: z.number().int().min(0).max(1_000_000_000) }).strict(),
  tiers: z.array(TierSchema).min(1).max(6),
  hiddenFeatures: z.object({ launchFromX: Feature, forkRoyalties: Feature, privateAgents: Feature, chainmindTrader: Feature, proofOfMind: Feature, hiveMemory: Feature, selfLearning: Feature }).strict(),
  /** Proof of Mind: decisions are committed onchain as one Merkle root per agent every this many minutes */
  proofOfMind: z.object({ batchMinutes: z.number().int().min(1).max(1440) }).strict(),
  /** $CHAINMIND trader: starts trading once its bank holds at least this much */
  chainmindTrader: z.object({ minBankLamports: z.number().int().min(0).max(100_000_000_000) }).strict(),
  /** Fork & royalties: share of the fork's creator fees paid to the author of the original (taken from the bank share) */
  forkRoyaltyBps: bps,
  /** Private Agents: fee on each trade, goes to the platform token buyback */
  privateAgentFeeBps: bps,
  /** Launch from X */
  xLaunch: z.object({
    projectHandle: z.string().max(16),
    /** reply with a link to the agent (X bills a post with a URL $0.20) or without ($0.01 summoned reply) */
    replyWithLink: z.boolean(),
    maxDraftsPerAuthorPerDay: z.number().int().min(0).max(100),
  }).strict(),
  ai: z.object({
    maxCallsPerHour: z.number().int().min(0).max(100_000),
    /** off = strategies are parsed by the deterministic parser and AI checks answer "unavailable" */
    enabled: z.boolean(),
    /** hard stop for AI spend per UTC day (0 = no limit) */
    dailyBudgetUsd: z.number().min(0).max(10_000),
    /** env = AI_PROVIDER from the server env (proxy by default); proxy = owner's OpenAI-compatible endpoint; anthropic = direct */
    provider: z.enum(['env', 'proxy', 'anthropic']),
    /** model overrides; empty = provider default (proxy: gpt-6.2-sol / deepseek-v4.1-flash-1214, anthropic: sonnet-5-5 / haiku-5-5) */
    parseModel: z.string().regex(/^[A-Za-z0-9._:/-]{0,80}$/),
    sensorModel: z.string().regex(/^[A-Za-z0-9._:/-]{0,80}$/),
  }).strict(),
  copytrade: z.object({ slippageBps: bps }).strict(),
  /** Network priority fees, micro-lamports per compute unit: housekeeping/payouts/launches, trades, pump-curve buys */
  network: z.object({
    priorityMicroDefault: z.number().int().min(0).max(5_000_000),
    priorityMicroTrade: z.number().int().min(0).max(5_000_000),
    priorityMicroSnipe: z.number().int().min(0).max(5_000_000),
  }).strict(),
  /** X data (twitterapi.io): one shared poll of all tracked callers; curated KOL wallets (handle -> wallets) */
  x: z.object({
    pollSeconds: z.number().int().min(15).max(3600),
    knownWallets: z.record(z.string().regex(/^[a-z0-9_]{1,15}$/), z.array(z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)).max(10)),
  }).strict(),
  alerts: z.object({
    /** treasury and other service wallets */
    lowBalanceLamports: z.number().int().min(0),
    /** gas: executor (pays tx fees + rent of agent creation, trades, payouts) */
    executorMinLamports: z.number().int().min(0),
    /** spending wallet (owner top-ups that refill the executor) */
    spendMinLamports: z.number().int().min(0),
    /** watchdog: agent loop considered dead after this many seconds without a finished tick */
    loopStaleSeconds: z.number().int().min(30).max(3600),
  }).strict(),
  /** rough cost per call for the API spend estimate in the admin monitor */
  apiCostUsd: z.record(z.string(), z.number().min(0)),
  /** Helius credits: hard daily budget (0 = Helius off; RPC then runs on free endpoints only) and the alert threshold */
  helius: z.object({ dailyCredits: z.number().int().min(0).max(10_000_000), alertPct: z.number().int().min(10).max(99) }).strict(),
}).strict().superRefine((s, ctx) => {
  if (s.fees.bankBps + s.fees.rewardBps + s.fees.platformBps !== 10_000) ctx.addIssue({ code: 'custom', path: ['fees'], message: 'bank + reward + platform must be 100%' });
  if (s.platformSplit.platformTokenBurnBps + s.platformSplit.dailyPrizeBps !== 10_000) ctx.addIssue({ code: 'custom', path: ['platformSplit'], message: 'burn + prize must be 100%' });
  const ids = new Set(s.tiers.map(t => t.id));
  if (ids.size !== s.tiers.length) ctx.addIssue({ code: 'custom', path: ['tiers'], message: 'tier ids must be unique' });
  if (s.tiers[0].minUsd !== 0) ctx.addIssue({ code: 'custom', path: ['tiers', 0, 'minUsd'], message: 'the first tier is the base tier and must start at $0' });
  for (let i = 1; i < s.tiers.length; i++) if (s.tiers[i].minUsd <= s.tiers[i - 1].minUsd) ctx.addIssue({ code: 'custom', path: ['tiers', i, 'minUsd'], message: 'tier thresholds must grow' });
  for (const t of s.tiers) if (t.platformFeeBps > 10_000 - s.fees.rewardBps) ctx.addIssue({ code: 'custom', path: ['tiers'], message: `tier ${t.id}: platform fee too high` });
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  platformTokenCa: '',
  fees: { bankBps: 5000, rewardBps: 4000, platformBps: 1000 },
  profitShareBps: 5000,
  platformSplit: { platformTokenBurnBps: 5000, dailyPrizeBps: 5000 },
  periods: { settleMinutes: 60, payoutMinutes: 60, prizeHours: 24 },
  holders: { minShareBps: 10, minPayoutLamports: 1_000_000 },
  leaderboard: { minBankLamports: 300_000_000, minTradesDay: 3, newAgentHours: 24 },
  // launch fee: measured launch cost 0.0093 SOL (agent account + PDAs + pump.fun coin + fee sharing) + fees margin
  agents: { minStartBankLamports: 100_000_000, launchFeeLamports: 12_000_000 },
  tiers: [
    { id: 'all', name: 'Everyone', minUsd: 0, copyAgents: 1, platformFeeBps: 1000, copyFeeBps: 50, privateAgents: 1 },
    { id: 'holder', name: 'Holder', minUsd: 100, copyAgents: 5, platformFeeBps: 500, copyFeeBps: 25, privateAgents: 3 },
    { id: 'pro', name: 'Pro', minUsd: 1000, copyAgents: null, platformFeeBps: 200, copyFeeBps: 0, privateAgents: null },
  ],
  hiddenFeatures: { launchFromX: 'off', forkRoyalties: 'off', privateAgents: 'off', chainmindTrader: 'off', proofOfMind: 'off', hiveMemory: 'off', selfLearning: 'off' },
  proofOfMind: { batchMinutes: 10 },
  chainmindTrader: { minBankLamports: 100_000_000 },
  forkRoyaltyBps: 1000,
  privateAgentFeeBps: 50,
  xLaunch: { projectHandle: 'usechainmindxyz', replyWithLink: false, maxDraftsPerAuthorPerDay: 3 },
  ai: { maxCallsPerHour: 600, enabled: true, dailyBudgetUsd: 5, provider: 'env', parseModel: '', sensorModel: '' },
  copytrade: { slippageBps: 1000 },
  network: { priorityMicroDefault: 1_000, priorityMicroTrade: 5_000, priorityMicroSnipe: 20_000 },
  x: { pollSeconds: 90, knownWallets: {} },
  // gas thresholds for the 1 SOL start (docs/MAINNET-SWITCH.md): executor 0.1 = ~1 day of 30 calm agents
  alerts: { lowBalanceLamports: 5_000_000, executorMinLamports: 100_000_000, spendMinLamports: 150_000_000, loopStaleSeconds: 180 },
  // twitterapi.io bills $0.15 / 1000 tweets, $0.18 / 1000 profiles (min $0.00015 per request); RugCheck is free
  apiCostUsd: { helius: 0.0001, jupiter: 0, rugcheck: 0, twitter: 0.00015 },
  // the key is shared with another product: Chainmind gets 20k credits a day (~0.6M a month), admin > Settings > helius
  helius: { dailyCredits: 20_000, alertPct: 80 },
};

let cache: { db: DB; s: Settings } | null = null;

function merge<T>(base: T, over: unknown): T {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return (over === undefined ? base : over) as T;
  const o = (over ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(base as object), ...Object.keys(o)])) out[k] = merge((base as Record<string, unknown>)[k], o[k]);
  return out as T;
}

export function getSettings(db: DB): Settings {
  if (cache && cache.db === db) return cache.s;
  const raw = kvGet(db, 'settings');
  let s = DEFAULT_SETTINGS;
  if (raw) {
    const parsed = SettingsSchema.safeParse(merge(DEFAULT_SETTINGS, JSON.parse(raw)));
    if (parsed.success) s = parsed.data;
  }
  cache = { db, s };
  return s;
}

/** Deep-merge a partial patch, validate, store, audit. Throws ZodError on invalid input. */
export function updateSettings(db: DB, patch: unknown, actor: string): Settings {
  const before = getSettings(db);
  const next = SettingsSchema.parse(merge(before, patch));
  kvSet(db, 'settings', JSON.stringify(next));
  cache = { db, s: next };
  syncOfficialVisibility(db, next);
  audit(db, actor, 'settings.update', diff(before, next));
  return next;
}

function diff(a: unknown, b: unknown, path = ''): Record<string, { from: unknown; to: unknown }> {
  if (JSON.stringify(a) === JSON.stringify(b)) return {};
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) || Array.isArray(b)) return { [path || '.']: { from: a, to: b } };
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) Object.assign(out, diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], path ? `${path}.${k}` : k));
  return out;
}

export function audit(db: DB, actor: string, action: string, details: unknown = {}) {
  db.prepare('INSERT INTO admin_audit (ts, actor, action, details_json) VALUES (?,?,?,?)').run(Date.now(), actor, action, JSON.stringify(details).slice(0, 8000));
}

/**
 * The official $CHAINMIND trader is on the public showcase (lists, feed, leaderboard) only while its
 * update is "on". In "admin" mode it stays off the lists; its page opens for an admin session only.
 */
export function syncOfficialVisibility(db: DB, s: Settings = getSettings(db)) {
  db.prepare('UPDATE agents SET hidden = ? WHERE official = 1').run(s.hiddenFeatures.chainmindTrader === 'on' ? 0 : 1);
  // self-learning agents: same rule (their page, rules and version log reveal the update)
  db.prepare('UPDATE agents SET hidden = ? WHERE learning = 1').run(s.hiddenFeatures.selfLearning === 'on' ? 0 : 1);
}

export function featureVisible(s: Settings, f: keyof Settings['hiddenFeatures'], isAdmin: boolean): boolean {
  const v = s.hiddenFeatures[f];
  return v === 'on' || (v === 'admin' && isAdmin);
}
