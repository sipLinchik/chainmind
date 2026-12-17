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

export function rpcUrl(): string {
  if (config.rpcUrl) return config.rpcUrl;
  const host = config.cluster === 'mainnet-beta' ? 'mainnet' : 'devnet';
  return config.heliusKey ? `https://${host}.helius-rpc.com/?api-key=${config.heliusKey}` : `https://api.${config.cluster}.solana.com`;
}
/** Market data always comes from mainnet (devnet has no real market). */
export function mainnetRpcUrl(): string {
  return config.heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${config.heliusKey}` : 'https://api.mainnet-beta.solana.com';
}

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
