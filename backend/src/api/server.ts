// Internal API (documented with OpenAPI at /docs and /openapi.json). The frontend is a thin
// client over these endpoints and can be rebuilt from scratch against this contract.
import Fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { z } from 'zod';
import type { DB, AgentRow } from '../db.ts';
import { getAgent } from '../db.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { compileStrategy } from '../strategy/compile.ts';
import { METRICS, SENSORS, UNIVERSES } from '../strategy/catalog.ts';
import { config, availableSources } from '../config.ts';
import { createDraft, updateDraft, launchAgent, agentView, verifyOnchain, HttpError } from '../services/agents.ts';
import { housekeepAll } from '../engine/housekeeping.ts';
import { bearer, readSession } from '../platform/auth.ts';
import type { UserRow, LoginGuard } from '../platform/auth.ts';
import { registerPlatform } from './platform.ts';
import { getSettings, featureVisible } from '../platform/settings.ts';
import { tierFor } from '../platform/token.ts';
import { mustWallet, walletKeypair, logWalletEvent } from '../platform/portfolio.ts';
import { solBalance, transferSol } from '../chain/wallet.ts';
import { explorerTx, executor, hasExecutor } from '../chain/conn.ts';
import { registerUploads } from './uploads.ts';
import { registerHidden, assertPrivateLimit } from './hidden.ts';
import { registerDocs } from './docs.ts';
import { registerProofs } from './proofs.ts';
import { registerHive } from './hive.ts';
import { proofOfMind } from '../proof/mind.ts';
import type { AiInfo } from '../proof/mind.ts';
import { visibleFor, hasAdminSession, registerOpenApiFilter } from '../platform/features.ts';
import { deepHealth } from '../platform/monitor.ts';
import { PRIVATE_RESERVE } from '../engine/privateTrader.ts';
import { learningCompile } from '../learn/learn.ts';
import { registerLearning } from './learning.ts';

const js = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-7', unrepresentable: 'any' }) as Record<string, unknown>;

const StrategyText = z.string().min(3).max(4000).describe('Strategy in plain words (EN/RU). Untrusted text: it can only select predefined rule blocks.');
const SelfLearning = z.boolean().optional().describe('Self-learning trader: tunes its own filters, take profit / stop and size inside corridors fixed onchain with the rules (default off)');
const CompileBody = z.object({ text: StrategyText, selfLearning: SelfLearning }).strict();
const AgentCreateBody = z.object({
  strategy: StrategyText,
  name: z.string().min(1).max(32), ticker: z.string().regex(/^[A-Za-z0-9]{1,10}$/),
  description: z.string().max(500).optional(), imageUrl: z.string().url().max(300).optional(),
  mode: z.enum(['burn', 'holders', 'private']).describe('Coin mode, fixed at launch: burn = buyback & burn, holders = SOL payouts to holders, private = no coin'),
  creatorWallet: z.string().min(32).max(44).optional().describe('Ignored for signed-in users (the login wallet is the creator); required with the admin API token'),
  walletId: z.string().min(1).max(64).optional(),
  expectRulesHash: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('rulesHash from /v1/strategy/compile the user approved: 409 if the strategy now reads differently'),
  selfLearning: SelfLearning,
}).strict();
const LaunchBody = z.object({
  walletId: z.string().min(1).max(64).describe('Portfolio wallet that pays the starting bank'),
  bankLamports: z.coerce.number().int().positive().describe('Starting bank (min from admin settings, default 0.1 SOL)'),
}).strict();
const AgentPatchBody = AgentCreateBody.omit({ creatorWallet: true }).partial().strict();
const IdParams = z.object({ id: z.string().min(1).max(64) });
const ListQuery = z.object({ status: z.enum(['draft', 'launching', 'live', 'failed']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
const DecisionsQuery = z.object({ before: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).default(100), action: z.enum(['buy', 'sell', 'skip', 'wait', 'error']).optional() });
const ErrorSchema = { type: 'object', properties: { error: { type: 'string' } } };

export interface ApiDeps { db: DB; llm: LlmClient; publicBaseUrl: string; uploadsDir?: string; adminGuard?: LoginGuard }

export async function buildServer(deps: ApiDeps): Promise<FastifyInstance> {
  const { db, llm } = deps;
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, trustProxy: true });
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: { title: 'Chainmind internal API', version: '0.1.0', description: 'AI agents with their minds onchain. All amounts in lamports unless stated. Errors: {"error": "..."}.' },
      servers: [{ url: deps.publicBaseUrl }],
      tags: [{ name: 'meta' }, { name: 'auth' }, { name: 'strategy' }, { name: 'agents' }, { name: 'portfolio' }, { name: 'token' }, { name: 'copy' }, { name: 'platform' }, { name: 'admin' }, { name: 'docs' }, { name: 'forks' }, { name: 'private-agents' }, { name: 'launch-from-x' }],
      components: { securitySchemes: {
        user: { type: 'http', scheme: 'bearer', description: 'User session from /v1/auth/siws or /v1/auth/privy' },
        admin: { type: 'http', scheme: 'bearer', description: 'Admin session from /v1/admin/login (or ADMIN_API_TOKEN for scripts)' },
      } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    if (err instanceof z.ZodError) return reply.status(400).send({ error: err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const e = err as { validation?: unknown; statusCode?: number; message: string };
    if (e.validation) return reply.status(400).send({ error: e.message });
    return reply.status(e.statusCode && e.statusCode < 500 ? e.statusCode : 500).send({ error: e.statusCode && e.statusCode < 500 ? e.message : 'internal error' });
  });

  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'not found' }));
  registerOpenApiFilter(app, db);
  const vis = (req: FastifyRequest) => visibleFor(db, req);
  /**
   * Public agent lookup. Private agents: only their owner (or an admin) and only while the update
   * is visible. X drafts: only while Launch from X is visible.
   */
  const mustAgentFor = (req: FastifyRequest, id: string): AgentRow => {
    const a = getAgent(db, id);
    if (!a) throw new HttpError(404, 'agent not found');
    const v = vis(req);
    // the official $CHAINMIND trader follows its update switch (admin mode: admin session only)
    if (a.official ? !v.chainmindTrader : a.learning ? !v.selfLearning : a.hidden) throw new HttpError(404, 'agent not found');
    if (a.mode === 'private') {
      if (!v.privateAgents) throw new HttpError(404, 'agent not found');
      const s = readSession(bearer(req.headers.authorization));
      const own = s?.kind === 'user' && (a.owner_user_id === s.uid);
      if (!own && !hasAdminSession(req)) throw new HttpError(404, 'agent not found');
    }
    if (a.source === 'x' && a.status === 'draft' && !v.launchFromX) throw new HttpError(404, 'agent not found');
    return a;
  };
  const mustAgent = (id: string): AgentRow => { const a = getAgent(db, id); if (!a || a.hidden) throw new HttpError(404, 'agent not found'); return a; };
  const isAdmin = (req: FastifyRequest) => {
    const t = bearer(req.headers.authorization);
    return (!!config.adminToken && t === config.adminToken) || readSession(t)?.kind === 'admin';
  };
  const requireAdmin = (req: FastifyRequest) => { if (!isAdmin(req)) throw new HttpError(401, 'admin login required'); };
  /** Creating / editing / launching agents needs a signed-in user (Privy or wallet signature); the admin token may act for scripts. */
  const creatorOf = (req: FastifyRequest): { user: UserRow | null; admin: boolean } => {
    if (isAdmin(req)) return { user: null, admin: true };
    const s = readSession(bearer(req.headers.authorization));
    const u = s?.kind === 'user' ? db.prepare('SELECT * FROM users WHERE id = ?').get(s.uid) as UserRow | undefined : undefined;
    if (!u) throw new HttpError(401, 'sign in first');
    return { user: u, admin: false };
  };
  const mustOwn = (req: FastifyRequest, a: AgentRow) => {
    const c = creatorOf(req);
    if (!c.admin && a.owner_user_id !== c.user!.id && a.creator_wallet !== c.user!.wallet) throw new HttpError(403, 'only the creator can do this');
    return c;
  };

  app.get('/v1/health', { schema: { tags: ['meta'], summary: 'Liveness' } }, async () => ({ ok: true, cluster: config.cluster, execution: config.executionMode }));
  app.get('/v1/health/deep', { schema: { tags: ['admin'], summary: 'Watchdog view: agent loop freshness, DB, service wallet balances vs alert thresholds, API rate limiter queues', security: [{ admin: [] }] } },
    async (req) => {
      if (!hasAdminSession(req)) throw new HttpError(401, 'admin token required');
      return deepHealth(db);
    });

  app.get('/v1/meta', { schema: { tags: ['meta'], summary: 'Cluster, program id, data sources available now, rule block catalog' } }, async () => ({
    cluster: config.cluster, programId: config.programId, execution: config.executionMode,
    dataSources: availableSources(), universes: UNIVERSES,
    metrics: Object.values(METRICS).map(m => ({ id: m.id, label: m.label, unit: m.unit, scope: m.scope, available: m.sources.some(s => availableSources()[s]) })),
    sensors: Object.values(SENSORS).map(s => ({ id: s.id, label: s.label, question: s.question })),
    examples: [
      'Snipe new pump.fun coins where bundle is less than 20% and top 10 hold less than 30%. 0.1 SOL per trade, take profit at 2x, stop loss 30%',
      'Buy coins called by an X account older than one year',
      'Find wallets linked to the caller and skip if they already bought',
    ],
  }));

  app.post('/v1/strategy/compile', { schema: { tags: ['strategy'], summary: 'Strategy text -> rules preview ("how we understood it" + what cannot run and its replacement). Nothing is stored.', body: js(CompileBody), response: { 400: ErrorSchema } } },
    async (req) => {
      const { text, selfLearning } = CompileBody.parse(req.body);
      const c0 = await compileStrategy(text, { llm });
      const c = selfLearning && vis(req).selfLearning ? learningCompile(c0, text) : c0;
      return { understood: c.understood, notExecutable: c.unsupported, defaults: c.defaults, rules: c.rules, parser: c.engine, onchain: c.onchain };
    });

  app.post('/v1/agents', { schema: { tags: ['agents'], summary: 'Create an agent draft (editable until launch). Signed-in user = creator; the platform fee share comes from the creator tier.', security: [{ user: [] }], body: js(AgentCreateBody), response: { 201: { type: 'object', additionalProperties: true }, 400: ErrorSchema } } },
    async (req, reply) => {
      const c = creatorOf(req);
      const b = AgentCreateBody.parse(req.body);
      if (b.mode === 'private' && !vis(req).privateAgents) throw new HttpError(400, 'mode must be burn or holders');
      const creatorWallet = c.user ? c.user.wallet : b.creatorWallet;
      if (!creatorWallet) throw new HttpError(400, 'creatorWallet is required with the admin token');
      const tier = c.user ? await tierFor(db, c.user.id) : null;
      if (b.mode === 'private') {
        if (!c.user) throw new HttpError(400, 'a private agent belongs to a signed-in user');
        if (!b.walletId) throw new HttpError(400, 'choose the portfolio wallet the agent will trade');
        mustWallet(db, c.user.id, b.walletId);
        await assertPrivateLimit(db, c.user.id);
      }
      const a = await createDraft(db, llm, { ...b, creatorWallet, ownerUserId: c.user?.id ?? null, platformFeeBps: tier?.platformFeeBps, walletId: b.mode === 'private' ? b.walletId : null,
        selfLearning: !!b.selfLearning && vis(req).selfLearning });
      return reply.status(201).send(agentView(db, a, vis(req)));
    });

  app.get('/v1/agents', { schema: { tags: ['agents'], summary: 'List agents (newest first)', querystring: js(ListQuery) } }, async (req) => {
    const q = ListQuery.parse(req.query);
    const rows = (q.status
      ? db.prepare("SELECT * FROM agents WHERE hidden = 0 AND mode != 'private' AND status = ? AND status != 'draft' ORDER BY created_at DESC LIMIT ?").all(q.status, q.limit)
      : db.prepare("SELECT * FROM agents WHERE hidden = 0 AND mode != 'private' AND status != 'draft' ORDER BY created_at DESC LIMIT ?").all(q.limit)) as unknown as AgentRow[];
    const v = vis(req);
    return { agents: rows.map(r => agentView(db, r, v)) };
  });

  app.get('/v1/agents/mine', { schema: { tags: ['agents'], summary: 'Agents (incl. drafts) of the signed-in user', security: [{ user: [] }] } }, async (req) => {
    const c = creatorOf(req);
    if (!c.user) return { agents: [] };
    const v = vis(req);
    const rows = (db.prepare('SELECT * FROM agents WHERE owner_user_id = ? OR creator_wallet = ? ORDER BY created_at DESC LIMIT 100').all(c.user.id, c.user.wallet) as unknown as AgentRow[])
      .filter(r => (r.mode !== 'private' || v.privateAgents) && (!r.learning || v.selfLearning) && (r.source !== 'x' || r.status !== 'draft' || v.launchFromX));
    return { agents: rows.map(r => agentView(db, r, v)) };
  });

  app.get('/v1/agents/:id', { schema: { tags: ['agents'], summary: 'Agent page data', params: js(IdParams), response: { 404: ErrorSchema } } },
    async (req) => agentView(db, mustAgentFor(req, IdParams.parse(req.params).id), vis(req)));

  app.patch('/v1/agents/:id', { schema: { tags: ['agents'], summary: 'Edit a draft (strategy text and coin fields). Rejected after launch: rules are frozen.', security: [{ user: [] }], params: js(IdParams), body: js(AgentPatchBody), response: { 409: ErrorSchema } } },
    async (req) => {
      const a = getAgent(db, IdParams.parse(req.params).id);
      if (!a) throw new HttpError(404, 'agent not found');
      const c = mustOwn(req, a);
      const b = AgentPatchBody.parse(req.body);
      if (b.mode && (b.mode === 'private') !== (a.mode === 'private')) throw new HttpError(400, 'mode must be burn or holders');
      return agentView(db, await updateDraft(db, llm, a.id, { ...b, selfLearning: b.selfLearning === undefined ? undefined : b.selfLearning && vis(req).selfLearning }), vis(req));
    });

  app.post('/v1/agents/:id/launch', { schema: { tags: ['agents'], summary: 'Write rules on-chain, launch the coin on pump.fun with the fixed fee split, send the starting bank from a portfolio wallet, start the agent. Body: {walletId, bankLamports} (optional only with the admin token).', security: [{ user: [] }], params: js(IdParams), response: { 400: ErrorSchema, 409: ErrorSchema, 502: ErrorSchema, 503: ErrorSchema } } },
    async (req) => {
      const a0 = getAgent(db, IdParams.parse(req.params).id);
      if (!a0) throw new HttpError(404, 'agent not found');
      const c = mustOwn(req, a0);
      if (a0.status === 'stopped') throw new HttpError(409, 'a stopped agent cannot be started again: create a new agent');
      if (a0.mode === 'private') {
        // private agent: rules onchain, trades the owner's portfolio wallet directly (no coin, no transfer)
        if (!vis(req).privateAgents) throw new HttpError(404, 'agent not found');
        if (!a0.owner_user_id || !a0.wallet_id) throw new HttpError(400, 'private agent has no wallet');
        const w = mustWallet(db, a0.owner_user_id, a0.wallet_id);
        if (a0.status === 'draft') await assertPrivateLimit(db, a0.owner_user_id, a0.id);
        const bal = BigInt(await solBalance(w.address));
        const min = BigInt(getSettings(db).agents.minStartBankLamports);
        if (bal < min + PRIVATE_RESERVE) throw new HttpError(400, `the wallet needs at least ${Number(min + PRIVATE_RESERVE) / 1e9} SOL: it has ${(Number(bal) / 1e9).toFixed(4)} SOL`);
        const a = await launchAgent(db, a0.id, deps.publicBaseUrl);
        if (config.executionMode === 'paper' && !a.paper_deposited) {
          const start = Number(bal - PRIVATE_RESERVE);
          db.prepare('UPDATE agents SET paper_bank = ?, paper_deposited = ?, paper_hwm = ? WHERE id = ?').run(start, start, start, a.id);
        }
        return { ...agentView(db, getAgent(db, a.id)!, vis(req)), funding: null };
      }
      const body = req.body ? LaunchBody.parse(req.body) : null;
      if (!body && !c.admin) throw new HttpError(400, 'choose a wallet and the starting bank');
      const min = BigInt(getSettings(db).agents.minStartBankLamports);
      let wallet: ReturnType<typeof mustWallet> | null = null;
      if (body) {
        if (BigInt(body.bankLamports) < min) throw new HttpError(400, `starting bank is at least ${Number(min) / 1e9} SOL`);
        const owner = c.user ?? (a0.owner_user_id ? db.prepare('SELECT * FROM users WHERE id = ?').get(a0.owner_user_id) as unknown as UserRow : null);
        if (!owner) throw new HttpError(400, 'agent has no owner wallet list');
        wallet = mustWallet(db, owner.id, body.walletId);
        // launch fee: the creator pays the launch cost (coin, accounts, fees) to the platform executor, once per agent
        const launch0 = JSON.parse(a0.launch_json) as Record<string, string>;
        const fee = launch0.launchFeeTx ? 0n : BigInt(getSettings(db).agents.launchFeeLamports);
        const bal = BigInt(await solBalance(wallet.address));
        const need = BigInt(body.bankLamports) + fee + 2_000_000n;
        if (bal < need) throw new HttpError(400, `not enough SOL in the wallet: ${(Number(bal) / 1e9).toFixed(4)} SOL, needed ${(Number(need) / 1e9).toFixed(4)} SOL (bank + launch fee + network fees)`);
        if (fee > 0n && hasExecutor()) {
          let tx: string;
          try { tx = await transferSol(walletKeypair(wallet), executor().publicKey.toBase58(), fee); }
          catch (e) { throw new HttpError(502, `launch fee payment failed: ${String((e as Error).message).slice(0, 150)}`); }
          launch0.launchFeeTx = tx; launch0.launchFeeLamports = fee.toString();
          db.prepare('UPDATE agents SET launch_json = ? WHERE id = ?').run(JSON.stringify(launch0), a0.id);
          logWalletEvent(db, wallet, 'launch_fee', { lamports: fee, counterparty: executor().publicKey.toBase58(), tx, note: `launch fee of ${a0.name}` });
        }
      }
      const a = await launchAgent(db, a0.id, deps.publicBaseUrl);
      let funding: { tx: string; explorer: string } | { error: string } | null = null;
      if (wallet && body && a.inbox) {
        try {
          const tx = await transferSol(walletKeypair(wallet), a.inbox, BigInt(body.bankLamports));
          logWalletEvent(db, wallet, 'fund_agent', { lamports: body.bankLamports, counterparty: a.inbox, tx, note: `starting bank of ${a.name}` });
          funding = { tx, explorer: explorerTx(tx) };
        } catch (e) {
          funding = { error: `the agent is live, but the starting bank transfer failed: ${String((e as Error).message).slice(0, 150)}. Top it up from the agent page.` };
        }
      }
      return { ...agentView(db, a, vis(req)), funding };
    });

  await registerHidden(app, { db, llm, vis, mustAgentFor, creatorOf, mustOwn, isAdmin: hasAdminSession });
  await registerDocs(app, { vis });
  await registerProofs(app, { db, pom: proofOfMind(db, llm as AiInfo), vis, mustAgentFor, isAdmin: hasAdminSession });
  await registerHive(app, { db, vis, isAdmin: hasAdminSession });
  await registerLearning(app, { db, vis, isAdmin: hasAdminSession, llm, mustAgentFor });

  app.get('/v1/agents/:id/decisions', { schema: { tags: ['agents'], summary: 'Decision log: buy / sell / skip / wait with the reason', params: js(IdParams), querystring: js(DecisionsQuery) } },
    async (req) => {
      const a = mustAgentFor(req, IdParams.parse(req.params).id);
      const q = DecisionsQuery.parse(req.query);
      const rows = db.prepare(`SELECT id, ts, action, mint, symbol, reason, details_json, tx FROM decisions WHERE agent_id = ? AND id < ? ${q.action ? 'AND action = ?' : ''} ORDER BY id DESC LIMIT ?`)
        .all(...[a.id, q.before ?? Number.MAX_SAFE_INTEGER, ...(q.action ? [q.action] : []), q.limit]) as { details_json: string }[];
      return { decisions: rows.map(r => ({ ...r, details: JSON.parse(r.details_json), details_json: undefined })) };
    });

  // One feed of what an agent did with money: buys, sells (with PnL), buybacks and burns, newest first.
  // Built for posting each trade (e.g. the $CHAINMIND trader on X): poll with ?after=<last id seen>.
  const TradesQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), after: z.string().max(40).optional() }).strict();
  app.get('/v1/agents/:id/trades', { schema: { tags: ['agents'], summary: 'Trades feed: buy / sell (with PnL) / buyback / burn, each with token, SOL amount, tx and time. Poll with ?after=<id>.', params: js(IdParams), querystring: js(TradesQuery) } },
    async (req) => {
      const a = mustAgentFor(req, IdParams.parse(req.params).id);
      const q = TradesQuery.parse(req.query);
      const dec = db.prepare("SELECT id, ts, action, mint, symbol, reason, details_json, tx FROM decisions WHERE agent_id = ? AND action IN ('buy','sell') ORDER BY id DESC LIMIT ?").all(a.id, q.limit) as { id: number; ts: number; action: string; mint: string | null; symbol: string | null; reason: string; details_json: string; tx: string | null }[];
      const eco = db.prepare("SELECT id, ts, kind, lamports, tokens, tx, note FROM economy_events WHERE agent_id = ? AND kind IN ('buyback','burn','profit_settled') ORDER BY id DESC LIMIT ?").all(a.id, q.limit) as { id: number; ts: number; kind: string; lamports: number; tokens: string | null; tx: string | null; note: string | null }[];
      const sol = (l: number | string | null | undefined) => (l == null ? null : Number(l) / 1e9);
      const items = [
        ...dec.map(d => {
          const det = JSON.parse(d.details_json || '{}') as { lamports?: string; out?: string; cost?: string };
          const pnl = d.action === 'sell' && det.out != null && det.cost != null ? Number(det.out) - Number(det.cost) : null;
          return { id: `d${d.id}`, ts: d.ts, type: d.action, token: { ticker: d.symbol, mint: d.mint },
            sol: d.action === 'buy' ? sol(det.lamports) : sol(det.out), pnlSol: sol(pnl), pnlPct: pnl != null && Number(det.cost) > 0 ? Math.round((pnl / Number(det.cost)) * 10_000) / 100 : null,
            reason: d.reason, tx: d.tx, explorer: d.tx ? explorerTx(d.tx) : null };
        }),
        ...eco.map(e => ({ id: `e${e.id}`, ts: e.ts, type: e.kind === 'profit_settled' ? 'profit_to_buyback' : e.kind, token: { ticker: a.ticker, mint: a.mint },
          sol: e.kind === 'burn' ? null : sol(e.lamports), tokens: e.tokens != null ? Number(e.tokens) / 1e6 : null, pnlSol: null, pnlPct: null,
          reason: e.note, tx: e.tx, explorer: e.tx ? explorerTx(e.tx) : null })),
      ].sort((x, y) => y.ts - x.ts);
      const after = q.after ? items.find(i => i.id === q.after)?.ts : undefined;
      const out = (after != null ? items.filter(i => i.ts > after) : items).slice(0, q.limit);
      return { agent: { id: a.id, name: a.name, ticker: a.ticker, page: a.official ? 'https://app.usechainmind.xyz/trader' : `https://app.usechainmind.xyz/agent/${a.id}` }, items: out };
    });

  app.get('/v1/agents/:id/positions', { schema: { tags: ['agents'], summary: 'Open and closed positions', params: js(IdParams) } }, async (req) => {
    const a = mustAgentFor(req, IdParams.parse(req.params).id);
    return { positions: db.prepare('SELECT * FROM positions WHERE agent_id = ? ORDER BY id DESC LIMIT 500').all(a.id) };
  });

  app.get('/v1/agents/:id/onchain', { schema: { tags: ['agents'], summary: 'Live on-chain verification: rules, hash match, limits, counters, balances, pump.fun fee sharing', params: js(IdParams) } },
    async (req) => verifyOnchain(mustAgentFor(req, IdParams.parse(req.params).id), vis(req)));

  app.get('/v1/agents/:id/metadata.json', { schema: { tags: ['agents'], summary: 'Coin metadata (pump.fun uri)', params: js(IdParams) } }, async (req) => {
    const a = mustAgentFor(req, IdParams.parse(req.params).id);
    return { name: a.name, symbol: a.ticker, description: a.description, image: a.image_url, showName: true, createdOn: 'https://usechainmind.xyz', website: `https://app.usechainmind.xyz/agent/${a.id}` };
  });

  app.post('/v1/admin/housekeeping', { schema: { tags: ['admin'], summary: 'Run the hourly jobs now: inbox sweep, decision-log hash on-chain', security: [{ admin: [] }] } },
    async (req) => { requireAdmin(req); return { reports: await housekeepAll(db) }; });

  await registerUploads(app, { dir: deps.uploadsDir ?? './data/uploads', creatorOf });
  await registerPlatform(app, { db, adminGuard: deps.adminGuard });
  return app;
}
