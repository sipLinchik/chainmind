// OpenRouter adapter (one key, many models). Without OPENROUTER_API_KEY every call reports
// "unavailable" and callers fall back to deterministic logic.
import { config } from '../config.ts';

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface LlmClient {
  available(): boolean;
  /** Returns raw text of the first choice. Must be parsed/validated by the caller. */
  complete(model: string, messages: ChatMessage[], opts?: { json?: boolean; maxTokens?: number; timeoutMs?: number }): Promise<string>;
}

import { trackApi } from '../platform/usage.ts';

let callsThisHour = 0;
let hourStart = Date.now();
let limitPerHour = config.aiMaxCallsPerHour;
/** Admin setting (no redeploy): max AI calls per hour. */
export function setAiLimit(n: number) { limitPerHour = n; }
export const aiUsage = { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 };

export const openRouter: LlmClient = {
  available: () => !!config.openrouterKey,
  async complete(model, messages, opts = {}) {
    if (!config.openrouterKey) throw new Error('ai_unavailable');
    if (Date.now() - hourStart > 3_600_000) { hourStart = Date.now(); callsThisHour = 0; }
    if (callsThisHour >= limitPerHour) throw new Error('ai_rate_limited');
    callsThisHour++;
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.openrouterKey}`, 'content-type': 'application/json', 'x-title': 'Chainmind' },
      body: JSON.stringify({
        model, messages, temperature: 0, max_tokens: opts.maxTokens ?? 1200,
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
        usage: { include: true },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) { trackApi('openrouter', 1, { error: true }); throw new Error(`openrouter_${r.status}`); }
    const j = await r.json() as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number } };
    aiUsage.calls++;
    aiUsage.promptTokens += j.usage?.prompt_tokens ?? 0;
    aiUsage.completionTokens += j.usage?.completion_tokens ?? 0;
    aiUsage.costUsd += j.usage?.cost ?? 0;
    trackApi('openrouter', 1, { costUsd: j.usage?.cost ?? 0 });
    return j.choices?.[0]?.message?.content ?? '';
  },
};
