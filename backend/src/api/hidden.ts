// Routes of the three hidden updates. Every route checks visibility first and answers 404 exactly
// like an unknown route while the update is off (or admin-only and the request is not admin).
// Their OpenAPI tags (forks, private-agents, launch-from-x) are filtered out of /docs/json then.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DB, AgentRow } from '../db.ts';
import { getAgent, logDecision } from '../db.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { createDraft, agentView, HttpError } from '../services/agents.ts';
import type { Visible } from '../platform/features.ts';
import type { UserRow } from '../platform/auth.ts';
import { getSettings, audit } from '../platform/settings.ts';
import { tierFor } from '../platform/token.ts';
import { RoutedTrader, privateTrader } from '../engine/privateTrader.ts';
import { makeTrader } from '../engine/trader.ts';
import { rulesOf } from '../engine/runner.ts';
import { XLauncher, claimXDraft, CLAIM_TTL_MS } from '../platform/xlaunch.ts';
import { officialConfigured, X_PRICES } from '../data/xapi.ts';

const js = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-7', unrepresentable: 'any' }) as Record<string, unknown>;
const IdP = z.object({ id: z.string().min(1).max(64) });
const sec = [{ user: [] }];
const adm = [{ admin: [] }];

/** Tier limit for private agents: Everyone 1, Holder 3, Pro unlimited (admin-editable). Stopped ones do not count. */
export async function assertPrivateLimit(db: DB, userId: string, exceptId?: string) {
  const tier = await tierFor(db, userId);
  if (tier.privateAgents == null) return;
  const used = (db.prepare("SELECT COUNT(*) n FROM agents WHERE owner_user_id = ? AND mode = 'private' AND status IN ('live','launching') AND id != ?").get(userId, exceptId ?? '') as { n: number }).n;
  if (used >= tier.privateAgents) throw new HttpError(403, `your tier (${tier.name}) allows ${tier.privateAgents} running private agent${tier.privateAgents === 1 ? '' : 's'}: stop one first`);
}

export interface HiddenDeps {
  db: DB; llm: LlmClient;
  vis: (req: FastifyRequest) => Visible;
  mustAgentFor: (req: FastifyRequest, id: string) => AgentRow;
  creatorOf: (req: FastifyRequest) => { user: UserRow | null; admin: boolean };
  mustOwn: (req: FastifyRequest, a: AgentRow) => { user: UserRow | null; admin: boolean };
  isAdmin: (req: FastifyRequest) => boolean;
  /** tests inject a launcher with a fake X client */
  xLauncher?: XLauncher;
}

interface TreeNode { id: string; name: string; ticker: string; status: string; creatorWallet: string; agentAccount: string | null; royaltyBps: number; children: TreeNode[] }

export async function registerHidden(app: FastifyInstance, d: HiddenDeps) {
  const { db, llm, vis } = d;
  const need = (req: FastifyRequest, f: keyof Visible) => { if (!vis(req)[f]) throw new HttpError(404, 'not found'); };

  // ------------------------------------------------------------------ Fork & royalties
  const ForkBody = z.object({
    strategy: z.string().min(3).max(4000).optional().describe('Edited strategy; default = the original strategy text'),
    name: z.string().min(1).max(32), ticker: z.string().regex(/^[A-Za-z0-9]{1,10}$/),
    description: z.string().max(500).optional(), imageUrl: z.string().url().max(300).optional(),
    mode: z.enum(['burn', 'holders']),
    expectRulesHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).strict();
  app.post('/v1/agents/:id/fork', { schema: { tags: ['forks'], summary: 'Fork the strategy of a live agent into a new agent draft (own coin, own edits). The author of the original gets a share of the fork creator fees forever (admin: forkRoyaltyBps); the link original -> fork is written onchain (parent field of the agent account).', security: sec, params: js(IdP), body: js(ForkBody) } },
    async (req, reply) => {
      need(req, 'forkRoyalties');
      const parent = d.mustAgentFor(req, IdP.parse(req.params).id);
      if (parent.status !== 'live' || parent.mode === 'private') throw new HttpError(400, 'only a live agent with a coin can be forked');
      const c = d.creatorOf(req);
      if (!c.user) throw new HttpError(400, 'sign in to fork');
      const b = ForkBody.parse(req.body);
      const tier = await tierFor(db, c.user.id);
      const a = await createDraft(db, llm, { ...b, strategy: b.strategy ?? parent.strategy_text, creatorWallet: c.user.wallet, ownerUserId: c.user.id, platformFeeBps: tier.platformFeeBps, parentId: parent.id });
      return reply.status(201).send(agentView(db, a, vis(req)));
    });

  app.get('/v1/agents/:id/tree', { schema: { tags: ['forks'], summary: 'Fork tree: the chain of originals up to the root and every fork below (each fork is linked onchain to its parent agent account)', params: js(IdP) } },
    async (req) => {
      need(req, 'forkRoyalties');
      const a = d.mustAgentFor(req, IdP.parse(req.params).id);
      const node = (r: AgentRow): Omit<TreeNode, 'children'> => ({ id: r.id, name: r.name, ticker: r.ticker, status: r.status, creatorWallet: r.creator_wallet, agentAccount: r.agent_pda, royaltyBps: r.royalty_bps });
      const ancestors: Omit<TreeNode, 'children'>[] = [];
      let cur = a; const seen = new Set([a.id]);
      while (cur.parent_id && ancestors.length < 20) {
        const p = getAgent(db, cur.parent_id); if (!p || seen.has(p.id)) break;
        seen.add(p.id); ancestors.unshift(node(p)); cur = p;
      }
      const kids = (id: string, depth: number): TreeNode[] => depth > 6 ? [] : (db.prepare("SELECT * FROM agents WHERE parent_id = ? AND status != 'draft' AND hidden = 0 ORDER BY created_at").all(id) as unknown as AgentRow[])
        .map(k => ({ ...node(k), children: kids(k.id, depth + 1) }));
      return { ancestors, agent: { ...node(a), children: kids(a.id, 0) } };
    });

  // ------------------------------------------------------------------ Private Agents
  app.get('/v1/private/limits', { schema: { tags: ['private-agents'], summary: 'Private agents of the signed-in user: tier limit, used, fee per trade', security: sec } }, async (req) => {
    need(req, 'privateAgents');
    const c = d.creatorOf(req); if (!c.user) throw new HttpError(400, 'sign in first');
    const tier = await tierFor(db, c.user.id);
    const used = (db.prepare("SELECT COUNT(*) n FROM agents WHERE owner_user_id = ? AND mode = 'private' AND status IN ('live','launching')").get(c.user.id) as { n: number }).n;
    return { tier: tier.name, limit: tier.privateAgents, used, feeBps: getSettings(db).privateAgentFeeBps };
  });

  const StopBody = z.object({ closePositions: z.boolean().default(true).describe('Sell open positions back to SOL first (default)') }).strict();
  app.post('/v1/agents/:id/stop', { schema: { tags: ['private-agents'], summary: 'Stop a private agent for good. Its rules cannot be changed; to trade differently create a new agent. Funds stay in your wallet.', security: sec, params: js(IdP), body: js(StopBody) } },
    async (req) => {
      need(req, 'privateAgents');
      const a = d.mustAgentFor(req, IdP.parse(req.params).id);
      if (a.mode !== 'private') throw new HttpError(400, 'only private agents can be stopped');
      d.mustOwn(req, a);
      if (a.status === 'stopped') return agentView(db, a, vis(req));
      const b = StopBody.parse(req.body ?? {});
      db.prepare("UPDATE agents SET status = 'stopped', run_state = 'stopped', stopped_at = ?, updated_at = ? WHERE id = ?").run(Date.now(), Date.now(), a.id);
      const sold: { mint: string; lamports: string; tx: string | null; error?: string }[] = [];
      if (b.closePositions) {
        const trader = new RoutedTrader(makeTrader(db), privateTrader(db));
        const slip = rulesOf(a).limits.slippageBps;
        for (const p of db.prepare("SELECT * FROM positions WHERE agent_id = ? AND status = 'open'").all(a.id) as unknown as { id: number; mint: string; symbol: string | null; qty: string; cost_lamports: number }[]) {
          try {
            const f = await trader.sell(a, p.mint, BigInt(p.qty), slip);
            db.prepare("UPDATE positions SET status = 'closed', closed_at = ?, exit_lamports = ?, close_tx = ?, close_reason = 'Agent stopped by the owner' WHERE id = ?").run(Date.now(), Number(f.lamports), f.tx, p.id);
            const pnl = Number(f.lamports) - p.cost_lamports;
            logDecision(db, a.id, 'sell', `Agent stopped by the owner. PnL ${pnl >= 0 ? '+' : '-'}${(Math.abs(pnl) / 1e9).toFixed(4)} SOL`, { mint: p.mint, symbol: p.symbol ?? undefined, tx: f.tx ?? undefined });
            sold.push({ mint: p.mint, lamports: f.lamports.toString(), tx: f.tx });
          } catch (e) { sold.push({ mint: p.mint, lamports: '0', tx: null, error: String((e as Error).message).slice(0, 120) }); }
        }
      }
      logDecision(db, a.id, 'wait', 'Stopped by the owner. Rules stay onchain unchanged; the agent does not trade any more.');
      return { ...agentView(db, getAgent(db, a.id)!, vis(req)), closed: sold };
    });

  // ------------------------------------------------------------------ Launch from X
  const launcher = d.xLauncher ?? new XLauncher(db, llm, process.env.PUBLIC_BASE_URL ?? 'https://api.usechainmind.xyz');
  app.post('/v1/agents/:id/claim', { schema: { tags: ['launch-from-x'], summary: 'Take over an agent draft created from your tweet: the signed-in user must have the same X account linked (Privy). Then launch it as usual.', security: sec, params: js(IdP) } },
    async (req) => {
      need(req, 'launchFromX');
      const a = d.mustAgentFor(req, IdP.parse(req.params).id);
      const c = d.creatorOf(req); if (!c.user) throw new HttpError(400, 'sign in first');
      return agentView(db, claimXDraft(db, a, c.user), vis(req));
    });

  app.get('/v1/admin/x', { schema: { tags: ['launch-from-x'], summary: 'Launch from X: adapter (official / stub), prices, recent mentions and replies', security: adm } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    need(req, 'launchFromX');
    const conf = officialConfigured();
    return { adapter: launcher.client().kind, official: conf, handle: launcher.handle(), prices: X_PRICES, settings: getSettings(db).xLaunch,
      mentions: db.prepare('SELECT * FROM x_mentions ORDER BY received_at DESC LIMIT 100').all() };
  });

  // Reply queue (twitterapi adapter): the server never posts to X. The agency relay (deploy/x-reply-relay.sh)
  // takes pending replies, posts them with the project account and reports the reply id back.
  const replyView = (r: { tweet_id: string; author_handle: string; reply_text: string; agent_id: string | null; reply_id: string | null; reply_error: string | null; received_at: number }) => ({
    id: r.tweet_id, inReplyTo: r.tweet_id, authorHandle: r.author_handle, text: r.reply_text,
    draftUrl: r.agent_id ? `${launcher.appUrl}/agent/${r.agent_id}` : null, status: r.reply_id ? 'sent' : r.reply_error ? 'failed' : 'pending',
    replyId: r.reply_id, error: r.reply_error, receivedAt: r.received_at,
  });
  const RepliesQ = z.object({ status: z.enum(['pending', 'sent', 'failed', 'all']).default('pending') });
  app.get('/v1/admin/x/replies', { schema: { tags: ['launch-from-x'], summary: 'Reply queue for the agency relay: pending = to be posted (text, tweet to answer, draft link)', security: adm, querystring: js(RepliesQ) } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    const q = RepliesQ.parse(req.query ?? {});
    const where = { pending: 'reply_id IS NULL AND reply_error IS NULL', sent: 'reply_id IS NOT NULL', failed: 'reply_id IS NULL AND reply_error IS NOT NULL', all: '1=1' }[q.status];
    const rows = db.prepare(`SELECT * FROM x_mentions WHERE reply_mode = 'queue' AND ${where} ORDER BY received_at LIMIT 50`).all() as unknown as Parameters<typeof replyView>[0][];
    return { replies: rows.map(replyView) };
  });
  const SentBody = z.object({ reply_id: z.string().regex(/^\d{1,25}$/) }).strict();
  const FailBody = z.object({ error: z.string().min(1).max(200) }).strict();
  const TweetP = z.object({ id: z.string().min(1).max(32) });
  app.post('/v1/admin/x/replies/:id/sent', { schema: { tags: ['launch-from-x'], summary: 'Relay: the reply was posted (reply_id = id of our reply tweet)', security: adm, params: js(TweetP), body: js(SentBody) } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    const { id } = TweetP.parse(req.params); const b = SentBody.parse(req.body);
    const r = db.prepare("UPDATE x_mentions SET reply_id = ?, reply_error = NULL WHERE tweet_id = ? AND reply_mode = 'queue'").run(b.reply_id, id);
    if (!r.changes) throw new HttpError(404, 'reply not found');
    audit(db, 'admin', 'x.reply_sent', { id, replyId: b.reply_id });
    return { ok: true };
  });
  app.post('/v1/admin/x/replies/:id/failed', { schema: { tags: ['launch-from-x'], summary: 'Relay: posting failed for good (the reply leaves the pending queue)', security: adm, params: js(TweetP), body: js(FailBody) } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    const { id } = TweetP.parse(req.params); const b = FailBody.parse(req.body);
    const r = db.prepare("UPDATE x_mentions SET reply_error = ? WHERE tweet_id = ? AND reply_mode = 'queue' AND reply_id IS NULL").run(b.error, id);
    if (!r.changes) throw new HttpError(404, 'reply not found');
    return { ok: true };
  });

  // The signed-in user's drafts made from their tweets (same X account), so "sign in at usechainmind.xyz" leads to them.
  app.get('/v1/me/x-drafts', { schema: { tags: ['launch-from-x'], summary: 'Drafts created from your tweets that you can still confirm and launch', security: sec } }, async (req) => {
    need(req, 'launchFromX');
    const c = d.creatorOf(req);
    if (!c.user?.x_id) return { drafts: [] };
    const rows = db.prepare("SELECT id, name, ticker, x_author_handle, x_tweet_id, created_at FROM agents WHERE source = 'x' AND status = 'draft' AND x_author_id = ? AND created_at > ? AND (owner_user_id IS NULL OR owner_user_id = ?) ORDER BY created_at DESC LIMIT 10")
      .all(c.user.x_id, Date.now() - CLAIM_TTL_MS, c.user.id) as unknown as { id: string; name: string; ticker: string; x_author_handle: string; x_tweet_id: string; created_at: number }[];
    return { drafts: rows.map(r => ({ id: r.id, name: r.name, ticker: r.ticker, authorHandle: r.x_author_handle, tweetId: r.x_tweet_id, createdAt: r.created_at })) };
  });
  const MentionBody = z.object({ authorId: z.string().min(1).max(32), authorHandle: z.string().min(1).max(16), text: z.string().min(1).max(1000) }).strict();
  app.post('/v1/admin/x/mention', { schema: { tags: ['launch-from-x'], summary: 'Stub adapter only (no X keys): inject a test mention and process it now, exactly like a real one', security: adm, body: js(MentionBody) } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    need(req, 'launchFromX');
    if (launcher.client().kind === 'official') throw new HttpError(409, 'X keys are configured: post a real tweet instead');
    const b = MentionBody.parse(req.body);
    const id = `stub${Date.now()}`;
    db.prepare("INSERT INTO x_mentions (tweet_id, author_id, author_handle, text, created_at, received_at, origin, status) VALUES (?,?,?,?,?,?,'stub','new')").run(id, b.authorId, b.authorHandle, b.text, Date.now(), Date.now());
    audit(db, 'admin', 'x.test_mention', b);
    await launcher.tick();
    return db.prepare('SELECT * FROM x_mentions WHERE tweet_id = ?').get(id);
  });
  const LinkBody = z.object({ wallet: z.string().min(32).max(44), xId: z.string().min(1).max(32), xHandle: z.string().min(1).max(16) }).strict();
  app.post('/v1/admin/x/link', { schema: { tags: ['launch-from-x'], summary: 'Stub adapter only: link a test X account to a user (Privy does this for real users)', security: adm, body: js(LinkBody) } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    need(req, 'launchFromX');
    if (launcher.client().kind === 'official') throw new HttpError(409, 'X keys are configured: users link X through Privy');
    const b = LinkBody.parse(req.body);
    const r = db.prepare('UPDATE users SET x_id = ?, x_handle = ? WHERE wallet = ?').run(b.xId, b.xHandle, b.wallet);
    if (!r.changes) throw new HttpError(404, 'user not found');
    audit(db, 'admin', 'x.test_link', b);
    return { ok: true };
  });
}
