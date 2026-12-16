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
  const { ready, authenticated, login, logout } = usePrivy();
  const { identityToken } = useIdentityToken();
  const { linkTwitter } = useLinkAccount({ onSuccess: () => { if (identityToken) void exchange(identityToken); } });
  const last = useRef<string | null>(null);
  async function exchange(t: string) {
    try { const r = await api<{ token: string }>('/v1/auth/privy', { body: { idToken: t } }); await onSession(r.token); }
    catch (e) { onError((e as Error).message); }
  }
  useEffect(() => { if (ready) onReady({ login, logout: () => void logout(), linkX: linkTwitter }); }, [ready, login, logout, linkTwitter, onReady]);
  useEffect(() => {
    if (ready && authenticated && identityToken && last.current !== identityToken) { last.current = identityToken; void exchange(identityToken); }
  }, [ready, authenticated, identityToken]);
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
