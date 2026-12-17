// Privy bridge (loaded only when the backend reports PRIVY_APP_ID): Solana wallets only
// (Phantom, Solflare, Backpack), X linked in the same modal, no email, no embedded wallets.
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { PrivyProvider, usePrivy, useIdentityToken, useLinkAccount } from '@privy-io/react-auth';
import { toSolanaWalletConnectors } from '@privy-io/react-auth/solana';
import { api } from './api';

interface Props {
  appId: string; children: ReactNode;
  onReady: (h: { login: () => void; logout: () => void; linkX: () => void }) => void;
  onSession: (token: string) => Promise<void>;
  onError: (e: string) => void;
}

function Inner({ onReady, onSession, onError, children }: Omit<Props, 'appId'>) {
  const { ready, authenticated, login, logout, getAccessToken, user } = usePrivy();
  const { identityToken } = useIdentityToken();
  const { linkTwitter } = useLinkAccount({ onSuccess: () => { last.current = null; void exchange(); } });
  const last = useRef<string | null>(null);
  // identity token when the dashboard issues it; otherwise the access token (the API looks the user up with the app secret)
  async function exchange() {
    try {
      const accessToken = identityToken ? null : await getAccessToken();
      if (!identityToken && !accessToken) return;
      const body = identityToken ? { idToken: identityToken } : { accessToken };
      const r = await api<{ token: string }>('/v1/auth/privy', { body }); await onSession(r.token);
    } catch (e) { onError((e as Error).message); }
  }
  // Privy hook functions are not referentially stable: hand stable wrappers to the parent once (else an update loop)
  const fns = useRef({ login, logout, linkTwitter });
  fns.current = { login, logout, linkTwitter };
  const announced = useRef(false);
  useEffect(() => {
    if (!ready || announced.current) return;
    announced.current = true;
    onReady({ login: () => fns.current.login(), logout: () => void fns.current.logout(), linkX: () => fns.current.linkTwitter() });
  }, [ready, onReady]);
  useEffect(() => {
    const key = `${user?.id ?? ''}|${identityToken ?? ''}|${user?.linkedAccounts?.length ?? 0}`;
    if (ready && authenticated && user && last.current !== key) { last.current = key; void exchange(); }
  }, [ready, authenticated, identityToken, user]);
  return <>{children}</>;
}

export default function PrivyBridge({ appId, children, ...rest }: Props) {
  return (
    <PrivyProvider appId={appId} config={{
      loginMethods: ['wallet', 'twitter'],
      appearance: { walletChainType: 'solana-only', walletList: ['phantom', 'solflare', 'backpack'], showWalletLoginFirst: true },
      embeddedWallets: { solana: { createOnLogin: 'off' }, ethereum: { createOnLogin: 'off' } },
      externalWallets: { solana: { connectors: toSolanaWalletConnectors() } },
    }}>
      <Inner {...rest}>{children}</Inner>
    </PrivyProvider>
  );
}
