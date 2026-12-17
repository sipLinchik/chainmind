// RPC chain with failover and a short read cache (ported from Runefi after the Helius quota incident).
// Every Connection and hand-made JSON-RPC call goes through RpcChain.fetch:
//  - endpoints in priority order: RPC_URL (default api.<cluster>.solana.com), RPC_FALLBACKS
//    (default solana-rpc.publicnode.com on mainnet), Helius LAST (paid credits, daily budget);
//  - 429 / 5xx / network error: next endpoint, the failed one cools down (429 30 s, "max usage" /
//    quota 15 min, 5xx 20 s); 401/403 (method closed at that provider): next endpoint, no cooldown;
//  - a per-method limit of the public RPC (x-ratelimit-method-remaining) cools only that method;
//  - Helius is skipped when the daily credit budget is used up (heliusBudget.ts);
//  - web3.js Connections are created with disableRetryOnRateLimit: no storms of retries at a dead key.
// Reads (balances, accounts) are cached for a few seconds and identical in-flight requests are joined;
// sending a tx / polling its status drops the balance cache so a fresh balance is read after a trade.
import { creditsOf, heliusAllowed, trackHelius } from '../data/heliusBudget.ts';
import { trackApi } from '../platform/usage.ts';

export interface RpcEndpoint { url: string; label: string; until: number; reason: string; fails: number; ok: number; methodUntil: Map<string, number>; calls: Record<string, number> }

const TTL: Record<string, number> = {
  getBalance: 3_000, getTokenAccountsByOwner: 3_000, getTokenAccountBalance: 3_000, getMultipleAccounts: 2_000, getAccountInfo: 2_000,
  getTokenSupply: 30_000, getTokenLargestAccounts: 60_000, getMinimumBalanceForRentExemption: 3600_000, getGenesisHash: 3600_000,
};
const SHORT_TTL_MAX = 5_000;
const INVALIDATE_ON = new Set(['sendTransaction', 'getSignatureStatuses', 'simulateTransaction']);
const HEAVY = new Set(['getTokenAccountsByOwner', 'getProgramAccounts', 'getTokenLargestAccounts', 'getSignaturesForAddress', 'getTransaction']);
const COOL_429 = Number(process.env.RPC_COOLDOWN_MS || 30_000);
const COOL_QUOTA = Number(process.env.RPC_QUOTA_COOLDOWN_MS || 15 * 60_000);
const COOL_5XX = 20_000;
const CACHE_MAX = 2_000;

export function labelOf(url: string) {
  try { const u = new URL(url); return /helius/i.test(u.hostname + u.pathname) ? 'helius' : u.host; } catch { return 'rpc'; }
}
const isHelius = (e: RpcEndpoint) => e.label === 'helius';
const respond = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export class RpcChain {
  name: string;
  endpoints: RpcEndpoint[] = [];
  waitMaxMs = Number(process.env.RPC_WAIT_MS || 15_000);
  private cache = new Map<string, { exp: number; body: unknown; status: number }>();
  private inflight = new Map<string, Promise<{ body: any; status: number }>>();
  stats = { cacheHits: 0, inflightJoins: 0, failovers: 0, waits: 0, methodLimited: 0, heliusSkippedBudget: 0 };
  /** the URL handed to web3.js (only used to derive the websocket endpoint for confirmations) */
  primaryUrl = '';
  private rr = 0;

  constructor(name: string, urls: string[] = []) { this.name = name; this.configure(urls); }

  configure(urls: string[]) {
    const seen = new Set<string>();
    this.endpoints = urls.filter(u => u && !seen.has(u) && seen.add(u)).map(url => ({ url, label: labelOf(url), until: 0, reason: '', fails: 0, ok: 0, methodUntil: new Map(), calls: {} }));
    this.primaryUrl = this.endpoints[0]?.url ?? '';
    this.cache.clear();
  }

  status(now = Date.now()) {
    return {
      name: this.name,
      endpoints: this.endpoints.map(e => ({ label: e.label, ok: e.ok, fails: e.fails, coolingSec: e.until > now ? Math.round((e.until - now) / 1000) : 0, reason: e.until > now ? e.reason : '',
        methodsCooling: [...e.methodUntil].filter(([, t]) => t > now).map(([m]) => m), calls: e.calls })),
      cacheSize: this.cache.size, ...this.stats,
    };
  }

  invalidateBalances() { for (const k of [...this.cache.keys()]) if ((TTL[k.slice(0, k.indexOf(':'))] ?? 0) <= SHORT_TTL_MAX) this.cache.delete(k); }

  private cool(e: RpcEndpoint, ms: number, reason: string) { e.until = Date.now() + ms; e.reason = reason; e.fails++; }
  private readyAt(e: RpcEndpoint, m: string | null) { return Math.max(e.until, m ? e.methodUntil.get(m) ?? 0 : 0); }

  /** One JSON-RPC request through the chain: parsed body + HTTP status of the last attempt. */
  async send(rawBody: string, method: string | null, signal?: AbortSignal): Promise<{ body: any; status: number }> {
    const deadline = Date.now() + this.waitMaxMs;
    const closed = new Set<RpcEndpoint>();
    let last: { body: any; status: number } = { body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'no rpc endpoint available' } }, status: 503 };
    let attempts = 0;
    const m = method ?? 'batch';
    for (;;) {
      const now = Date.now();
      // Helius only while the daily budget allows this method
      const open = this.endpoints.filter(e => !closed.has(e) && (!isHelius(e) || heliusAllowed(m) || (this.stats.heliusSkippedBudget++, false)));
      if (!open.length) return last;
      let order = open.filter(e => this.readyAt(e, method) <= now);
      // heavy methods have small per-method limits on the public RPC (getTransaction 10 / 10 s per IP):
      // spread them round-robin over the free endpoints, Helius stays last
      if (method && HEAVY.has(method) && attempts === 0) {
        const free = order.filter(e => !isHelius(e));
        if (free.length > 1) { const k = this.rr++ % free.length; order = [...free.slice(k), ...free.slice(0, k), ...order.filter(isHelius)]; }
      }
      if (!order.length) {
        const next = open.reduce((a, b) => (this.readyAt(a, method) <= this.readyAt(b, method) ? a : b));
        const at = this.readyAt(next, method);
        if (at <= deadline) { this.stats.waits++; await sleep(at - now + 50 + Math.floor(Math.random() * 200)); continue; }
        if (attempts > 0) return last;
        order = [next];
      }
      for (const e of order) {
        if (attempts++ > 0) this.stats.failovers++;
        e.calls[m] = (e.calls[m] ?? 0) + 1;
        let status = 0;
        try {
          const r = await fetch(e.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: rawBody, signal: signal ?? AbortSignal.timeout(30_000) });
          status = r.status;
          const text = await r.text();
          let body: any;
          try { body = JSON.parse(text); } catch { body = { jsonrpc: '2.0', id: null, error: { code: -32000, message: `${e.label} ${status}: ${text.slice(0, 120)}` } }; }
          if (isHelius(e)) trackHelius(m, status === 200 && !body?.error);
          else trackApi(`rpc:${e.label}`, 1, { error: status !== 200 });
          const retryMs = Math.min(60_000, Math.max(1_000, Number(r.headers.get('retry-after') || 0) * 1000 || 10_000));
          if (status === 429) {
            if (/max usage|credits|quota|limit reached/i.test(text)) this.cool(e, COOL_QUOTA, 'quota');
            else if (method && (Number(r.headers.get('x-ratelimit-method-remaining') ?? 1) <= 0 || HEAVY.has(method))) { e.methodUntil.set(method, Date.now() + retryMs); e.fails++; this.stats.methodLimited++; }
            else this.cool(e, Math.min(COOL_429, r.headers.get('retry-after') ? retryMs : 5_000), '429');
            last = { body, status }; continue;
          }
          if (status >= 500) { this.cool(e, COOL_5XX, String(status)); last = { body, status }; continue; }
          if (status === 401 || status === 403 || status === 410) { e.fails++; closed.add(e); last = { body, status }; continue; }
          // JSON-RPC level "method not supported here" (publicnode on indexed methods): next endpoint
          if (body?.error && /not (supported|available|allowed)|disabled|excluded from account secondary indexes/i.test(String(body.error.message))) { e.fails++; closed.add(e); last = { body, status }; continue; }
          const rem = r.headers.get('x-ratelimit-method-remaining');
          if (method && rem !== null && Number(rem) <= 0) e.methodUntil.set(method, Date.now() + 10_000);
          e.ok++;
          if (e.until && status < 400) e.until = 0;
          return { body, status };
        } catch (err) {
          if (signal?.aborted) throw err;
          if (isHelius(e)) trackHelius(m, false);
          this.cool(e, COOL_5XX, 'network');
          last = { body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: `${e.label}: ${(err as Error).message}` } }, status: 503 };
        }
      }
      if (Date.now() >= deadline) return last;
    }
  }

  /** fetch-compatible function for Connection({ fetch }) and manual JSON-RPC. The URL is ignored. */
  fetch = async (_input: unknown, init?: { body?: unknown; signal?: AbortSignal | null }): Promise<Response> => {
    const raw = typeof init?.body === 'string' ? init.body : '';
    let body: any;
    try { body = JSON.parse(raw); } catch { return fetch(this.primaryUrl || String(_input), init as RequestInit); }
    const methods: string[] = Array.isArray(body) ? body.map((b: any) => b?.method).filter(Boolean) : body?.method ? [body.method] : [];
    if (methods.some(x => INVALIDATE_ON.has(x))) this.invalidateBalances();
    const signal = init?.signal ?? undefined;
    const key = Array.isArray(body) ? null : `${body.method}:${JSON.stringify(body.params ?? [])}`;
    const ttl = key ? TTL[body.method] : undefined;
    const withId = (b: any) => (Array.isArray(b) ? b : { ...b, id: body.id });
    if (key && ttl) {
      const c = this.cache.get(key);
      if (c && c.exp > Date.now()) { this.stats.cacheHits++; return respond(withId(c.body), c.status); }
      const f = this.inflight.get(key);
      if (f) { this.stats.inflightJoins++; const r = await f; return respond(withId(r.body), r.status); }
      const p = this.send(raw, body.method, signal).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
      const r = await p;
      if (r.status === 200 && r.body && !r.body.error) {
        if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key, { exp: Date.now() + ttl, body: r.body, status: r.status });
      }
      return respond(withId(r.body), r.status);
    }
    const r = await this.send(raw, methods.length === 1 ? methods[0] : null, signal);
    return respond(r.body, r.status);
  };

  /** Plain JSON-RPC call; throws on transport or RPC error. */
  async call<T = unknown>(method: string, params: unknown): Promise<T> {
    const r = await this.fetch('', { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = await r.json() as { result?: T; error?: { code?: number; message?: string } };
    if (j.error) throw new Error(`${method}: ${r.status === 429 ? 'rpc_busy 429 ' : ''}${JSON.stringify(j.error).slice(0, 200)}`);
    return j.result as T;
  }

  _reset() { this.cache.clear(); this.inflight.clear(); for (const k of Object.keys(this.stats) as (keyof typeof this.stats)[]) this.stats[k] = 0; for (const e of this.endpoints) Object.assign(e, { until: 0, reason: '', fails: 0, ok: 0, methodUntil: new Map(), calls: {} }); }
}

export { creditsOf };
