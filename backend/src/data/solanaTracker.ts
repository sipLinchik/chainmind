// Solana Tracker adapter (bundlers / snipers / insiders). Without SOLANA_TRACKER_API_KEY it
// returns an honest "no data" and the strategy compiler replaces these blocks before launch.
import { config } from '../config.ts';

export interface RiskData { bundle_pct: number | null; sniper_pct: number | null; insider_pct: number | null; dev_hold_pct: number | null }

export const solanaTracker = {
  available: () => !!config.solanaTrackerKey,
  async risk(mint: string): Promise<RiskData | { noData: string }> {
    if (!config.solanaTrackerKey) return { noData: 'Solana Tracker key not configured' };
    const r = await fetch(`https://data.solanatracker.io/tokens/${mint}`, { headers: { 'x-api-key': config.solanaTrackerKey }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return { noData: `Solana Tracker HTTP ${r.status}` };
    const j = await r.json() as { risk?: { bundlers?: { totalPercentage?: number }; snipers?: { totalPercentage?: number }; insiders?: { totalPercentage?: number }; dev?: { percentage?: number } } };
    const pct = (x?: number) => (typeof x === 'number' && isFinite(x) ? Math.round(x * 100) / 100 : null);
    return {
      bundle_pct: pct(j.risk?.bundlers?.totalPercentage), sniper_pct: pct(j.risk?.snipers?.totalPercentage),
      insider_pct: pct(j.risk?.insiders?.totalPercentage), dev_hold_pct: pct(j.risk?.dev?.percentage),
    };
  },
};
