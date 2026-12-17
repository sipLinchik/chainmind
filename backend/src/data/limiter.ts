// Shared request pacer for rate-limited providers (one key for every agent and the platform).
// Priority lanes: exits and real trades never wait behind feed scans; low lanes fail fast when the
// queue is long (the agent simply retries on its next tick instead of piling up requests).

export type Lane = 'trade' | 'exit' | 'entry' | 'background';
const ORDER: Lane[] = ['trade', 'exit', 'entry', 'background'];
/** max time a request of this lane may wait in the queue before it gives up */
const MAX_WAIT_MS: Record<Lane, number> = { trade: 45_000, exit: 30_000, entry: 12_000, background: 8_000 };

interface Waiter { lane: Lane; at: number; resolve: () => void; reject: (e: Error) => void }

export interface LimiterStats {
  name: string; rps: number; queued: Record<Lane, number>; sent: number; rejectedBusy: number; throttled: number; errors: number;
  waitP50Ms: number; waitP95Ms: number; maxWaitMs: number; pausedUntil: number;
}

export class Limiter {
  name: string; rps: number; burst: number;
  private tokens: number; private last = Date.now();
  private queues: Record<Lane, Waiter[]> = { trade: [], exit: [], entry: [], background: [] };
  private timer: NodeJS.Timeout | null = null;
  private pausedUntil = 0;
  sent = 0; rejectedBusy = 0; throttled = 0; errors = 0;
  private waits: number[] = [];

  constructor(name: string, rps: number, burst = 1) {
    this.name = name; this.rps = Math.max(0.1, rps); this.burst = Math.max(1, burst); this.tokens = this.burst;
  }

  /** Wait for a slot in `lane`. Throws `<name>_busy` if the lane would wait longer than its budget. */
  acquire(lane: Lane = 'entry'): Promise<void> {
    const ahead = ORDER.slice(0, ORDER.indexOf(lane) + 1).reduce((n, l) => n + this.queues[l].length, 0);
    const eta = Math.max(0, this.pausedUntil - Date.now()) + (ahead / this.rps) * 1000;
    if (eta > MAX_WAIT_MS[lane]) { this.rejectedBusy++; return Promise.reject(new Error(`${this.name}_busy`)); }
    return new Promise((resolve, reject) => { this.queues[lane].push({ lane, at: Date.now(), resolve, reject }); this.pump(); });
  }

  /** Provider said "slow down": stop sending until `untilMs` (and drop one token). */
  pause(ms: number) { this.throttled++; this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms); this.tokens = 0; this.pump(); }

  private refill() {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rps);
    this.last = now;
  }

  private pump() {
    if (this.timer) return;
    const step = () => {
      this.timer = null;
      const now = Date.now();
      if (now < this.pausedUntil) { this.timer = setTimeout(step, this.pausedUntil - now); return; }
      this.refill();
      // expire waiters that ran out of budget (they would only add load after the agent moved on)
      for (const l of ORDER) {
        const q = this.queues[l];
        while (q.length && now - q[0].at > MAX_WAIT_MS[l] * 1.5) { this.rejectedBusy++; q.shift()!.reject(new Error(`${this.name}_busy`)); }
      }
      while (this.tokens >= 1) {
        const l = ORDER.find(x => this.queues[x].length);
        if (!l) return;
        const w = this.queues[l].shift()!;
        this.tokens -= 1; this.sent++;
        this.recordWait(now - w.at);
        w.resolve();
      }
      if (ORDER.some(x => this.queues[x].length)) this.timer = setTimeout(step, Math.ceil((1 - this.tokens) / this.rps * 1000));
    };
    step();
  }

  private recordWait(ms: number) { this.waits.push(ms); if (this.waits.length > 500) this.waits.splice(0, this.waits.length - 500); }

  stats(): LimiterStats {
    const w = [...this.waits].sort((a, b) => a - b);
    const q = (p: number) => (w.length ? w[Math.min(w.length - 1, Math.floor(p * w.length))] : 0);
    return { name: this.name, rps: this.rps, queued: Object.fromEntries(ORDER.map(l => [l, this.queues[l].length])) as Record<Lane, number>,
      sent: this.sent, rejectedBusy: this.rejectedBusy, throttled: this.throttled, errors: this.errors,
      waitP50Ms: q(0.5), waitP95Ms: q(0.95), maxWaitMs: w.length ? w[w.length - 1] : 0, pausedUntil: this.pausedUntil };
  }
}

/** Retry with exponential backoff + jitter on transient failures (429 / 5xx / network / timeout). */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: { retries?: number; baseMs?: number; isTransient?: (e: unknown) => boolean } = {}): Promise<T> {
  const retries = opts.retries ?? 3, base = opts.baseMs ?? 300;
  const transient = opts.isTransient ?? ((e: unknown) => /\b(429|5\d\d)\b|timeout|ECONNRESET|fetch failed|aborted|socket/i.test(String((e as Error)?.message ?? e)));
  for (let attempt = 0; ; attempt++) {
    try { return await fn(attempt); }
    catch (e) {
      if (attempt >= retries || !transient(e)) throw e;
      await new Promise(r => setTimeout(r, base * 2 ** attempt * (0.75 + Math.random() * 0.5)));
    }
  }
}

/**
 * Collects keys requested within `windowMs` and resolves them with one batched call (e.g. Jupiter
 * price for 50 mints across all agents instead of 30 separate requests).
 */
export class Batcher<V> {
  private pending = new Map<string, { resolve: (v: V | undefined) => void; reject: (e: unknown) => void }[]>();
  private timer: NodeJS.Timeout | null = null;
  private run: (keys: string[]) => Promise<Map<string, V>>; private maxKeys: number; private windowMs: number;
  constructor(run: (keys: string[]) => Promise<Map<string, V>>, maxKeys = 50, windowMs = 40) { this.run = run; this.maxKeys = maxKeys; this.windowMs = windowMs; }
  get(key: string): Promise<V | undefined> {
    return new Promise((resolve, reject) => {
      const l = this.pending.get(key) ?? [];
      l.push({ resolve, reject });
      this.pending.set(key, l);
      if (this.pending.size >= this.maxKeys) this.flush();
      else this.timer ??= setTimeout(() => this.flush(), this.windowMs);
    });
  }
  private flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const batch = new Map([...this.pending].slice(0, this.maxKeys));
    for (const k of batch.keys()) this.pending.delete(k);
    if (this.pending.size) this.timer = setTimeout(() => this.flush(), 0);
    if (!batch.size) return;
    this.run([...batch.keys()]).then(res => { for (const [k, ws] of batch) for (const w of ws) w.resolve(res.get(k)); },
      e => { for (const ws of batch.values()) for (const w of ws) w.reject(e); });
  }
}
