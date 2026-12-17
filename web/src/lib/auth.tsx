// Login: Privy (Solana wallets only + X) when the backend reports a Privy app id; until then
// Sign-In With Solana straight from Phantom / Solflare / Backpack. Same session API either way.
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import bs58 from 'bs58';
import { api, session } from './api';

export interface Me { id: string; wallet: string; xHandle: string | null; tier: any; activeCopies: number; walletCount: number }
interface AuthCtx {
  me: Me | null; loading: boolean; mode: 'privy' | 'siws' | null;
  login: () => Promise<void>; logout: () => void; refresh: () => Promise<void>; linkX?: () => void;
  error: string | null;
}
const Ctx = createContext<AuthCtx>({ me: null, loading: true, mode: null, login: async () => {}, logout: () => {}, refresh: async () => {}, error: null });
export const useAuth = () => useContext(Ctx);

type Provider = { connect: () => Promise<{ publicKey: { toString(): string } } | void>; publicKey?: { toString(): string }; signMessage: (m: Uint8Array, enc?: string) => Promise<{ signature: Uint8Array } | Uint8Array> };
function walletProviders(): { name: string; p: Provider }[] {
  const w = window as any;
  const out: { name: string; p: Provider }[] = [];
  if (w.phantom?.solana) out.push({ name: 'Phantom', p: w.phantom.solana });
  if (w.solflare) out.push({ name: 'Solflare', p: w.solflare });
  if (w.backpack?.solana ?? w.backpack) out.push({ name: 'Backpack', p: w.backpack?.solana ?? w.backpack });
  if (!out.length && w.solana) out.push({ name: 'Wallet', p: w.solana });
  return out;
}

export async function siwsLogin(p: Provider): Promise<string> {
  const res = await p.connect();
  const pk = (res && 'publicKey' in res ? res.publicKey : p.publicKey)?.toString();
  if (!pk) throw new Error('wallet did not connect');
  const { message } = await api<{ message: string }>('/v1/auth/nonce', { body: { wallet: pk } });
  const signed = await p.signMessage(new TextEncoder().encode(message), 'utf8');
  const sig = signed instanceof Uint8Array ? signed : signed.signature;
  const r = await api<{ token: string }>('/v1/auth/siws', { body: { wallet: pk, message, signature: bs58.encode(sig) } });
  return r.token;
}

const PrivyBridge = lazy(() => import('./privy'));

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [cfg, setCfg] = useState<{ mode: 'privy' | 'siws'; privyAppId: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [privyLogin, setPrivyLogin] = useState<{ login: () => void; logout: () => void; linkX: () => void } | null>(null);

  const refresh = useCallback(async () => {
    if (!session.get()) { setMe(null); setLoading(false); return; }
    try { setMe(await api<Me>('/v1/me')); } catch { setMe(null); }
    setLoading(false);
  }, []);
  useEffect(() => { void api('/v1/auth/config').then(setCfg).catch(() => setCfg({ mode: 'siws', privyAppId: null })); void refresh(); }, [refresh]);

  const login = useCallback(async () => {
    setError(null);
    if (cfg?.mode === 'privy') { privyLogin?.login(); return; }
    const ps = walletProviders();
    if (!ps.length) { setError('Install Phantom, Solflare or Backpack to sign in.'); return; }
    try {
      const token = await siwsLogin(ps[0].p);
      session.set(token);
      await refresh();
    } catch (e) { setError((e as Error).message); }
  }, [cfg, privyLogin, refresh]);

  const logout = useCallback(() => { session.set(null); setMe(null); privyLogin?.logout(); }, [privyLogin]);

  const value: AuthCtx = { me, loading, mode: cfg?.mode ?? null, login, logout, refresh, error, linkX: privyLogin?.linkX };
  return (
    <Ctx.Provider value={value}>
      {cfg?.mode === 'privy' && cfg.privyAppId ? (
        <Suspense fallback={children}>
          <PrivyBridge appId={cfg.privyAppId} onReady={setPrivyLogin} onSession={async t => { session.set(t); await refresh(); }} onError={setError}>{children}</PrivyBridge>
        </Suspense>
      ) : children}
    </Ctx.Provider>
  );
}
