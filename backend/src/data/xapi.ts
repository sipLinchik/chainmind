// X (Twitter) adapter for "Launch from X". Replies must go through the official X API (third-party
// APIs only read). Pricing checked 2026-12-16 on docs.x.com/x-api/getting-started/pricing
// (pay-per-use): reading our own mentions = Owned Reads $0.001 per post; a reply to an author who
// mentioned us = "Post: Create (summoned)" $0.010; a post that contains a URL = $0.200. Since
// 2026-02-23 the API only accepts replies to posts that mention or quote the replying account.
//
// Without keys the stub adapter is used: mentions come from an admin test inbox and replies are
// stored instead of being posted. Keys (env): X_BEARER_TOKEN + X_ACCOUNT_ID for reading mentions,
// X_API_KEY / X_API_SECRET / X_ACCESS_TOKEN / X_ACCESS_SECRET (OAuth 1.0a user context) for replies.
import { createHmac, randomBytes } from 'node:crypto';
import { trackApi } from '../platform/usage.ts';

export interface XMention { id: string; authorId: string; authorHandle: string; text: string; createdAt: number }
export interface XClient {
  kind: 'official' | 'stub';
  /** Mentions of the project account newer than sinceId (oldest first). */
  mentions(sinceId: string | null): Promise<XMention[]>;
  /** Reply to a tweet that mentioned us. Returns the id of the reply. */
  reply(inReplyTo: string, text: string): Promise<{ id: string; costUsd: number }>;
}

const env = (k: string) => (process.env[k] ?? '').trim();
export const X_PRICES = { ownedReadPerPost: 0.001, summonedReply: 0.01, postWithUrl: 0.2 } as const;
const hasUrl = (t: string) => /https?:\/\//i.test(t);

// -------------------------------------------------------------- OAuth 1.0a (user context) signing
const pct = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
export function oauth1Header(method: string, url: string, keys: { key: string; secret: string; token: string; tokenSecret: string }, nonce = randomBytes(16).toString('hex'), ts = Math.floor(Date.now() / 1000).toString()): string {
  const u = new URL(url);
  const params: [string, string][] = [
    ['oauth_consumer_key', keys.key], ['oauth_nonce', nonce], ['oauth_signature_method', 'HMAC-SHA1'],
    ['oauth_timestamp', ts], ['oauth_token', keys.token], ['oauth_version', '1.0'],
    ...[...u.searchParams.entries()],
  ];
  const norm = params.map(([k, v]) => [pct(k), pct(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const base = [method.toUpperCase(), pct(`${u.origin}${u.pathname}`), pct(norm)].join('&');
  const sig = createHmac('sha1', `${pct(keys.secret)}&${pct(keys.tokenSecret)}`).update(base).digest('base64');
  const oauth = params.filter(([k]) => k.startsWith('oauth_')).concat([['oauth_signature', sig]]);
  return 'OAuth ' + oauth.map(([k, v]) => `${pct(k)}="${pct(v)}"`).join(', ');
}

export const officialX: XClient = {
  kind: 'official',
  async mentions(sinceId) {
    const q = new URLSearchParams({ max_results: '100', expansions: 'author_id', 'user.fields': 'username', 'tweet.fields': 'created_at,author_id' });
    if (sinceId) q.set('since_id', sinceId);
    const r = await fetch(`https://api.x.com/2/users/${env('X_ACCOUNT_ID')}/mentions?${q}`, { headers: { authorization: `Bearer ${env('X_BEARER_TOKEN')}` }, signal: AbortSignal.timeout(15_000) });
    const j = await r.json().catch(() => ({})) as { data?: { id: string; author_id: string; text: string; created_at?: string }[]; includes?: { users?: { id: string; username: string }[] } };
    trackApi('x_api', 1, { error: !r.ok, costUsd: (j.data?.length ?? 0) * X_PRICES.ownedReadPerPost });
    if (!r.ok) throw new Error(`x_mentions_${r.status}`);
    const users = new Map((j.includes?.users ?? []).map(u => [u.id, u.username]));
    return (j.data ?? []).map(t => ({ id: t.id, authorId: t.author_id, authorHandle: users.get(t.author_id) ?? t.author_id, text: t.text, createdAt: Date.parse(t.created_at ?? '') || Date.now() })).reverse();
  },
  async reply(inReplyTo, text) {
    const url = 'https://api.x.com/2/tweets';
    const auth = oauth1Header('POST', url, { key: env('X_API_KEY'), secret: env('X_API_SECRET'), token: env('X_ACCESS_TOKEN'), tokenSecret: env('X_ACCESS_SECRET') });
    const r = await fetch(url, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify({ text, reply: { in_reply_to_tweet_id: inReplyTo } }), signal: AbortSignal.timeout(15_000) });
    const costUsd = hasUrl(text) ? X_PRICES.postWithUrl : X_PRICES.summonedReply;
    trackApi('x_api', 1, { error: !r.ok, costUsd: r.ok ? costUsd : 0 });
    const j = await r.json().catch(() => ({})) as { data?: { id: string }; detail?: string; title?: string };
    if (!r.ok || !j.data) throw new Error(`x_reply_${r.status}: ${(j.detail ?? j.title ?? '').slice(0, 120)}`);
    return { id: j.data.id, costUsd };
  },
};

/** Stub: mentions are injected by the admin test tool (x_mentions rows with source 'stub'), replies are only stored. */
export function stubX(take: () => XMention[]): XClient {
  let n = 0;
  return {
    kind: 'stub',
    async mentions() { return take(); },
    async reply(_inReplyTo, text) { return { id: `stub-${Date.now()}-${++n}`, costUsd: hasUrl(text) ? X_PRICES.postWithUrl : X_PRICES.summonedReply }; },
  };
}

export function officialConfigured(): { read: boolean; reply: boolean } {
  return { read: !!(env('X_BEARER_TOKEN') && env('X_ACCOUNT_ID')), reply: !!(env('X_API_KEY') && env('X_API_SECRET') && env('X_ACCESS_TOKEN') && env('X_ACCESS_SECRET')) };
}
