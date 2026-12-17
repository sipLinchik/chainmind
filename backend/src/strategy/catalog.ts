// Catalog of everything a strategy can be built from. Each block declares which data source
// provides it, so "what cannot be executed" is known before launch.

export type Source = 'jupiter' | 'helius' | 'solana_tracker' | 'twitter' | 'ai';

export interface MetricDef {
  id: string;
  label: string;          // human label (EN, product language)
  unit: '%' | 'usd' | 'count' | 'min' | 'days' | 'bool' | 'score';
  sources: Source[];      // any one of them is enough
  scope: 'token' | 'x';
  /** If no source is available, the closest block we can run instead (or null = dropped). */
  fallback?: string | null;
}

export const METRICS: Record<string, MetricDef> = {
  token_age_min: { id: 'token_age_min', label: 'Token age', unit: 'min', sources: ['jupiter', 'helius'], scope: 'token' },
  holders: { id: 'holders', label: 'Holders', unit: 'count', sources: ['jupiter', 'helius'], scope: 'token' },
  top10_pct: { id: 'top10_pct', label: 'Top-10 holders share', unit: '%', sources: ['helius'], scope: 'token' },
  dev_hold_pct: { id: 'dev_hold_pct', label: 'Dev holds', unit: '%', sources: ['jupiter', 'helius', 'solana_tracker'], scope: 'token' },
  dev_launches: { id: 'dev_launches', label: 'Coins launched by dev', unit: 'count', sources: ['jupiter'], scope: 'token' },
  dev_sold: { id: 'dev_sold', label: 'Dev sold everything', unit: 'bool', sources: ['jupiter'], scope: 'token' },
  bundle_pct: { id: 'bundle_pct', label: 'Bundled supply', unit: '%', sources: ['helius', 'solana_tracker'], scope: 'token', fallback: 'early_buyers_pct' },
  early_buyers_pct: { id: 'early_buyers_pct', label: 'Supply bought in the launch block', unit: '%', sources: ['helius'], scope: 'token' },
  sniper_pct: { id: 'sniper_pct', label: 'Snipers share', unit: '%', sources: ['helius', 'solana_tracker'], scope: 'token', fallback: 'early_buyers_pct' },
  insider_pct: { id: 'insider_pct', label: 'Insiders share', unit: '%', sources: ['helius', 'solana_tracker'], scope: 'token', fallback: null },
  liquidity_usd: { id: 'liquidity_usd', label: 'Liquidity', unit: 'usd', sources: ['jupiter'], scope: 'token' },
  mcap_usd: { id: 'mcap_usd', label: 'Market cap', unit: 'usd', sources: ['jupiter'], scope: 'token' },
  volume_5m_usd: { id: 'volume_5m_usd', label: 'Volume 5m', unit: 'usd', sources: ['jupiter'], scope: 'token' },
  volume_1h_usd: { id: 'volume_1h_usd', label: 'Volume 1h', unit: 'usd', sources: ['jupiter'], scope: 'token' },
  volume_24h_usd: { id: 'volume_24h_usd', label: 'Volume 24h', unit: 'usd', sources: ['jupiter'], scope: 'token' },
  price_change_5m_pct: { id: 'price_change_5m_pct', label: 'Price change 5m', unit: '%', sources: ['jupiter'], scope: 'token' },
  price_change_1h_pct: { id: 'price_change_1h_pct', label: 'Price change 1h', unit: '%', sources: ['jupiter'], scope: 'token' },
  bonding_progress_pct: { id: 'bonding_progress_pct', label: 'Bonding curve progress', unit: '%', sources: ['jupiter', 'helius'], scope: 'token' },
  mint_authority_disabled: { id: 'mint_authority_disabled', label: 'Mint authority disabled', unit: 'bool', sources: ['jupiter', 'helius'], scope: 'token' },
  freeze_authority_disabled: { id: 'freeze_authority_disabled', label: 'Freeze authority disabled', unit: 'bool', sources: ['jupiter', 'helius'], scope: 'token' },
  organic_score: { id: 'organic_score', label: 'Organic score (Jupiter)', unit: 'score', sources: ['jupiter'], scope: 'token' },
  caller_account_age_days: { id: 'caller_account_age_days', label: 'Caller account age', unit: 'days', sources: ['twitter'], scope: 'x', fallback: null },
  caller_followers: { id: 'caller_followers', label: 'Caller followers', unit: 'count', sources: ['twitter'], scope: 'x', fallback: null },
  calls_count: { id: 'calls_count', label: 'Calls by tracked accounts', unit: 'count', sources: ['twitter'], scope: 'x', fallback: null },
  linked_wallets_bought: { id: 'linked_wallets_bought', label: 'Caller-linked wallets already bought', unit: 'bool', sources: ['twitter', 'helius'], scope: 'x', fallback: null },
};

/** Narrow AI sensors: fixed questions, answer yes/no only. They can only veto a trade. */
export const SENSORS: Record<string, { id: string; label: string; question: string; needs: 'tweet' | 'token'; sources: Source[] }> = {
  real_call: { id: 'real_call', label: 'Tweet is a genuine call', needs: 'tweet', sources: ['ai', 'twitter'],
    question: 'Is this tweet a genuine recommendation to buy the token (not spam, giveaway, bot, sarcasm or a warning)?' },
  positive_sentiment: { id: 'positive_sentiment', label: 'Tweet sentiment is positive', needs: 'tweet', sources: ['ai', 'twitter'],
    question: 'Is the overall sentiment of this tweet about the token positive?' },
  not_impersonation: { id: 'not_impersonation', label: 'Token is not an impersonation', needs: 'token', sources: ['ai'],
    question: 'Does this token look original, i.e. NOT an impersonation or copy of a well-known brand, person or existing token?' },
  narrative_match: { id: 'narrative_match', label: 'Token matches the narrative', needs: 'token', sources: ['ai'],
    question: 'Does this token clearly belong to the narrative described in the TOPIC field?' },
};

export const UNIVERSES = {
  pumpfun_new: 'New pump.fun coins',
  any_spl: 'Any Solana SPL token (stablecoins excluded)',
  x_calls: 'Tokens called on X by tracked accounts',
} as const;
export type Universe = keyof typeof UNIVERSES;

/** Stablecoins are never traded (ТЗ). Mints + symbol heuristics. */
export const STABLE_MINTS = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA', // USDS
  'DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT', // USDe
  'USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB', // USD1
  '9zNQRsGLjNKwCUU5Gq5LR8beUCPzQMVMqKAi3SSZh54u', // FDUSD
  '7kbnvuGBxxj8AG9qp8Scn56muWGaRaFqxg1FsRp3PaFT', // UXD
  'A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6', // USDY
]);
export function isStable(mint: string, symbol?: string | null): boolean {
  if (STABLE_MINTS.has(mint)) return true;
  if (!symbol) return false;
  const s = symbol.toUpperCase();
  return /^(USDC|USDT|PYUSD|USDS|USDE|USD1|FDUSD|DAI|UXD|USDY|EURC|USDH|USDG|USDP|TUSD|BUSD|USDX)$/.test(s);
}
