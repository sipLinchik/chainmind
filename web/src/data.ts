// Live data helpers for the dashboard (design/dashboard-v1 ported onto the real /v1 API).
// Every number on screen comes from the API; nothing here is demo data.
import { useEffect, useRef, useState } from "react";
import type { AvatarConfig } from "@/components/application/agent-avatar/model";
import { FOLD_CONFIG, FOLD_SHAPES } from "@/components/application/agent-avatar/model";

export const X_URL_FALLBACK = "https://x.com/usechainmindxyz";
export const DOCS_URL = "https://usechainmind.xyz/docs";
export const API_DOCS_URL = "https://api.usechainmind.xyz/docs";
export const GITHUB_URL = "https://github.com/sipLinchik/chainmind";
export const PROGRAM_ID = "CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk";
export const VERIFIED_URL = `https://verify.osec.io/status/${PROGRAM_ID}`;
export const VERIFICATION_DOCS = "https://usechainmind.xyz/docs/verification";

/** Local icons for well-known tokens; any other token gets a lettered disc. */
export const TOKENS: Record<string, { icon: string }> = {
  SOL: { icon: "/tok/sol.webp" }, WSOL: { icon: "/tok/sol.webp" }, BONK: { icon: "/tok/bonk.webp" }, WIF: { icon: "/tok/wif.webp" },
  POPCAT: { icon: "/tok/popcat.webp" }, MEW: { icon: "/tok/mew.webp" }, BOME: { icon: "/tok/bome.webp" }, MOODENG: { icon: "/tok/moodeng.webp" },
  PNUT: { icon: "/tok/pnut.webp" }, JUP: { icon: "/tok/jup.webp" },
};

const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
export const hueOf = (s: string) => 232 + (hash(s) % 80);

/** Deterministic BoardUI AgentAvatar for an agent id (same agent = same face everywhere). */
export function avatarFor(id: string): AvatarConfig {
  const h = hash(id || "x");
  const eyes = ["focused", "curious", "calm", "happy", "excited", "skeptical"] as const;
  return { ...FOLD_CONFIG, hue: 232 + (h % 80), seed: h % 97, saturation: 72, lookAt: "wander", foldShape: FOLD_SHAPES[h % FOLD_SHAPES.length], eyes: eyes[(h >> 8) % eyes.length] } as AvatarConfig;
}

export type AgentLite = { id: string; name: string; ticker?: string; imageUrl?: string | null };

export const SOL = 1_000_000_000;
export const toSol = (l: number | string | null | undefined) => (l == null ? 0 : Number(l) / SOL);
export const fmt = (n: number, d = 2) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
/** SOL from lamports, small amounts keep real digits. */
export const solL = (l: number | string | null | undefined, d = 2) => {
  if (l == null) return "–";
  const v = Number(l) / SOL;
  // two significant digits (0.0078 SOL, not 0.007826425 SOL)
  if (v !== 0 && Math.abs(v) < 10 ** -d) return `${v.toFixed(Math.min(9, Math.ceil(-Math.log10(Math.abs(v))) + 1)).replace(/0+$/, "")} SOL`;
  return `${fmt(v, d)} SOL`;
};
export const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
export const short = (a?: string | null, n = 4) => (a ? `${a.slice(0, n)}..${a.slice(-n)}` : "–");
export const agoShort = (ts?: number | null) => {
  if (!ts) return "–";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};
/** % change vs the previous period; undefined when there is nothing to compare with (chip hidden). */
export const deltaOf = (now: number, prev: number) => (prev > 0 ? ((now - prev) / prev) * 100 : undefined);

/** Prize period key ("2026-12-16" or "2026-12-16T17h") as a readable UTC label. */
export const dayLabel = (d: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2})h)?$/.exec(d ?? "");
  if (!m) return d;
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1];
  return `${mon} ${Number(m[3])}${m[4] ? `, ${m[4]}:00 UTC` : ""}`;
};

export function usePoll<T = any>(fn: () => Promise<T>, ms: number, deps: unknown[] = []): { data: T | null; error: string | null; reload: () => void; loading: boolean } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn); fnRef.current = fn;
  useEffect(() => {
    let alive = true;
    const run = () => fnRef.current().then((d) => { if (alive) { setData(d); setError(null); setLoading(false); } }).catch((e) => { if (alive) { setError((e as Error).message); setLoading(false); } });
    void run();
    const t = ms > 0 ? setInterval(() => { if (!document.hidden) void run(); }, ms) : null;
    return () => { alive = false; if (t) clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { data, error, loading, reload: () => setN((x) => x + 1) };
}

export function useCountdown(to: number | null | undefined) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  if (!to) return "--:--:--";
  const s = Math.max(0, Math.floor((to - Date.now()) / 1000));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}
