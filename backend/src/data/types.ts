// Shared data types. All texts coming from tokens/tweets are UNTRUSTED: they are carried as
// opaque strings, never interpreted as instructions, and only ever shown or passed to a
// yes/no sensor inside a data field.

export interface TokenSnapshot {
  mint: string;
  symbol: string | null;      // untrusted
  name: string | null;        // untrusted
  description: string | null; // untrusted
  launchpad: string | null;
  tokenProgram: string | null;
  decimals: number | null;
  priceUsd: number | null;
  createdAt: number | null;   // ms
  dev: string | null;
  /** metric id -> value; null = no data */
  metrics: Record<string, number | null>;
  /** metric id -> why there is no data */
  missing: Record<string, string>;
  fetchedAt: number;
}

export interface Tweet {
  id: string;
  author: string;            // handle
  text: string;              // untrusted
  createdAt: number;
  mints: string[];           // contract addresses found in text
}

export interface XAccount {
  handle: string;
  createdAt: number | null;
  followers: number | null;
  wallets: string[];         // wallets linked to the account (bio / known list), may be empty
}

export interface Candidate {
  mint: string;
  source: 'pumpfun_new' | 'any_spl' | 'x_calls';
  tweet?: Tweet;
  caller?: XAccount;
  /** all handles tracked by the agent (for "calls by tracked accounts") */
  callers?: string[];
}

export type NoData = { ok: false; reason: string };
export const noData = (reason: string): NoData => ({ ok: false, reason });
