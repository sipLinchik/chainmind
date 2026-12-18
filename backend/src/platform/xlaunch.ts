// Launch from X (hidden update 1). A user posts: "@<project> $TICKER <strategy in plain words>".
// The platform reads the mention, turns the strategy into a draft agent (creator = the tweet
// author) and replies with a link. The author opens the link, signs in with the same X account
// linked in Privy, checks "how we understood it", picks the starting bank and launches. Nothing is
// spent onchain before the author confirms, so spam mentions cost nothing but a reply.
import type { DB, AgentRow } from '../db.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { createDraft, HttpError } from '../services/agents.ts';
import { getSettings } from './settings.ts';
import { officialConfigured, officialX, stubX, twitterapiX, twitterapiConfigured } from '../data/xapi.ts';
import type { XClient, XMention } from '../data/xapi.ts';
import { alertAdmin } from './usage.ts';
import { kvGet, kvSet } from '../db.ts';

/** Placeholder creator until the tweet author claims the draft (the system program address). */
export const UNCLAIMED_CREATOR = '11111111111111111111111111111111';
/** Unclaimed drafts expire after this. */
export const CLAIM_TTL_MS = 72 * 3_600_000;

export interface ParsedLaunch { ticker: string; name: string; mode: 'burn' | 'holders'; strategy: string }

const STRATEGY_WORDS = /\b(buy|buys|buying|sell|sells|selling|snipe|sniper?|sniping|trade|trades|trading|scalp\w*|sol|take[- ]?profit|tp|sl|stop[- ]?loss|stop|exit|entry|enter|hold|holders?|holding|mcap|market\s?cap|volume|vol|liquidity|liq|dip|dips|pump\w*|bonding|graduat\w*|copy|wallets?|whales?|momentum|breakout|position|size|[0-9.]+\s*x|[0-9.]+\s*%)(?=\W|$)/i;

/** Parses the mention text. Untrusted: it only feeds the same strategy compiler as the web form. */
export function parseLaunchTweet(text: string, projectHandle: string): ParsedLaunch | { error: string } {
  let t = text.replace(/https?:\/\/\S+/g, ' ');
  // leading @mentions (the reply chain) and the project handle anywhere
  t = t.replace(/^(\s*@\w{1,15})+/, ' ').replace(new RegExp(`@${projectHandle.replace(/^@/, '')}\\b`, 'ig'), ' ');
  const tick = t.match(/\$([A-Za-z][A-Za-z0-9]{0,9})\b/);
  if (!tick) return { error: 'add a ticker like $ABC' };
  t = t.replace(tick[0], ' ');
  let name = tick[1].toUpperCase();
  const nm = t.match(/\bname\s*[:=]\s*["“]([^"”\n]{1,32})["”]/i) ?? t.match(/\bname\s*[:=]\s*([^\n,.;|]{1,32}?)\s*[\n,.;|]/i);
  if (nm) { name = nm[1].trim(); t = t.replace(nm[0], ' '); }
  const mode: 'burn' | 'holders' = /\b(holders?\s+mode|mode\s*[:=]?\s*holders?|pay\s+holders)\b/i.test(t) ? 'holders' : 'burn';
  t = t.replace(/\b(launch|deploy|create)\b\s*(an?\s+)?(agent)?\s*:?/i, ' ').replace(/\b(holders?\s+mode|mode\s*[:=]?\s*(holders?|burn)|burn\s+mode)\b/ig, ' ');
  const strategy = t.replace(/\s+/g, ' ').trim();
  if (strategy.length < 10) return { error: 'describe the strategy in plain words after the ticker' };
  // shill replies ("$XYZ to the moon") are not strategies: no draft, no reply
  if (tick[1].toUpperCase() === 'CHAINMIND') return { error: 'platform ticker' };
  if (!STRATEGY_WORDS.test(strategy)) return { error: 'no trading words in the strategy' };
  return { ticker: tick[1].toUpperCase(), name: name.slice(0, 32), mode, strategy: strategy.slice(0, 1000) };
}

export function replyText(kind: 'ready' | 'error', p: { ticker?: string; url?: string; error?: string; withLink: boolean }): string {
  if (kind === 'error') return `Could not read this as an agent: ${p.error}. Example: @chainmind $ABC snipe new pump.fun coins where top 10 hold less than 30%, 0.1 SOL per trade, take profit 2x`;
  return p.withLink
    ? `Your agent $${p.ticker} is ready. Check how we understood the strategy and launch it: ${p.url}`
    : `your trader $${p.ticker} is ready. sign in at usechainmind.xyz with this X account to confirm and launch.`;
}

/** One polling round at a time across all XLauncher instances (loop + admin test tool). */
const xBusy = { on: false };

export class XLauncher {
  db: DB; llm: LlmClient; appUrl: string;
  timer: NodeJS.Timeout | null = null; busy = false;
  constructor(db: DB, llm: LlmClient, publicBaseUrl: string) {
    this.db = db; this.llm = llm;
    this.appUrl = (process.env.APP_URL ?? publicBaseUrl.replace('//api.', '//app.')).replace(/\/$/, '');
  }

  /** Project X handle: env X_PROJECT_HANDLE wins over settings (no '@'). */
  handle(): string { return ((process.env.X_PROJECT_HANDLE ?? '').trim() || getSettings(this.db).xLaunch.projectHandle).replace(/^@/, ''); }

  client(): XClient {
    const c = officialConfigured();
    if (c.read && c.reply) return officialX;
    if (twitterapiConfigured()) return twitterapiX(this.handle(), () => this.sinceTs());
    return this.stub();
  }
  stub(): XClient { return stubX(() => this.takeStub()); }

  /** twitterapi.io cursor: unix seconds; first run starts "now" so old mentions are never answered. */
  private sinceTs(): number {
    const v = kvGet(this.db, 'x_since_ts');
    if (v) return Math.max(0, parseInt(v) - 120);
    const now = Math.floor(Date.now() / 1000); kvSet(this.db, 'x_since_ts', String(now)); return now;
  }

  /** Stub inbox: rows injected by the admin test tool. */
  private takeStub(): XMention[] {
    return (this.db.prepare("SELECT tweet_id id, author_id authorId, author_handle authorHandle, text, created_at createdAt FROM x_mentions WHERE status = 'new' AND origin = 'stub' ORDER BY received_at").all() as unknown as XMention[]);
  }

  start(ms = parseInt(process.env.X_POLL_MS ?? '60000')) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => null), ms);
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** One polling round. Does nothing while the update is off. */
  async tick(): Promise<{ processed: number }> {
    const s = getSettings(this.db);
    if (s.hiddenFeatures.launchFromX === 'off' || xBusy.on) return { processed: 0 };
    xBusy.on = true;
    try {
      const x = this.client();
      let mentions: XMention[];
      try { mentions = await x.mentions(kvGet(this.db, 'x_since_id')); }
      catch (e) { void alertAdmin(this.db, 'x_mentions', `Launch from X: reading mentions failed: ${(e as Error).message}`, 'warn', 6 * 3_600_000); return { processed: 0 }; }
      let n = 0;
      const own = this.handle().toLowerCase();
      for (const m of mentions) {
        if (x.kind !== 'stub') {
          if (x.kind === 'official') kvSet(this.db, 'x_since_id', m.id);
          else kvSet(this.db, 'x_since_ts', String(Math.max(parseInt(kvGet(this.db, 'x_since_ts') ?? '0'), Math.floor(m.createdAt / 1000))));
          const ins = this.db.prepare('INSERT OR IGNORE INTO x_mentions (tweet_id, author_id, author_handle, text, created_at, received_at, origin, status) VALUES (?,?,?,?,?,?,?,\'new\')')
            .run(m.id, m.authorId, m.authorHandle, m.text, m.createdAt, Date.now(), x.kind);
          if (!ins.changes) continue;
          if (m.authorHandle.toLowerCase() === own) { this.mark(m.id, 'ignored', 'own post'); continue; }
          // admin-only stage: public mentions are recorded but not answered (the update stays invisible)
          const testers = (process.env.X_TEST_AUTHOR_IDS ?? '').split(',').map(v => v.trim()).filter(Boolean);
          if (s.hiddenFeatures.launchFromX === 'admin' && !testers.includes(m.authorId)) { this.mark(m.id, 'ignored', 'admin-only stage'); continue; }
        }
        await this.process(x, m).catch(e => this.mark(m.id, 'failed', String((e as Error).message).slice(0, 200)));
        n++;
      }
      // admin test mentions (origin 'stub') keep working next to a real reader; their replies are never posted
      if (x.kind !== 'stub') for (const m of this.takeStub()) { await this.process(this.stub(), m).catch(e => this.mark(m.id, 'failed', String((e as Error).message).slice(0, 200))); n++; }
      return { processed: n };
    } finally { xBusy.on = false; }
  }

  private mark(id: string, status: string, note: string | null, agentId: string | null = null) {
    this.db.prepare('UPDATE x_mentions SET status = ?, note = ?, agent_id = COALESCE(?, agent_id) WHERE tweet_id = ?').run(status, note, agentId, id);
  }

  private async reply(x: XClient, m: XMention, text: string) {
    try {
      const r = await x.reply(m.id, text);
      // queued: reply_mode 'queue', reply_id NULL until the relay reports the posted reply
      if (x.kind === 'twitterapi') { this.db.prepare("UPDATE x_mentions SET reply_text = ?, reply_id = NULL, reply_mode = 'queue', reply_cost_usd = ? WHERE tweet_id = ?").run(text, r.costUsd, m.id); return; }
      this.db.prepare('UPDATE x_mentions SET reply_text = ?, reply_id = ?, reply_mode = ?, reply_cost_usd = ? WHERE tweet_id = ?').run(text, r.id, x.kind, r.costUsd, m.id);
    } catch (e) {
      this.db.prepare('UPDATE x_mentions SET reply_text = ?, reply_mode = ?, reply_error = ? WHERE tweet_id = ?').run(text, x.kind, String((e as Error).message).slice(0, 200), m.id);
      void alertAdmin(this.db, 'x_reply', `Launch from X: reply failed: ${(e as Error).message}`, 'warn', 3_600_000);
    }
  }

  async process(x: XClient, m: XMention): Promise<AgentRow | null> {
    const s = getSettings(this.db);
    const handle = this.handle();
    const day = Date.now() - 86_400_000;
    const recent = (this.db.prepare("SELECT COUNT(*) n FROM x_mentions WHERE author_id = ? AND status = 'draft' AND received_at > ?").get(m.authorId, day) as { n: number }).n;
    if (recent >= s.xLaunch.maxDraftsPerAuthorPerDay) { this.mark(m.id, 'ignored', 'daily limit for this author'); return null; }
    const p = parseLaunchTweet(m.text, handle);
    // unreadable mentions get no reply at all: most mentions are just talk, a hint to each would be spam
    if ('error' in p) { this.mark(m.id, 'ignored', p.error); return null; }
    const a = await createDraft(this.db, this.llm, { strategy: p.strategy, name: p.name, ticker: p.ticker, mode: p.mode, creatorWallet: UNCLAIMED_CREATOR,
      description: `Launched from X by @${m.authorHandle}`, source: 'x', x: { authorId: m.authorId, handle: m.authorHandle, tweetId: m.id } });
    this.mark(m.id, 'draft', null, a.id);
    await this.reply(x, m, replyText('ready', { ticker: p.ticker, url: `${this.appUrl}/agent/${a.id}`, withLink: s.xLaunch.replyWithLink }));
    return a;
  }
}

/** The tweet author takes over the draft: same X account (linked in Privy) as the tweet. */
export function claimXDraft(db: DB, a: AgentRow, user: { id: string; wallet: string; x_id: string | null }): AgentRow {
  if (a.source !== 'x' || a.status !== 'draft') throw new HttpError(409, 'nothing to claim');
  if (a.owner_user_id && a.owner_user_id !== user.id) throw new HttpError(409, 'already claimed');
  if (Date.now() - a.created_at > CLAIM_TTL_MS) throw new HttpError(410, 'this draft expired: post a new tweet');
  if (!user.x_id) throw new HttpError(403, 'link your X account first');
  if (user.x_id !== a.x_author_id) throw new HttpError(403, `only @${a.x_author_handle} can launch this agent`);
  db.prepare('UPDATE agents SET owner_user_id = ?, creator_wallet = ?, updated_at = ? WHERE id = ?').run(user.id, user.wallet, Date.now(), a.id);
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(a.id) as unknown as AgentRow;
}
