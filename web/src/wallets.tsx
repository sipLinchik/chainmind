// Portfolio wallet picker used by Create agent, Buy, Copy and token swap.
import { Link } from 'react-router-dom';
import { api, fmtSol, short } from './api';
import { usePoll } from './ui';

export interface WalletV { id: string; address: string; label: string; solLamports: number | null; tokens: { mint: string; uiAmount: number; amount: string; decimals: number; symbol?: string | null }[] | null }

export function useWallets(enabled: boolean) {
  return usePoll<{ wallets: WalletV[] }>(() => (enabled ? api('/v1/portfolio') : Promise.resolve({ wallets: [] })), 0, [enabled]);
}

export function WalletSelect({ wallets, value, onChange }: { wallets: WalletV[]; value: string; onChange: (id: string) => void }) {
  if (!wallets.length) return <div className="muted">No trading wallet yet. <Link to="/portfolio">Create or import one in Portfolio</Link>, then fund it.</div>;
  return (
    <select value={value} onChange={e => onChange(e.target.value)}>
      <option value="">Choose a wallet</option>
      {wallets.map(w => <option key={w.id} value={w.id}>{w.label} · {short(w.address)} · {fmtSol(w.solLamports, 3)}</option>)}
    </select>
  );
}
