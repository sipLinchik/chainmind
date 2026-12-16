// Thin client over the documented internal API (/docs on the API host).
const TOKEN_KEY = 'cm_session';
const ADMIN_KEY = 'cm_admin';

export const session = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (t: string | null) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY)),
  admin: () => sessionStorage.getItem(ADMIN_KEY),
  setAdmin: (t: string | null) => (t ? sessionStorage.setItem(ADMIN_KEY, t) : sessionStorage.removeItem(ADMIN_KEY)),
};

export class ApiError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; admin?: boolean } = {}): Promise<T> {
  const token = opts.admin ? session.admin() : session.get();
  // an admin session in this tab also unlocks hidden updates set to "visible to admin only"
  const adm = !opts.admin ? session.admin() : null;
  const r = await fetch(path, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(adm ? { 'x-admin-token': adm } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let j: any = null;
  try { j = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!r.ok) {
    if (r.status === 401 && !opts.admin && token) session.set(null);
    throw new ApiError(r.status, j?.error ?? `request failed (${r.status})`);
  }
  return j as T;
}

let cluster = 'devnet';
export const setCluster = (c: string) => { cluster = c; };
export const txUrl = (sig: string) => `https://solscan.io/tx/${sig}${cluster === 'devnet' ? '?cluster=devnet' : ''}`;
export const addrUrl = (a: string) => `https://solscan.io/account/${a}${cluster === 'devnet' ? '?cluster=devnet' : ''}`;
export const SOL = 1_000_000_000;
export const fmtSol = (l: number | string | null | undefined, d = 4) => (l == null ? '-' : `${(Number(l) / SOL).toFixed(d)} SOL`);
export const toLamports = (sol: string | number) => Math.round(Number(sol) * SOL);
export const short = (a?: string | null, n = 4) => (a ? `${a.slice(0, n)}..${a.slice(-n)}` : '-');
export const ago = (ts: number) => {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
export const pct = (n: number | null | undefined) => (n == null ? '-' : `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`);
