// Portfolio wallet picker used by Create agent, Buy, Copy, Top up and token buy (BoardUI Select).
import { Link } from "react-router-dom";
import { Select, SelectItem } from "@/components/base/select/select";
import { api } from "../lib/api";
import { fmt, short, toSol, usePoll } from "../data";

export interface WalletV { id: string; address: string; label: string; solLamports: number | null; tokens: { mint: string; uiAmount: number; amount: string; decimals: number; symbol?: string | null }[] | null }

export function useWallets(enabled: boolean) {
  return usePoll<{ wallets: WalletV[] }>(() => (enabled ? api("/v1/portfolio") : Promise.resolve({ wallets: [] })), 0, [enabled]);
}

export function WalletPick({ wallets, value, onChange, label = "Wallet", loading }: { wallets: WalletV[]; value: string; onChange: (id: string) => void; label?: string; loading?: boolean }) {
  if (!loading && !wallets.length) {
    return (
      <div>
        <div className="mb-1.5 text-[13px] font-semibold">{label}</div>
        <div className="rounded-xl bg-tile px-3 py-2.5 text-[13px] text-text-secondary">No trading wallet yet. <Link to="/portfolio" className="font-semibold text-accent-600 hover:underline">Create or import one in Portfolio</Link>, then fund it.</div>
      </div>
    );
  }
  return (
    <Select label={label} placeholder="Choose a wallet" selectedKey={value || null} onSelectionChange={(k) => onChange(k == null ? "" : String(k))} triggerClassName="w-full" popoverClassName="w-(--trigger-width)" className="w-full">
      {wallets.map((x) => (
        <SelectItem key={x.id} id={x.id} textValue={`${x.label} ${x.address}`}>
          <span className="flex w-full items-center justify-between gap-2.5">
            <span className="truncate">{x.label || "Wallet"} <span className="text-text-tertiary">{short(x.address)}</span></span>
            <span className="tnum text-text-secondary">{x.solLamports == null ? "–" : `${fmt(toSol(x.solLamports), 3)} SOL`}</span>
          </span>
        </SelectItem>
      ))}
    </Select>
  );
}
