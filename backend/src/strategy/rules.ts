// Executable rules: the ONLY thing an agent acts on. Strict schema: unknown keys are rejected,
// numbers are bounded, there is no field that can carry an address or a free-form command.
import { z } from 'zod';
import { METRICS, SENSORS, UNIVERSES } from './catalog.ts';

export const OPS = ['lt', 'lte', 'gt', 'gte', 'eq'] as const;
export type Op = typeof OPS[number];

const metricId = z.string().refine(m => m in METRICS, { message: 'unknown metric' });
const sensorId = z.string().refine(s => s in SENSORS, { message: 'unknown sensor' });
const handle = z.string().regex(/^[A-Za-z0-9_]{1,15}$/, 'X handle');

export const FilterSchema = z.object({
  metric: metricId,
  op: z.enum(OPS),
  value: z.number().finite().min(-1e12).max(1e12),
}).strict();
export type Filter = z.infer<typeof FilterSchema>;

export const SensorSchema = z.object({
  id: sensorId,
  // only for narrative_match; short topic, treated as untrusted data in the sensor prompt
  topic: z.string().max(80).regex(/^[\p{L}\p{N} .,'&+-]*$/u).optional(),
}).strict();
export type Sensor = z.infer<typeof SensorSchema>;

const num = z.number().finite().min(0).max(1e12);
const Pair = z.tuple([num, num]).refine(r => r[0] <= r[1], { message: 'min > max' });
/**
 * Self-learning (hidden update): what the agent may tune in itself and the corridor of each number.
 * Written onchain with the rules at launch (compact, the create transaction carries the whole rules JSON),
 * so the corridors can never be widened:
 *   every = [closed trades per review, hours per review, min trades for a timed review]
 *   f     = [[metric, op, min, max], ...] entry limits it may move
 *   tp/sl = [min, max] take profit / stop loss %, size = [min, max] in the unit of sizing (SOL or % of bank)
 */
export const LearnSchema = z.object({
  v: z.literal(1),
  every: z.tuple([z.number().int().min(3).max(200), z.number().int().min(1).max(168), z.number().int().min(3).max(200)]),
  f: z.array(z.tuple([metricId, z.enum(OPS), num, num])).max(8),
  tp: Pair.nullable(),
  sl: Pair.nullable(),
  size: Pair,
}).strict();
export type LearnCompact = z.infer<typeof LearnSchema>;
/** Readable form of the learn block (what the code works with). */
export interface Learn {
  everyTrades: number; everyHours: number; minSample: number;
  filters: { metric: string; op: Op; min: number; max: number }[];
  takeProfitPct: { min: number; max: number } | null; stopLossPct: { min: number; max: number } | null; size: { min: number; max: number };
}
const rng = (p: [number, number] | null) => (p ? { min: p[0], max: p[1] } : null);
export function learnOf(r: { learn?: LearnCompact }): Learn | null {
  const l = r.learn;
  if (!l) return null;
  return { everyTrades: l.every[0], everyHours: l.every[1], minSample: l.every[2], filters: l.f.map(([metric, op, min, max]) => ({ metric, op, min, max })),
    takeProfitPct: rng(l.tp), stopLossPct: rng(l.sl), size: rng(l.size)! };
}
export function compactLearn(l: Learn): LearnCompact {
  const p = (x: { min: number; max: number } | null): [number, number] | null => (x ? [x.min, x.max] : null);
  return { v: 1, every: [l.everyTrades, l.everyHours, l.minSample], f: l.filters.map(f => [f.metric, f.op, f.min, f.max] as [string, Op, number, number]), tp: p(l.takeProfitPct), sl: p(l.stopLossPct), size: p(l.size)! };
}

export const RulesSchema = z.object({
  v: z.literal(1),
  universe: z.enum(Object.keys(UNIVERSES) as [keyof typeof UNIVERSES, ...(keyof typeof UNIVERSES)[]]),
  callers: z.array(handle).max(20).default([]),
  filters: z.array(FilterSchema).max(24).default([]),
  sensors: z.array(SensorSchema).max(4).default([]),
  sizing: z.discriminatedUnion('type', [
    z.object({ type: z.literal('fixed_sol'), sol: z.number().positive().max(10_000) }).strict(),
    z.object({ type: z.literal('pct_bank'), pct: z.number().positive().max(100) }).strict(),
  ]),
  exit: z.object({
    takeProfitPct: z.number().positive().max(100_000).nullable().default(null),
    stopLossPct: z.number().positive().max(100).nullable().default(null),
    trailingStopPct: z.number().positive().max(100).nullable().default(null),
    maxHoldMin: z.number().positive().max(60 * 24 * 30).nullable().default(null),
  }).strict(),
  limits: z.object({
    maxOpenPositions: z.number().int().min(1).max(100),
    maxTradesPerHour: z.number().int().min(1).max(1000).nullable().default(null),
    slippageBps: z.number().int().min(10).max(5000).default(500),
  }).strict(),
  // absent = the agent never changes (every agent launched before the self-learning update)
  learn: LearnSchema.optional(),
}).strict();
export type Rules = z.infer<typeof RulesSchema>;

export function validateRules(x: unknown): Rules {
  return RulesSchema.parse(x);
}

/** Deterministic, compact JSON (sorted keys) written on-chain. Same rules => same bytes => same hash. */
export function canonicalRules(r: Rules): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map(k => [k, sort((v as Record<string, unknown>)[k])]));
    return v;
  };
  return JSON.stringify(sort(r));
}

export const TRADE_RENT_ALLOWANCE = 10_000_000n;
/** On-chain guard values derived from the rules (enforced by the program on every buy). */
export function onchainLimits(r: Rules): { maxTradeLamports: bigint; maxTradeBps: number } {
  if (r.sizing.type === 'fixed_sol') {
    // the program allows the declared size +5% (DEX fees, slippage) + 0.01 SOL (rent of DEX per-user accounts)
    return { maxTradeLamports: BigInt(Math.ceil(r.sizing.sol * 1.05 * 1e9)) + TRADE_RENT_ALLOWANCE, maxTradeBps: 0 };
  }
  return { maxTradeLamports: 0n, maxTradeBps: Math.min(10_000, Math.ceil(r.sizing.pct * 100 * 1.05)) };
}

const OP_TXT: Record<Op, string> = { lt: '<', lte: '≤', gt: '>', gte: '≥', eq: '=' };
function fmt(metric: string, v: number): string {
  const m = METRICS[metric];
  if (!m) return String(v);
  if (m.unit === 'bool') return v ? 'yes' : 'no';
  if (m.unit === '%') return `${v}%`;
  if (m.unit === 'usd') return `$${v.toLocaleString('en-US')}`;
  if (m.unit === 'min') return `${v} min`;
  if (m.unit === 'days') return `${v} days`;
  return String(v);
}

/** "How we understood it": human lines for the creator to review before launch. */
export function describeRules(r: Rules): string[] {
  const out: string[] = [];
  out.push(`Trade: ${UNIVERSES[r.universe]}`);
  if (r.callers.length) out.push(`Tracked X accounts: ${r.callers.map(c => '@' + c).join(', ')}`);
  for (const f of r.filters) {
    const m = METRICS[f.metric];
    if (m.unit === 'bool') out.push(`Only if ${m.label.toLowerCase()}: ${f.value ? 'yes' : 'no'}`);
    else out.push(`Only if ${m.label.toLowerCase()} ${OP_TXT[f.op]} ${fmt(f.metric, f.value)}`);
  }
  for (const s of r.sensors) out.push(`AI check (can only block a trade): ${SENSORS[s.id].label}${s.topic ? ` "${s.topic}"` : ''}`);
  out.push(r.sizing.type === 'fixed_sol' ? `Size: ${r.sizing.sol} SOL per trade` : `Size: ${r.sizing.pct}% of the bank per trade`);
  if (r.exit.takeProfitPct) out.push(`Take profit at +${r.exit.takeProfitPct}%`);
  if (r.exit.stopLossPct) out.push(`Stop loss at -${r.exit.stopLossPct}%`);
  if (r.exit.trailingStopPct) out.push(`Trailing stop ${r.exit.trailingStopPct}%`);
  if (r.exit.maxHoldMin) out.push(`Sell after ${r.exit.maxHoldMin} min at most`);
  out.push(`Max open positions: ${r.limits.maxOpenPositions}`);
  if (r.limits.maxTradesPerHour) out.push(`Max ${r.limits.maxTradesPerHour} trades per hour`);
  out.push(`Max slippage ${r.limits.slippageBps / 100}%`);
  return [...out, ...describeLearn(r)];
}

/** Human lines of the self-learning block (empty when the agent does not learn). */
export function describeLearn(r: Rules): string[] {
  const l = learnOf(r);
  if (!l) return [];
  const unit = r.sizing.type === 'fixed_sol' ? ' SOL' : '% of the bank';
  const out = [`Self-learning: tunes itself after every ${l.everyTrades} closed trades (or every ${l.everyHours} h with at least ${l.minSample} new trades), only inside these ranges`];
  for (const f of l.filters) out.push(`Learns the ${METRICS[f.metric]?.label.toLowerCase() ?? f.metric} limit between ${fmt(f.metric, f.min)} and ${fmt(f.metric, f.max)}`);
  if (l.takeProfitPct) out.push(`Learns take profit between +${l.takeProfitPct.min}% and +${l.takeProfitPct.max}%`);
  if (l.stopLossPct) out.push(`Learns stop loss between -${l.stopLossPct.min}% and -${l.stopLossPct.max}% (never looser than yours)`);
  out.push(`Learns size between ${l.size.min} and ${l.size.max}${unit} (never above yours)`);
  out.push('Never changed by the agent or anyone: max size, max stop, open positions, trades per hour, slippage, mode, profit share, withdrawals');
  return out;
}
