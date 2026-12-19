// /v1/platform once per tab: X link, cluster, features (hidden updates), economics, verification links.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, setCluster } from "./api";
import { GITHUB_URL, PROGRAM_ID, VERIFIED_URL, X_URL_FALLBACK } from "../data";

export interface Platform {
  xUrl: string | null; cluster: string; execution: string; auth: string; admin: boolean;
  features: { launchFromX?: boolean; forkRoyalties?: boolean; privateAgents?: boolean; chainmindTrader?: boolean; proofOfMind?: boolean; hiveMemory?: boolean; selfLearning?: boolean };
  /** hidden update "$CHAINMIND trader": the official agent (only while visible) */
  chainmindTrader?: { id: string | null; name: string; ticker: string; depositAddress: string; bank: string; agentAccount: string; ca: string; minBankLamports?: number } | null;
  economics: {
    fees: { bankBps: number; rewardBps: number; platformBps: number }; profitShareBps: number;
    platformSplit: { platformTokenBurnBps: number; dailyPrizeBps: number }; periods: { prizeHours: number };
    minStartBankLamports: number; launchFeeLamports: number; forkRoyaltyBps?: number;
    leaderboard: { minBankLamports: number; minTradesDay: number; newAgentHours: number };
  };
  verification: { programId: string; githubUrl: string; verifiedBuildUrl: string; buildHash: string; commit: string };
  /** platform token: CA empty = beta, no Buy button (deploy/launch.sh go / pause) */
  token?: { ca: string | null; buyUrl: string | null };
}

const Ctx = createContext<{ p: Platform | null; reload: () => void }>({ p: null, reload: () => {} });

export function PlatformProvider({ children }: { children: ReactNode }) {
  const [p, setP] = useState<Platform | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    void api<Platform>("/v1/platform").then((d) => { if (d?.cluster) setCluster(d.cluster); setP(d); }).catch(() => {});
  }, [n]);
  return <Ctx.Provider value={{ p, reload: () => setN((x) => x + 1) }}>{children}</Ctx.Provider>;
}

export const usePlatform = () => useContext(Ctx).p;
export const useReloadPlatform = () => useContext(Ctx).reload;
export function useLinks() {
  const p = usePlatform();
  return {
    xUrl: p?.xUrl || X_URL_FALLBACK,
    github: p?.verification?.githubUrl || GITHUB_URL,
    programId: p?.verification?.programId || PROGRAM_ID,
    verified: p?.verification?.verifiedBuildUrl || VERIFIED_URL,
    buyUrl: p?.token?.buyUrl || null,
    programUrl: `https://solscan.io/account/${p?.verification?.programId || PROGRAM_ID}${p?.cluster === "devnet" ? "?cluster=devnet" : ""}`,
  };
}
