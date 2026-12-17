// All configuration comes from the environment. Secrets never live in code or git.
import type { Source } from './strategy/catalog.ts';

const env = (k: string, d = '') => (process.env[k] ?? d).trim();

export const config = {
  port: parseInt(env('PORT', '8787')),
  host: env('HOST', '127.0.0.1'),
  dbPath: env('DB_PATH', './data/chainmind.db'),
  cluster: env('SOLANA_CLUSTER', 'devnet') as 'devnet' | 'mainnet-beta',
  heliusKey: env('HELIUS_API_KEY'),
  rpcUrl: env('RPC_URL'),
  jupiterKey: env('JUPITER_API_KEY'),
  solanaTrackerKey: env('SOLANA_TRACKER_API_KEY'),
  twitterKey: env('TWITTERAPI_IO_KEY'),
  openrouterKey: env('OPENROUTER_API_KEY'),
  /** AI provider: "proxy" = owner's OpenAI-compatible endpoint (default), "anthropic" = direct. Switchable in admin. */
  aiProvider: (env('AI_PROVIDER', 'proxy') === 'anthropic' ? 'anthropic' : 'proxy') as 'proxy' | 'anthropic',
  proxyBaseUrl: env('AI_PROXY_BASE_URL') || env('CHEAPVIBECODE_BASE_URL'),
  proxyKey: env('AI_PROXY_API_KEY') || env('CHEAPVIBECODE_API_KEY'),
  anthropicKey: env('ANTHROPIC_API_KEY'),
  aiMaxCallsPerHour: parseInt(env('AI_MAX_CALLS_PER_HOUR', '600')),
  programId: env('CHAINMIND_PROGRAM_ID', 'CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk'),
  /** path to the executor keypair (signs swaps / agent creation; cannot withdraw agent funds) */
  executorKeypath: env('EXECUTOR_KEYPAIR'),
  /** platform wallet receiving the platform share of creator fees */
  platformWallet: env('PLATFORM_WALLET'),
  /** paper = simulated fills from live quotes (no tx); live = real swaps through the program */
  executionMode: env('EXECUTION_MODE', 'paper') as 'paper' | 'live',
  tickMs: parseInt(env('AGENT_TICK_MS', '15000')),
  minBankLamports: BigInt(env('MIN_BANK_LAMPORTS', '20000000')),
  adminToken: env('ADMIN_API_TOKEN'),
};

/**
 * RPC endpoints in priority order (free first, Helius last). Helius quota ran out on 2026-12-17 because
 * every call went to it; now it only serves what the free endpoints refuse, within a daily budget.
 *   RPC_URL         first endpoint (default https://api.<cluster>.solana.com)
 *   RPC_FALLBACKS   comma list after it (default on mainnet: https://solana-rpc.publicnode.com)
 *   Helius          always last when HELIUS_API_KEY is set (RPC_HELIUS_FALLBACK=0 removes it)
 */
export function rpcUrls(cluster: 'devnet' | 'mainnet-beta' = config.cluster): string[] {
  const main = cluster === config.cluster && config.rpcUrl ? config.rpcUrl : `https://api.${cluster}.solana.com`;
  const fb = cluster === config.cluster && process.env.RPC_FALLBACKS !== undefined
    ? env('RPC_FALLBACKS').split(',').map(s => s.trim()).filter(Boolean)
    : cluster === 'mainnet-beta' ? ['https://solana-rpc.publicnode.com'] : [];
  const helius = config.heliusKey && env('RPC_HELIUS_FALLBACK', '1') !== '0'
    ? [`https://${cluster === 'mainnet-beta' ? 'mainnet' : 'devnet'}.helius-rpc.com/?api-key=${config.heliusKey}`] : [];
  return [main, ...fb, ...helius];
}
export function rpcUrl(): string { return rpcUrls()[0]; }
/** Market data always comes from mainnet (devnet has no real market). */
export function mainnetRpcUrl(): string { return rpcUrls('mainnet-beta')[0]; }

/** Which data sources are usable right now (keys present). */
export function availableSources(over?: Partial<Record<Source, boolean>>): Record<Source, boolean> {
  return {
    jupiter: !!config.jupiterKey,
    helius: !!config.heliusKey,
    solana_tracker: !!config.solanaTrackerKey,
    twitter: !!config.twitterKey,
    ai: !!(config.anthropicKey || (config.proxyKey && config.proxyBaseUrl)),
    ...over,
  };
}
