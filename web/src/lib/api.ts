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
    // only an expired user session logs the user out (a wrong admin password is a 401 too)
    if (r.status === 401 && !opts.admin && token && !path.startsWith('/v1/admin/') && !path.startsWith('/v1/auth/')) session.set(null);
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
/** Small amounts keep their real digits (0.00003997 SOL instead of 0.0000 SOL). */
export const fmtSolFine = (l: number | string | null | undefined) => {
  if (l == null) return '-';
  const v = Number(l) / SOL;
  return v !== 0 && Math.abs(v) < 0.001 ? `${v.toFixed(9).replace(/0+$/, '')} SOL` : `${v.toFixed(4)} SOL`;
};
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

/** Prize period key ("2026-12-16" or "2026-12-16T17h") as a readable UTC label. */
export const dayLabel = (d: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2})h)?$/.exec(d ?? '');
  if (!m) return d;
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1];
  return `${mon} ${Number(m[3])}${m[4] ? `, ${m[4]}:00 UTC` : ''}`;
};
