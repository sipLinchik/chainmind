// Debug: raw model output for a strategy + why the schema rejected it.
import { AiClient, ROLE_PARSE } from '../src/ai/client.ts';
import { systemPrompt, LlmDraftSchema } from '../src/strategy/compile.ts';
const model = process.argv[2]; const text = process.argv[3];
const c = new AiClient({ provider: 'proxy', timeoutMs: 120_000 });
c.configure({ provider: 'proxy', parseModel: model, dailyBudgetUsd: 0 });
const raw = await c.complete(ROLE_PARSE, [{ role: 'system', content: systemPrompt() }, { role: 'user', content: `<strategy>\n${text}\n</strategy>` }], { json: true, maxTokens: 4000, timeoutMs: 90_000 });
console.log(raw);
try { const r = LlmDraftSchema.safeParse(JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim())); console.log(r.success ? 'OK' : JSON.stringify(r.error.issues, null, 1).slice(0, 1500)); } catch (e) { console.log('JSON error', String(e)); }
process.exit(0);
