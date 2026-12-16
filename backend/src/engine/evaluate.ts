// Pure rule evaluation. Decisions depend ONLY on numeric metrics and the frozen rules.
// Token names, descriptions and tweets never reach this code path.
import { METRICS, isStable } from '../strategy/catalog.ts';
import type { Rules, Filter } from '../strategy/rules.ts';
import type { TokenSnapshot } from '../data/types.ts';

export interface EntryVerdict { pass: boolean; reason: string; checks: { metric: string; value: number | null; ok: boolean }[] }

export function neededMetrics(r: Rules): Set<string> {
  return new Set(r.filters.map(f => f.metric));
}

function cmp(f: Filter, v: number): boolean {
  switch (f.op) {
    case 'lt': return v < f.value;
    case 'lte': return v <= f.value;
    case 'gt': return v > f.value;
    case 'gte': return v >= f.value;
    case 'eq': return v === f.value;
  }
}

const show = (m: string, v: number) => {
  const u = METRICS[m]?.unit;
  if (u === 'bool') return v ? 'yes' : 'no';
  if (u === '%') return `${Math.round(v * 100) / 100}%`;
  if (u === 'usd') return `$${Math.round(v).toLocaleString('en-US')}`;
  if (u === 'min') return `${Math.round(v)} min`;
  if (u === 'days') return `${Math.round(v)} days`;
  return String(Math.round(v * 100) / 100);
};
const OPS = { lt: '<', lte: '≤', gt: '>', gte: '≥', eq: '=' } as const;

export function evaluateEntry(r: Rules, s: TokenSnapshot): EntryVerdict {
  const checks: EntryVerdict['checks'] = [];
  if (isStable(s.mint, s.symbol)) return { pass: false, reason: 'Stablecoin: never traded', checks };
  if (s.missing['*']) return { pass: false, reason: `No data: ${s.missing['*']}`, checks };
  for (const f of r.filters) {
    const v = s.metrics[f.metric];
    if (v == null || !isFinite(v)) {
      checks.push({ metric: f.metric, value: null, ok: false });
      return { pass: false, reason: `No data for ${METRICS[f.metric].label.toLowerCase()}${s.missing[f.metric] ? ` (${s.missing[f.metric]})` : ''}`, checks };
    }
    const ok = cmp(f, v);
    checks.push({ metric: f.metric, value: v, ok });
    if (!ok) return { pass: false, reason: `${METRICS[f.metric].label} ${show(f.metric, v)}, rule needs ${OPS[f.op]} ${show(f.metric, f.value)}`, checks };
  }
  return { pass: true, reason: r.filters.length ? `All ${r.filters.length} rules passed` : 'No filters: universe match', checks };
}

export interface PositionLike { entryPriceUsd: number; peakPriceUsd: number; openedAt: number }
export function exitReason(r: Rules, p: PositionLike, priceUsd: number, now = Date.now()): string | null {
  if (!(priceUsd > 0) || !(p.entryPriceUsd > 0)) {
    if (r.exit.maxHoldMin && now - p.openedAt >= r.exit.maxHoldMin * 60_000) return `Max hold ${r.exit.maxHoldMin} min reached`;
    return null;
  }
  const chg = (priceUsd / p.entryPriceUsd - 1) * 100;
  if (r.exit.takeProfitPct && chg >= r.exit.takeProfitPct) return `Take profit: +${chg.toFixed(1)}% (rule +${r.exit.takeProfitPct}%)`;
  if (r.exit.stopLossPct && chg <= -r.exit.stopLossPct) return `Stop loss: ${chg.toFixed(1)}% (rule -${r.exit.stopLossPct}%)`;
  if (r.exit.trailingStopPct && p.peakPriceUsd > 0) {
    const dd = (1 - priceUsd / p.peakPriceUsd) * 100;
    if (dd >= r.exit.trailingStopPct) return `Trailing stop: -${dd.toFixed(1)}% from peak (rule ${r.exit.trailingStopPct}%)`;
  }
  if (r.exit.maxHoldMin && now - p.openedAt >= r.exit.maxHoldMin * 60_000) return `Max hold ${r.exit.maxHoldMin} min reached`;
  return null;
}

export function sizeLamports(r: Rules, bankLamports: bigint): bigint {
  const want = r.sizing.type === 'fixed_sol'
    ? BigInt(Math.floor(r.sizing.sol * 1e9))
    : (bankLamports * BigInt(Math.round(r.sizing.pct * 100))) / 10_000n;
  return want > bankLamports ? bankLamports : want;
}
