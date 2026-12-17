// The platform's single AI client (proxy or Anthropic, admin-switchable). Settings are applied by the
// platform job loop; state changes (provider down / back) land in the admin journal and Telegram.
import { AiClient } from './client.ts';
import type { DB } from '../db.ts';
import { alertAdmin } from '../platform/usage.ts';

export const ai = new AiClient();

export function wireAiAlerts(db: DB) {
  ai.onStateChange = (from, to, detail) => {
    if (to === 'ok') void alertAdmin(db, 'ai_state', `AI is back (${ai.provider}): ${from} -> ok. Strategy parsing and AI checks run on the model again.`, 'info', 0);
    else void alertAdmin(db, 'ai_state', `AI is down (${ai.provider}): ${to}. ${detail.slice(0, 200)} Strategies use the built-in parser, AI checks answer "unavailable" (veto). Auto re-check.`, 'warn', 3 * 3_600_000);
  };
}
