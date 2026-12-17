// X (Twitter) data over twitterapi.io (read only). Built to spend as few requests as possible:
//  - ONE shared feed for all agents: the tracked handles of every x_calls agent are polled together
//    with batched advanced searches "(from:a OR from:b ...) since_time:T" (up to 12 handles per
//    request), at most every `x.pollSeconds` (admin). Agents read the feed, never the API.
//  - profiles (account age, followers, bio) and linked wallets are cached for 24 h in the DB, so
//    restarts / deploys do not re-buy them.
// Without TWITTERAPI_IO_KEY: honest "no data", X blocks are replaced/ignored at compile time.
import { config } from '../config.ts';
import type { Tweet, XAccount } from './types.ts';
import { trackApi } from '../platform/usage.ts';
import type { DB } from '../db.ts';
import { kvGet, kvSet } from '../db.ts';

const BASE = 'https://api.twitterapi.io';
const B58 = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
/** twitterapi.io prices: $0.15 / 1000 tweets, $0.18 / 1000 profiles, min $0.00015 per request */
const PRICE_TWEET = 0.00015, PRICE_PROFILE = 0.00018, PRICE_MIN = 0.00015;
const HOUR = 3_600_000;
type Kind = 'mint' | 'wallet' | 'other';

export interface XDeps { fetchImpl?: typeof fetch; now?: () => number; db?: DB | null;
  /** classify base58 strings: which are SPL mints and which are plain wallets (Helius getMultipleAccounts) */
  classify?: (addrs: string[]) => Promise<Record<string, Kind>>;
  fundedBy?: (wallet: string) => Promise<{ funder: string; type: string | null } | null>;
  knownWallets?: () => Record<string, string[]>; pollSeconds?: () => number; key?: string }

interface RawTweet { id: string; text?: string; createdAt?: string; author?: { userName?: string }; entities?: { urls?: { expanded_url?: string }[] };
  quoted_tweet?: { text?: string } | null }

export function extractAddrs(text: string): string[] {
  return [...new Set((text.match(B58) ?? []).filter(s => s.length >= 32))];
}
/** Back-compat helper: every base58 address in the text. */
export const extractMints = extractAddrs;

export class XData {
  d: Required<Omit<XDeps, 'db'>> & { db: DB | null };
  tweets = new Map<string, Tweet>();          // id -> tweet (last 24 h, tracked handles only)
  wanted = new Map<string, number>();         // handle(lower) -> last time an agent asked for it
  lastPollAt = 0; polling: Promise<void> | null = null;
  stats = { polls: 0, requests: 0, tweets: 0, profileHits: 0, profileMisses: 0, linkHits: 0, linkMisses: 0, errors: 0, costUsd: 0 };
  private mem = new Map<string, { at: number; v: unknown }>();
  private classified = new Map<string, Kind>();

  constructor(d: XDeps = {}) {
    this.d = {
      fetchImpl: d.fetchImpl ?? fetch, now: d.now ?? Date.now, db: d.db ?? null, key: d.key ?? config.twitterKey,
      classify: d.classify ?? (async a => Object.fromEntries(a.map(x => [x, 'mint' as const]))),
      fundedBy: d.fundedBy ?? (async () => null), knownWallets: d.knownWallets ?? (() => ({})), pollSeconds: d.pollSeconds ?? (() => 60),
    };
  }
  available() { return !!this.d.key; }

  private async get<T>(path: string, cost: (j: T) => number): Promise<T> {
    if (!this.d.key) throw new Error('no_twitter_key');
    this.stats.requests++;
    const r = await this.d.fetchImpl(BASE + path, { headers: { 'X-API-Key': this.d.key }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) { this.stats.errors++; trackApi('twitter', 1, { error: true, costUsd: 0 }); throw new Error(`twitterapi_${r.status}`); }
    const j = await r.json() as T;
    const c = Math.max(PRICE_MIN, cost(j));
    this.stats.costUsd += c; trackApi('twitter', 1, { costUsd: c });
    return j;
  }

  // ------------------------------------------------------------ cache (memory + DB kv)
  private cacheGet<T>(k: string, ttl: number): T | undefined {
    const now = this.d.now();
    const m = this.mem.get(k);
    if (m && now - m.at < ttl) return m.v as T;
    if (this.d.db) {
      const raw = kvGet(this.d.db, `xc:${k}`);
      if (raw) { const o = JSON.parse(raw) as { at: number; v: T }; if (now - o.at < ttl) { this.mem.set(k, o); return o.v; } }
    }
    return undefined;
  }
  private cacheSet(k: string, v: unknown) {
    const o = { at: this.d.now(), v };
    this.mem.set(k, o);
    if (this.d.db) kvSet(this.d.db, `xc:${k}`, JSON.stringify(o));
  }

  // ------------------------------------------------------------ shared calls feed
  private toTweet(t: RawTweet): Tweet {
    const text = String(t.text ?? '').slice(0, 1000);
    // t.co hides links: CAs inside pump.fun / dexscreener URLs are only in the expanded urls
    const extra = [...(t.entities?.urls ?? []).map(u => u.expanded_url ?? ''), t.quoted_tweet?.text ?? ''].join(' ');
    return { id: String(t.id), author: t.author?.userName ?? '', text, createdAt: Date.parse(t.createdAt ?? '') || this.d.now(), mints: extractAddrs(`${text} ${extra}`) };
  }

  /** Poll all wanted handles (batched). Single-flight; respects the poll interval. */
  async poll(force = false): Promise<void> {
    const now = this.d.now();
    for (const [h, at] of this.wanted) if (now - at > 15 * 60_000) this.wanted.delete(h);
    if (!this.available() || !this.wanted.size) return;
    if (!force && now - this.lastPollAt < this.d.pollSeconds() * 1000) return;
    if (this.polling) return this.polling;
    this.polling = (async () => {
      // twitterapi.io search is cold for a NEW query string (measured: first call of a query sometimes
      // returns 0 tweets, repeats return them). So since_time is quantised to 5 min: the same query is
      // repeated for ~5 polls (warm), the window is 5-10 min (overlap covers a cold miss), dedupe by id.
      const from = Math.min(this.lastPollAt || now - 10 * 60_000, now - 5 * 60_000);
      const since = Math.floor(Math.floor(from / 300_000) * 300_000 / 1000);
      this.lastPollAt = now; this.stats.polls++;
      const handles = [...this.wanted.keys()];
      for (let i = 0; i < handles.length; i += 12) {
        const q = encodeURIComponent(`(${handles.slice(i, i + 12).map(h => `from:${h}`).join(' OR ')}) since_time:${since}`);
        let cursor = '';
        for (let page = 0; page < 3; page++) {
          const j = await this.get<{ tweets?: RawTweet[]; has_next_page?: boolean; next_cursor?: string }>(
            `/twitter/tweet/advanced_search?query=${q}&queryType=Latest${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, x => (x.tweets?.length ?? 0) * PRICE_TWEET,
          ).catch(() => null);
          if (!j) break;
          for (const raw of j.tweets ?? []) { const t = this.toTweet(raw); if (!this.tweets.has(t.id)) { this.tweets.set(t.id, t); this.stats.tweets++; } }
          if (!j.has_next_page || !j.next_cursor) break;
          cursor = j.next_cursor;
        }
      }
      for (const [id, t] of this.tweets) if (now - t.createdAt > 24 * HOUR) this.tweets.delete(id);
      await this.classifyNew();
    })().finally(() => { this.polling = null; });
    return this.polling;
  }

  /** Addresses in tweets can be wallets: one batched lookup tells mints (tradable calls) from wallets (links). */
  private async classifyNew() {
    const unknown = [...new Set([...this.tweets.values()].flatMap(t => t.mints).filter(a => !this.classified.has(a)))];
    for (let i = 0; i < unknown.length; i += 100) {
      const part = unknown.slice(i, i + 100);
      const r = await this.d.classify(part).catch(() => ({} as Record<string, Kind>));
      for (const a of part) if (r[a]) this.classified.set(a, r[a]);
    }
  }
  private walletsInTweets(h: string): string[] {
    return [...new Set([...this.tweets.values()].filter(t => t.author.toLowerCase() === h).flatMap(t => t.mints).filter(a => this.classified.get(a) === 'wallet'))];
  }

  /** Tweets of `handle` since `sinceMs` that contain a mint (reads the shared feed, no API call per agent). */
  async recentTweets(handle: string, sinceMs: number): Promise<Tweet[] | { noData: string }> {
    if (!this.available()) return { noData: 'X data source not configured' };
    const h = handle.toLowerCase();
    this.wanted.set(h, this.d.now());
    await this.poll();
    return [...this.tweets.values()].filter(t => t.author.toLowerCase() === h && t.createdAt >= sinceMs)
      .map(t => ({ ...t, mints: t.mints.filter(m => (this.classified.get(m) ?? 'mint') === 'mint') }))
      .filter(t => t.mints.length).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** How many of `handles` mentioned `mint` in the last `windowMs` (default 24 h). */
  callsCount(mint: string, handles: string[], windowMs = 24 * HOUR): number {
    const hs = new Set(handles.map(h => h.toLowerCase()));
    const since = this.d.now() - windowMs;
    return new Set([...this.tweets.values()].filter(t => t.createdAt >= since && hs.has(t.author.toLowerCase()) && t.mints.includes(mint)).map(t => t.author.toLowerCase())).size;
  }

  /** Profile: account age, followers, linked wallets. Cached 24 h (DB). */
  async account(handle: string): Promise<XAccount | { noData: string }> {
    if (!this.available()) return { noData: 'X data source not configured' };
    const h = handle.toLowerCase();
    let p = this.cacheGet<{ handle: string; createdAt: number | null; followers: number | null; bio: string } | null>(`acct:${h}`, 24 * HOUR);
    if (p === undefined) {
      this.stats.profileMisses++;
      type U = { expanded_url?: string }[];
      const j = await this.get<{ data?: { userName: string; createdAt?: string; followers?: number; description?: string; entities?: { url?: { urls?: U }; description?: { urls?: U } } } }>(
        `/twitter/user/info?userName=${encodeURIComponent(handle)}`, () => PRICE_PROFILE);
      const dd = j.data;
      p = dd?.userName ? { handle: dd.userName, createdAt: dd.createdAt ? Date.parse(dd.createdAt) : null, followers: dd.followers ?? null,
        bio: [dd.description ?? '', ...(dd.entities?.url?.urls ?? []).map(u => u.expanded_url ?? ''), ...(dd.entities?.description?.urls ?? []).map(u => u.expanded_url ?? '')].join(' ').slice(0, 2000) } : null;
      if (p) this.cacheSet(`acct:${h}`, p);
      else this.mem.set(`acct:${h}`, { at: this.d.now() - 23 * HOUR, v: null }); // "not found" retried in 1 h, not stored
    } else this.stats.profileHits++;
    if (!p) return { noData: 'X account not found' };
    return { handle: p.handle, createdAt: p.createdAt, followers: p.followers, wallets: await this.linkedWallets(h, p.bio) };
  }

  /**
   * Wallets linked to a caller (plan.md heuristic): admin-curated KOL list + wallet addresses in the
   * bio and in the caller's own tweets, then one hop of funding through Helius funded-by (the wallet
   * that first funded each of them, unless it is an exchange / known service). Max 10. Cached 24 h.
   */
  async linkedWallets(handle: string, bio = ''): Promise<string[]> {
    const h = handle.toLowerCase();
    const known = (this.d.knownWallets()[h] ?? []).slice(0, 10);
    const bioAddrs = extractAddrs(bio);
    const seedsNow = [...new Set([...known, ...bioAddrs, ...this.walletsInTweets(h)])];
    const cached = this.cacheGet<{ seeds: string[]; wallets: string[] }>(`links:${h}`, 24 * HOUR);
    if (cached && seedsNow.every(s => cached.seeds.includes(s))) { this.stats.linkHits++; return cached.wallets; }
    this.stats.linkMisses++;
    const kinds: Record<string, Kind> = bioAddrs.length ? await this.d.classify(bioAddrs).catch(() => ({})) : {};
    const seeds = [...new Set([...known, ...bioAddrs.filter(a => kinds[a] === 'wallet'), ...this.walletsInTweets(h)])].slice(0, 10);
    const out = new Set(seeds);
    for (const w of seeds.slice(0, 5)) {
      if (out.size >= 10) break;
      const f = await this.d.fundedBy(w).catch(() => null);
      if (f && f.funder !== w && !/exchange|cex|service|bridge/i.test(f.type ?? '')) out.add(f.funder);
    }
    const wallets = [...out].slice(0, 10);
    this.cacheSet(`links:${h}`, { seeds: seedsNow, wallets });
    return wallets;
  }

  view() { return { configured: this.available(), trackedHandles: this.wanted.size, cachedTweets: this.tweets.size, lastPollAt: this.lastPollAt || null, ...this.stats, costUsd: Math.round(this.stats.costUsd * 1e5) / 1e5 }; }
}

export let twitter = new XData();
/** Wire the live instance to the DB cache, Helius and admin settings (main.ts). */
export function initTwitter(d: XDeps) { twitter = new XData(d); return twitter; }
export const xCacheStats = () => twitter.view();
