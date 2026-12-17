// The platform AI client. Two transports, switchable from the admin (Settings > AI) or env AI_PROVIDER:
//  - "proxy": the owner's OpenAI-compatible endpoint (AI_PROXY_BASE_URL / AI_PROXY_API_KEY, /chat/completions,
//    Bearer). Default: strategy parsing gpt-6.2-sol, yes/no sensors deepseek-v4.1-flash-1214 (fastest at equal accuracy).
//  - "anthropic": Messages API direct (ANTHROPIC_API_KEY). Sonnet 5.5 parses, Haiku 5.5 answers sensors.
// Only strategy / tweet / token texts are ever sent; never keys, wallets or user data.
// Guards: calls per hour + USD per day (admin), cost accounting per call, timeouts, and a circuit
// breaker: when the provider is down (no credits, auth, 5xx/timeouts in a row) the client reports
// itself down, callers fall back to the deterministic parser / sensors answer "unavailable" (veto),
// and a tiny probe re-checks every 30 min. Nothing here throws into the trading loop unhandled.
import { config } from '../config.ts';
import { trackApi } from '../platform/usage.ts';
import type { ChatMessage, LlmClient } from './openrouter.ts';

export type Provider = 'proxy' | 'anthropic';
export type Role = 'parse' | 'sensor';
/** Callers pass a role instead of a model name; the active provider maps it to its model. */
export const ROLE_PARSE = 'role:parse', ROLE_SENSOR = 'role:sensor';

export const DEFAULT_MODELS: Record<Provider, Record<Role, string>> = {
  // measured 2026-12-17 (proofs/ai-eval-proxy-*): gpt-6.2-sol 55/55 checks, 12/12 valid JSON, injection 3/3;
  // sensors 8/8 for deepseek-v4.1-flash (1.1 s), glm-5.3-flash (1.4 s), gemini-3.8-flash (5.4 s, cold calls up to 25 s)
  proxy: { parse: 'gpt-6.2-sol', sensor: 'deepseek-v4.1-flash-1214' },
  anthropic: { parse: 'claude-sonnet-5-5', sensor: 'claude-haiku-5-5' },
};

/** USD per million tokens: [input, output, cache read]. Public list prices, Dec 2026 (proxy = owner's plan, estimate only). */
export const PRICES: Record<string, [number, number, number]> = {
  'claude-sonnet-5-5': [2, 10, 0.1], 'claude-sonnet-5': [2, 10, 0.2], 'claude-sonnet-4-6': [3, 15, 0.3],
  'claude-haiku-5-5': [0.1, 0.5, 0.01], 'claude-haiku-4-5': [1, 5, 0.1], 'claude-opus-5-5': [4, 20, 0.2],
};
export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }
export function costUsd(model: string, u: Usage): number {
  const p = PRICES[model] ?? PRICES[Object.keys(PRICES).find(k => model.startsWith(k)) ?? ''];
  if (!p) return 0; // proxy models: billed by the owner's plan, tokens are still counted
  return (u.input * p[0] + u.cacheWrite * p[0] * 1.25 + u.cacheRead * p[2] + u.output * p[1]) / 1e6;
}

export type AiState = 'ok' | 'no_key' | 'no_credits' | 'auth_error' | 'down';
const PROBE_MS = 30 * 60_000;

class HttpError extends Error { status: number; body: string; constructor(s: number, b: string) { super(`ai_http_${s}`); this.status = s; this.body = b; } }

export interface AiClientOpts { provider?: Provider; keys?: Partial<{ anthropic: string; proxyKey: string; proxyBase: string }>; fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number }

export class AiClient implements LlmClient {
  provider: Provider; keys: { anthropic: string; proxyKey: string; proxyBase: string }; fetchImpl: typeof fetch; now: () => number; timeoutMs: number;
  models: Record<Role, string>;
  state: AiState = 'ok'; lastError: string | null = null; lastOkAt: number | null = null; downSince: number | null = null; nextProbeAt = 0; failStreak = 0;
  enabled = true; maxCallsPerHour = config.aiMaxCallsPerHour; dailyBudgetUsd = 5;
  hourStart = 0; callsThisHour = 0; day = ''; spentToday = 0;
  usage = { calls: 0, errors: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, byModel: {} as Record<string, { calls: number; costUsd: number; avgMs: number }> };
  onStateChange?: (from: AiState, to: AiState, detail: string) => void;

  constructor(o: AiClientOpts = {}) {
    this.keys = { anthropic: o.keys?.anthropic ?? config.anthropicKey, proxyKey: o.keys?.proxyKey ?? config.proxyKey, proxyBase: (o.keys?.proxyBase ?? config.proxyBaseUrl).replace(/\/+$/, '') };
    this.fetchImpl = o.fetchImpl ?? fetch; this.now = o.now ?? Date.now; this.timeoutMs = o.timeoutMs ?? 45_000;
    this.provider = o.provider ?? config.aiProvider;
    this.models = { ...DEFAULT_MODELS[this.provider] };
    this.state = this.hasKey() ? 'ok' : 'no_key';
  }

  hasKey(p: Provider = this.provider) { return p === 'anthropic' ? !!this.keys.anthropic : !!(this.keys.proxyKey && this.keys.proxyBase); }
  /** Configured and switched on: strategies may contain AI blocks. Runtime outages are separate (`up()`). */
  available() { return this.hasKey() && this.enabled; }
  up() { return this.available() && this.state === 'ok'; }

  configure(s: { enabled?: boolean; maxCallsPerHour?: number; dailyBudgetUsd?: number; provider?: Provider; parseModel?: string; sensorModel?: string }) {
    if (s.enabled != null) this.enabled = s.enabled;
    if (s.maxCallsPerHour != null) this.maxCallsPerHour = s.maxCallsPerHour;
    if (s.dailyBudgetUsd != null) this.dailyBudgetUsd = s.dailyBudgetUsd;
    if (s.provider && s.provider !== this.provider) {
      this.provider = s.provider; this.failStreak = 0; this.nextProbeAt = 0;
      this.setState(this.hasKey() ? 'ok' : 'no_key', `provider switched to ${s.provider}`);
    }
    this.models = { parse: s.parseModel || DEFAULT_MODELS[this.provider].parse, sensor: s.sensorModel || DEFAULT_MODELS[this.provider].sensor };
  }

  private setState(to: AiState, detail: string) {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    // outage (5xx / timeouts): retry in 5 min; no credits / auth: every 30 min
    if (to === 'ok') { this.downSince = null; this.failStreak = 0; } else { this.downSince ??= this.now(); this.nextProbeAt = this.now() + (to === 'down' ? 5 * 60_000 : PROBE_MS); }
    this.onStateChange?.(from, to, detail);
  }

  private budgetCheck() {
    const n = this.now();
    if (n - this.hourStart > 3_600_000) { this.hourStart = n; this.callsThisHour = 0; }
    const d = new Date(n).toISOString().slice(0, 10);
    if (d !== this.day) { this.day = d; this.spentToday = 0; }
    if (this.callsThisHour >= this.maxCallsPerHour) throw new Error('ai_rate_limited');
    if (this.dailyBudgetUsd > 0 && this.spentToday >= this.dailyBudgetUsd) throw new Error('ai_daily_budget');
  }

  resolve(model: string): string {
    if (model === ROLE_PARSE) return this.models.parse;
    if (model === ROLE_SENSOR) return this.models.sensor;
    return model;
  }

  // ---------------------------------------------------------------- transports
  private async post(url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<unknown> {
    const r = await this.fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    if (!r.ok) throw new HttpError(r.status, text.slice(0, 500));
    return JSON.parse(text);
  }

  private async viaAnthropic(model: string, system: string, msgs: ChatMessage[], maxTokens: number, t: number): Promise<{ text: string; u: Usage }> {
    const j = await this.post('https://api.anthropic.com/v1/messages', { 'x-api-key': this.keys.anthropic, 'anthropic-version': '2023-06-01' }, {
      model, max_tokens: maxTokens, temperature: 0,
      // the long, stable system prompt (strategy catalog) is cached: repeat parses pay ~5% for it
      system: system ? [{ type: 'text', text: system, ...(system.length > 2000 ? { cache_control: { type: 'ephemeral' } } : {}) }] : undefined,
      messages: msgs.map(m => ({ role: m.role, content: m.content })),
    }, t) as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
    const u = j.usage ?? {};
    return { text: (j.content ?? []).filter(c => c.type === 'text').map(c => c.text ?? '').join(''),
      u: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 } };
  }

  private async viaProxy(model: string, system: string, msgs: ChatMessage[], maxTokens: number, json: boolean, t: number): Promise<{ text: string; u: Usage }> {
    const j = await this.post(`${this.keys.proxyBase}/chat/completions`, { authorization: `Bearer ${this.keys.proxyKey}` }, {
      model, temperature: 0, max_tokens: maxTokens,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...msgs.map(m => ({ role: m.role, content: m.content }))],
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    }, t) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } };
    const u = j.usage ?? {};
    const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
    return { text: j.choices?.[0]?.message?.content ?? '', u: { input: (u.prompt_tokens ?? 0) - cached, output: u.completion_tokens ?? 0, cacheRead: cached, cacheWrite: 0 } };
  }

  private async call(model: string, system: string, msgs: ChatMessage[], maxTokens: number, json: boolean, timeoutMs = this.timeoutMs): Promise<string> {
    const t0 = this.now();
    try {
      const { text, u } = this.provider === 'anthropic' ? await this.viaAnthropic(model, system, msgs, maxTokens, timeoutMs) : await this.viaProxy(model, system, msgs, maxTokens, json, timeoutMs);
      const cost = costUsd(model, u);
      this.usage.calls++; this.usage.costUsd += cost; this.spentToday += cost;
      this.usage.inputTokens += u.input + u.cacheRead + u.cacheWrite; this.usage.outputTokens += u.output;
      const bm = this.usage.byModel[model] ??= { calls: 0, costUsd: 0, avgMs: 0 };
      bm.avgMs = Math.round((bm.avgMs * bm.calls + (this.now() - t0)) / (bm.calls + 1)); bm.calls++; bm.costUsd += cost;
      trackApi(`ai_${this.provider}`, 1, { costUsd: cost });
      this.lastOkAt = this.now(); this.lastError = null;
      this.setState('ok', 'call succeeded');
      return text;
    } catch (e) {
      this.usage.errors++; trackApi(`ai_${this.provider}`, 1, { error: true });
      const status = e instanceof HttpError ? e.status : 0;
      const body = e instanceof HttpError ? e.body : String((e as Error)?.message ?? e);
      const msg = (() => { try { return (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? body; } catch { return body; } })().slice(0, 300);
      this.lastError = `${status || 'net'}: ${msg}`;
      if (/credit balance|insufficient_quota|quota exceeded|billing/i.test(msg)) this.setState('no_credits', msg);
      else if (status === 401 || status === 403) this.setState('auth_error', msg);
      else if (status === 0 || status >= 500 || status === 429) { if (++this.failStreak >= 3) this.setState('down', msg); }
      throw new Error(`ai_${this.provider}_${status || 'net'}`);
    }
  }

  async complete(model: string, messages: ChatMessage[], opts: { json?: boolean; maxTokens?: number; timeoutMs?: number } = {}): Promise<string> {
    if (!this.available()) throw new Error('ai_unavailable');
    if (this.state !== 'ok') {
      if (this.now() < this.nextProbeAt) throw new Error(`ai_${this.state}`);
      this.nextProbeAt = this.now() + PROBE_MS; // this call doubles as the probe
    }
    this.budgetCheck();
    this.callsThisHour++;
    const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
      + (opts.json ? '\n\nReply with a single JSON object only: no prose, no code fences.' : '');
    return this.call(this.resolve(model), system, messages.filter(m => m.role !== 'system'), opts.maxTokens ?? 1200, !!opts.json, opts.timeoutMs);
  }

  /** Cheapest liveness check (sensor model, tiny answer). Used by the 30-min watcher and at start. */
  async probe(): Promise<AiState> {
    if (!this.hasKey()) { this.setState('no_key', 'no key'); return this.state; }
    try { await this.call(this.models.sensor, '', [{ role: 'user', content: 'Reply with: ok' }], 64, false); } catch { /* state set inside */ }
    this.nextProbeAt = this.now() + PROBE_MS;
    return this.state;
  }
  async tick(): Promise<void> {
    if (this.available() && this.state !== 'ok' && this.now() >= this.nextProbeAt) await this.probe();
  }

  view() {
    return {
      provider: this.provider, providers: { proxy: this.hasKey('proxy'), anthropic: this.hasKey('anthropic') },
      state: this.available() ? this.state : (this.hasKey() ? 'disabled' : 'no_key'), up: this.up(), lastError: this.lastError,
      lastOkAt: this.lastOkAt, downSince: this.downSince, nextProbeAt: this.state === 'ok' ? null : this.nextProbeAt, models: this.models,
      limits: { maxCallsPerHour: this.maxCallsPerHour, callsThisHour: this.callsThisHour, dailyBudgetUsd: this.dailyBudgetUsd, spentTodayUsd: Math.round(this.spentToday * 1e4) / 1e4 },
      usage: this.usage,
    };
  }
}
