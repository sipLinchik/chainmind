// Platform API: auth, portfolio, platform token & tiers, copy trading, leaderboard, prize,
// trades feed, and the admin panel. Registered by buildServer(); documented in OpenAPI.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PublicKey } from '@solana/web3.js';
import type { DB, AgentRow } from '../db.ts';
import { getAgent } from '../db.ts';
import { config } from '../config.ts';
import { HttpError } from '../services/agents.ts';
import {
  AuthError, authMode, bearer, checkPassword, LoginGuard, privyIdentity, readSession, signSession, siwsMessage, upsertUser, verifySiws,
} from '../platform/auth.ts';
import type { Session, UserRow } from '../platform/auth.ts';
import { getSettings, updateSettings, audit, featureVisible } from '../platform/settings.ts';
import { archiveWallet, exportWallet, generateWallet, importWallet, mustWallet, walletHistory, walletKeypair, walletsOf, walletView, withdraw, logWalletEvent } from '../platform/portfolio.ts';
import { tierOf, platformPrice, probeCa, isValidCa } from '../platform/token.ts';
import { startCopy, stopCopy, copyView, activeCopies } from '../platform/copytrade.ts';
import type { CopyRow } from '../platform/copytrade.ts';
import { leaderboard } from '../platform/leaderboard.ts';
import { prizeView, bucketBalance, settlePrize, platformBurn, treasuryAddress } from '../platform/treasury.ts';
import { periodStart } from '../platform/leaderboard.ts';
import { economyView, runAgentEconomy } from '../platform/economy.ts';
import { platformStats } from '../platform/stats.ts';
import { monitorView, applyAiSettings } from '../platform/monitor.ts';
import { ai } from '../ai/index.ts';
import { alertAdmin } from '../platform/usage.ts';
import { snapshotAll } from '../platform/leaderboard.ts';
import { buyToken, quoteBuy, solBalance, transferSol } from '../chain/wallet.ts';
import { explorerTx } from '../chain/conn.ts';
import { visibleFor, hasAdminSession } from '../platform/features.ts';
import { officialAgent, officialInfo, officialAddresses, createOfficialTrader, OFFICIAL_NAME, OFFICIAL_TICKER, OFFICIAL_STRATEGY } from '../services/official.ts';

const js = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-7', unrepresentable: 'any' }) as Record<string, unknown>;
const lamports = z.coerce.number().int().positive().max(1e15);
const Addr = z.string().min(32).max(44);
const IdP = z.object({ id: z.string().min(1).max(64) });
const sec = [{ user: [] }];
const adm = [{ admin: [] }];

/** Simple fixed-window rate limiter per key. */
class Limiter {
  hits = new Map<string, { n: number; t: number }>();
  max: number; windowMs: number;
  constructor(max: number, windowMs: number) { this.max = max; this.windowMs = windowMs; }
  take(key: string) {
    const now = Date.now(); const e = this.hits.get(key);
    if (!e || now - e.t > this.windowMs) { this.hits.set(key, { n: 1, t: now }); return; }
    if (++e.n > this.max) throw new HttpError(429, 'too many requests, slow down');
  }
}

export interface PlatformDeps { db: DB; adminGuard?: LoginGuard }

export async function registerPlatform(app: FastifyInstance, deps: PlatformDeps) {
  const { db } = deps;
  const guard = deps.adminGuard ?? new LoginGuard();
  const authLimiter = new Limiter(30, 60_000);
  const sensitiveLimiter = new Limiter(10, 60_000);

  const session = (req: FastifyRequest): Session | null => readSession(bearer(req.headers.authorization));
  const userOf = (req: FastifyRequest): UserRow => {
    const s = session(req);
    if (!s || s.kind !== 'user') throw new HttpError(401, 'sign in first');
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(s.uid) as UserRow | undefined;
    if (!u) throw new HttpError(401, 'sign in first');
    return u;
  };
  const adminActor = (req: FastifyRequest): string => {
    const t = bearer(req.headers.authorization);
    if (config.adminToken && t === config.adminToken) return 'api-token';
    const s = readSession(t);
    if (s?.kind === 'admin') return 'admin';
    throw new HttpError(401, 'admin login required');
  };
  const isAdminReq = (req: FastifyRequest) => { try { adminActor(req); return true; } catch { return false; } };
  const mapAuth = (e: unknown) => { if (e instanceof AuthError) throw new HttpError(e.status, e.message); throw e; };
  const userView = async (u: UserRow) => ({ id: u.id, wallet: u.wallet, xHandle: u.x_handle, createdAt: u.created_at, tier: await tierOf(db, u).catch(() => null) });

  // ------------------------------------------------------------------ auth
  app.get('/v1/auth/config', { schema: { tags: ['auth'], summary: 'Login method: privy (when PRIVY_APP_ID is set) or siws (Sign-In With Solana wallet signature)' } },
    async () => ({ mode: authMode(), privyAppId: authMode() === 'privy' ? process.env.PRIVY_APP_ID : null, wallets: ['phantom', 'solflare', 'backpack'] }));

  const NonceBody = z.object({ wallet: Addr }).strict();
  app.post('/v1/auth/nonce', { schema: { tags: ['auth'], summary: 'Message to sign for Sign-In With Solana (valid 5 min, single use)', body: js(NonceBody) } }, async (req) => {
    authLimiter.take(`n:${req.ip}`);
    try { return siwsMessage(NonceBody.parse(req.body).wallet); } catch (e) { return mapAuth(e); }
  });
  const SiwsBody = z.object({ wallet: Addr, message: z.string().max(1000), signature: z.string().max(200) }).strict();
  app.post('/v1/auth/siws', { schema: { tags: ['auth'], summary: 'Verify the wallet signature and open a session (Bearer token, 7 days)', body: js(SiwsBody) } }, async (req) => {
    authLimiter.take(`s:${req.ip}`);
    const b = SiwsBody.parse(req.body);
    if (authMode() === 'privy' && process.env.ALLOW_SIWS !== '1') throw new HttpError(400, 'sign in with Privy');
    try { verifySiws(b.wallet, b.message, b.signature); } catch (e) { mapAuth(e); }
    const u = upsertUser(db, b.wallet);
    return { token: signSession({ kind: 'user', uid: u.id, wallet: u.wallet }, 7 * 86_400_000), user: await userView(u) };
  });
  const PrivyBody = z.object({ idToken: z.string().min(20).max(8000).optional(), accessToken: z.string().min(20).max(8000).optional() }).strict();
  app.post('/v1/auth/privy', { schema: { tags: ['auth'], summary: 'Exchange a Privy identity token (Solana wallet + optional X) for a session', body: js(PrivyBody) } }, async (req) => {
    authLimiter.take(`p:${req.ip}`);
    if (authMode() !== 'privy') throw new HttpError(400, 'Privy is not enabled');
    let id: Awaited<ReturnType<typeof privyIdentity>>;
    try {
      const b = PrivyBody.parse(req.body);
      if (!b.idToken && !b.accessToken) throw new HttpError(400, 'idToken or accessToken required');
      id = b.idToken ? await privyIdentity(b.idToken, 'id') : await privyIdentity(b.accessToken!, 'access');
    } catch (e) { return mapAuth(e); }
    const u = upsertUser(db, id.wallet, { privyId: id.privyId, xHandle: id.xHandle, xId: id.xId });
    return { token: signSession({ kind: 'user', uid: u.id, wallet: u.wallet }, 7 * 86_400_000), user: await userView(u) };
  });
  app.get('/v1/me', { schema: { tags: ['auth'], summary: 'Current user, tier and limits', security: sec } }, async (req) => {
    const u = userOf(req);
    return { ...(await userView(u)), activeCopies: activeCopies(db, u.id).length, walletCount: walletsOf(db, u.id).length };
  });

  // ------------------------------------------------------------------ portfolio
  app.get('/v1/portfolio', { schema: { tags: ['portfolio'], summary: 'Trading wallets with SOL and token balances', security: sec } }, async (req) => {
    const u = userOf(req);
    const wallets = await Promise.all(walletsOf(db, u.id).map(w => walletView(w)));
    // readable names for known coins: agent coins by ticker, the platform token as $CHAINMIND
    const ca = getSettings(db).platformTokenCa;
    const tick = (m: string) => m === ca ? 'CHAINMIND' : (db.prepare('SELECT ticker FROM agents WHERE mint = ?').get(m) as { ticker: string } | undefined)?.ticker ?? null;
    for (const w of wallets) for (const t of w.tokens ?? []) (t as { symbol?: string | null }).symbol = tick(t.mint);
    return { wallets, cluster: config.cluster };
  });
  const Label = z.object({ label: z.string().max(30).optional() }).strict();
  app.post('/v1/portfolio/wallets', { schema: { tags: ['portfolio'], summary: 'Generate a new trading wallet (key stored encrypted)', security: sec, body: js(Label) } }, async (req, reply) => {
    const u = userOf(req);
    return reply.status(201).send(await walletView(generateWallet(db, u.id, Label.parse(req.body ?? {}).label), false));
  });
  const ImportBody = z.object({ privateKey: z.string().min(40).max(400), label: z.string().max(30).optional() }).strict();
  app.post('/v1/portfolio/wallets/import', { schema: { tags: ['portfolio'], summary: 'Import a wallet by private key (base58 or byte array)', security: sec, body: js(ImportBody) } }, async (req, reply) => {
    const u = userOf(req); sensitiveLimiter.take(`imp:${u.id}`);
    const b = ImportBody.parse(req.body);
    return reply.status(201).send(await walletView(importWallet(db, u.id, b.privateKey, b.label), false));
  });
  const ExportBody = z.object({ confirmAddress: Addr }).strict();
  app.post('/v1/portfolio/wallets/:id/export', { schema: { tags: ['portfolio'], summary: 'Export the private key. Confirmation: the wallet address typed back. Logged.', security: sec, params: js(IdP), body: js(ExportBody) } }, async (req) => {
    const u = userOf(req); sensitiveLimiter.take(`exp:${u.id}`);
    return exportWallet(db, u.id, IdP.parse(req.params).id, ExportBody.parse(req.body).confirmAddress);
  });
  const WithdrawBody = z.object({ to: Addr, mint: Addr.nullable().optional(), amount: z.union([z.literal('max'), z.string().regex(/^\d{1,20}$/)]) }).strict();
  app.post('/v1/portfolio/wallets/:id/withdraw', { schema: { tags: ['portfolio'], summary: 'Withdraw SOL (mint empty) or a token. Amount in raw units or "max".', security: sec, params: js(IdP), body: js(WithdrawBody) } }, async (req) => {
    const u = userOf(req); sensitiveLimiter.take(`wd:${u.id}`);
    return withdraw(db, u.id, IdP.parse(req.params).id, WithdrawBody.parse(req.body));
  });
  app.get('/v1/portfolio/wallets/:id/history', { schema: { tags: ['portfolio'], summary: 'Platform actions + on-chain transactions of the wallet', security: sec, params: js(IdP) } }, async (req) => {
    const u = userOf(req);
    return walletHistory(db, u.id, IdP.parse(req.params).id);
  });
  app.delete('/v1/portfolio/wallets/:id', { schema: { tags: ['portfolio'], summary: 'Remove a wallet from the list (export the key first if it holds funds)', security: sec, params: js(IdP) } }, async (req) => {
    const u = userOf(req);
    archiveWallet(db, u.id, IdP.parse(req.params).id);
    return { ok: true };
  });

  // ------------------------------------------------------------------ platform token & tiers
  app.get('/v1/token', { schema: { tags: ['token'], summary: 'Platform token: CA (empty = beta), price, tiers table' } }, async () => {
    const s = getSettings(db);
    return { ca: s.platformTokenCa || null, betaMode: !s.platformTokenCa, price: await platformPrice(db), tiers: s.tiers, cluster: config.cluster };
  });
  const QuoteQ = z.object({ lamports });
  app.get('/v1/token/quote', { schema: { tags: ['token'], summary: 'Quote SOL -> platform token', querystring: js(QuoteQ) } }, async (req) => {
    const ca = getSettings(db).platformTokenCa;
    if (!ca) throw new HttpError(409, 'the token is not live yet');
    const q = await quoteBuy(ca, BigInt(QuoteQ.parse(req.query).lamports), 1000).catch(e => { throw new HttpError(502, String((e as Error).message)); });
    return { expectedOut: q.expectedOut.toString(), route: q.route };
  });
  const SwapBody = z.object({ walletId: z.string().min(1).max(64), lamports, slippageBps: z.number().int().min(10).max(5000).default(1000) }).strict();
  app.post('/v1/token/buy', { schema: { tags: ['token'], summary: 'Built-in swap SOL -> platform token from a portfolio wallet; the tier updates right away', security: sec, body: js(SwapBody) } }, async (req) => {
    const u = userOf(req); sensitiveLimiter.take(`buy:${u.id}`);
    const b = SwapBody.parse(req.body);
    const ca = getSettings(db).platformTokenCa;
    if (!ca) throw new HttpError(409, 'the token is not live yet');
    return swapFromWallet(u, b.walletId, ca, BigInt(b.lamports), b.slippageBps, 'swap');
  });

  async function swapFromWallet(u: UserRow, walletId: string, mint: string, amount: bigint, slippageBps: number, kind: string) {
    const w = mustWallet(db, u.id, walletId);
    const bal = BigInt(await solBalance(w.address));
    if (bal < amount + 3_000_000n) throw new HttpError(400, `not enough SOL: ${(Number(bal) / 1e9).toFixed(4)} SOL in the wallet (keep ~0.003 SOL for fees)`);
    try {
      const r = await buyToken(walletKeypair(w), mint, amount, slippageBps);
      logWalletEvent(db, w, kind, { lamports: amount, mint, tokenAmount: r.expectedOut.toString(), tx: r.tx, note: r.route });
      // a buy moves the price (pump.fun curve): read it fresh so the new tier applies right away
      const tier = await tierOf(db, u, true).catch(() => null);
      return { tx: r.tx, explorer: explorerTx(r.tx), route: r.route, expectedOut: r.expectedOut.toString(), tier };
    } catch (e) {
      logWalletEvent(db, w, kind, { lamports: amount, mint, status: 'failed', note: String((e as Error).message).slice(0, 200) });
      throw new HttpError(502, `swap failed: ${String((e as Error).message).slice(0, 160)}`);
    }
  }

  // ------------------------------------------------------------------ agents: platform side
  const LaunchBody = z.object({ walletId: z.string().min(1).max(64), bankLamports: lamports }).strict();
  app.post('/v1/agents/:id/fund-check', { schema: { tags: ['agents'], summary: 'Pre-launch check: starting bank and wallet balance', security: sec, params: js(IdP), body: js(LaunchBody) } }, async (req) => {
    const u = userOf(req);
    const b = LaunchBody.parse(req.body);
    return fundCheck(u, b.walletId, BigInt(b.bankLamports));
  });
  async function fundCheck(u: UserRow, walletId: string, bank: bigint) {
    const min = BigInt(getSettings(db).agents.minStartBankLamports);
    const w = mustWallet(db, u.id, walletId);
    const bal = BigInt(await solBalance(w.address));
    const fee = BigInt(getSettings(db).agents.launchFeeLamports);
    const need = bank + fee + 2_000_000n;
    return { ok: bank >= min && bal >= need, minBankLamports: min.toString(), launchFeeLamports: fee.toString(), walletLamports: bal.toString(), neededLamports: need.toString(),
      error: bank < min ? `starting bank is at least ${Number(min) / 1e9} SOL` : bal < need ? `not enough SOL in the wallet: ${(Number(bal) / 1e9).toFixed(4)} SOL` : null };
  }
  /** Sends the starting bank from a portfolio wallet to the agent deposit address (after launch). */
  app.post('/v1/agents/:id/fund', { schema: { tags: ['agents'], summary: 'Top up an agent bank from a portfolio wallet (anyone can fund any agent)', security: sec, params: js(IdP), body: js(LaunchBody) } }, async (req) => {
    const u = userOf(req); sensitiveLimiter.take(`fund:${u.id}`);
    const a = mustLive(req, IdP.parse(req.params).id);
    const b = LaunchBody.parse(req.body);
    return fundAgent(u, a, b.walletId, BigInt(b.bankLamports), false);
  });
  async function fundAgent(u: UserRow, a: AgentRow, walletId: string, amount: bigint, starting: boolean) {
    if (!a.inbox) throw new HttpError(409, 'agent is not launched');
    const w = mustWallet(db, u.id, walletId);
    const bal = BigInt(await solBalance(w.address));
    if (bal < amount + 10_000n) throw new HttpError(400, `not enough SOL: ${(Number(bal) / 1e9).toFixed(4)} SOL`);
    try {
      const tx = await transferSol(walletKeypair(w), a.inbox, amount);
      logWalletEvent(db, w, 'fund_agent', { lamports: amount, counterparty: a.inbox, tx, note: `${starting ? 'starting bank' : 'top-up'} of ${a.name}` });
      return { tx, explorer: explorerTx(tx), depositAddress: a.inbox };
    } catch (e) {
      throw new HttpError(502, `funding failed: ${String((e as Error).message).slice(0, 160)}`);
    }
  }
  /** hidden agents are not found; the official $CHAINMIND trader follows its update switch instead */
  const shown = (req: FastifyRequest, a: AgentRow | undefined): a is AgentRow => !!a && (a.official ? visibleFor(db, req).chainmindTrader : !a.hidden);
  const mustLive = (req: FastifyRequest, id: string): AgentRow => { const a = getAgent(db, id); if (!shown(req, a) || a.status !== 'live' || a.mode === 'private') throw new HttpError(404, 'agent is not live'); return a; };

  const BuyCoin = z.object({ walletId: z.string().min(1).max(64), lamports, slippageBps: z.number().int().min(10).max(5000).default(1000) }).strict();
  app.post('/v1/agents/:id/buy', { schema: { tags: ['agents'], summary: 'Buy the agent coin from a portfolio wallet', security: sec, params: js(IdP), body: js(BuyCoin) } }, async (req) => {
    const u = userOf(req); sensitiveLimiter.take(`buyc:${u.id}`);
    const a = mustLive(req, IdP.parse(req.params).id);
    if (!a.mint) throw new HttpError(409, 'this agent has no coin');
    const b = BuyCoin.parse(req.body);
    return swapFromWallet(u, b.walletId, a.mint, BigInt(b.lamports), b.slippageBps, 'buy_coin');
  });
  app.get('/v1/agents/:id/economy', { schema: { tags: ['agents'], summary: 'Fee distributions, profit shares, buybacks/burns or holder payouts', params: js(IdP) } }, async (req) => {
    const a = getAgent(db, IdP.parse(req.params).id);
    if (!shown(req, a)) throw new HttpError(404, 'agent not found');
    return { mode: a.mode, events: economyView(db, a.id), copiers: (db.prepare("SELECT COUNT(*) n FROM copies WHERE agent_id = ? AND status = 'active'").get(a.id) as { n: number }).n };
  });

  // ------------------------------------------------------------------ copy trading
  const CopyBody = z.object({ agentId: z.string().min(1).max(64), walletId: z.string().min(1).max(64), perTradeLamports: lamports, totalLimitLamports: lamports }).strict();
  app.post('/v1/copies', { schema: { tags: ['copy'], summary: 'Start copying an agent with a portfolio wallet (amount per trade + total limit). Tier limits apply.', security: sec, body: js(CopyBody) } }, async (req, reply) => {
    const u = userOf(req);
    return reply.status(201).send(copyView(db, await startCopy(db, u.id, CopyBody.parse(req.body))));
  });
  app.post('/v1/copies/:id/stop', { schema: { tags: ['copy'], summary: 'Stop copying (open copied positions stay in the wallet)', security: sec, params: js(IdP) } }, async (req) => {
    const u = userOf(req);
    return copyView(db, stopCopy(db, u.id, IdP.parse(req.params).id));
  });
  app.get('/v1/copies', { schema: { tags: ['copy'], summary: 'My copies and copied trades', security: sec } }, async (req) => {
    const u = userOf(req);
    const copies = db.prepare('SELECT * FROM copies WHERE user_id = ? ORDER BY created_at DESC').all(u.id) as unknown as CopyRow[];
    const trades = db.prepare('SELECT ct.*, a.name agent_name FROM copy_trades ct LEFT JOIN agents a ON a.id = ct.agent_id WHERE ct.user_id = ? ORDER BY ct.id DESC LIMIT 200').all(u.id) as { tx: string | null }[];
    return { copies: copies.map(c => copyView(db, c)), trades: trades.map(t => ({ ...t, explorer: t.tx ? explorerTx(t.tx) : null })) };
  });

  // ------------------------------------------------------------------ public: leaderboard, feed, prize
  const LbQ = z.object({ tab: z.enum(['day', 'all', 'new']).default('day') });
  app.get('/v1/leaderboard', { schema: { tags: ['platform'], summary: 'Agents ranked by PnL % (day: bank >= threshold and min trades today; all time; new)', querystring: js(LbQ) } },
    async (req) => leaderboard(db, LbQ.parse(req.query).tab));
  const FeedQ = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional(),
    skips: z.enum(['0', '1']).optional() });
  app.get('/v1/feed/trades', { schema: { tags: ['platform'], summary: 'Live trades feed across agents (skips=1 adds skipped coins with the reason)', querystring: js(FeedQ) } }, async (req) => {
    const q = FeedQ.parse(req.query);
    const rows = db.prepare(`SELECT d.id, d.ts, d.action, d.mint, d.symbol, d.reason, d.tx, d.details_json, a.id agent_id, a.name agent_name, a.ticker agent_ticker, a.image_url agent_image
      FROM decisions d JOIN agents a ON a.id = d.agent_id WHERE a.hidden = 0 AND a.mode != 'private' AND d.action IN ('buy','sell'${q.skips === '1' ? ",'skip'" : ''}) AND d.id < ? ORDER BY d.id DESC LIMIT ?`).all(q.before ?? Number.MAX_SAFE_INTEGER, q.limit) as { tx: string | null; details_json: string }[];
    return { trades: rows.map(({ details_json, ...r }) => {
      let d: Record<string, unknown> = {};
      try { d = JSON.parse(details_json); } catch { /* keep empty */ }
      // buy: SOL spent (details.lamports); sell: SOL received (details.out) and result vs cost
      const num = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && v !== '') ? Number(v) : null);
      const out = num(d.out), cost = num(d.cost);
      const lamports = num(d.lamports) ?? out;
      const pnlPct = out != null && cost ? Math.round(((out - cost) / cost) * 10_000) / 100 : null;
      return { ...r, lamports, pnlPct, explorer: r.tx ? explorerTx(r.tx) : null };
    }) };
  });
  const StatsQ = z.object({ period: z.enum(['hours', 'week', 'month']).default('week') });
  let statsCache: { at: number; key: string; data: unknown } | null = null;
  app.get('/v1/stats', { schema: { tags: ['platform'], summary: 'Platform numbers for the dashboard: live agents, trades and skips today, buybacks, payouts, agents PnL by period (from snapshots)', querystring: js(StatsQ) } }, async (req) => {
    const { period } = StatsQ.parse(req.query);
    if (statsCache && statsCache.key === period && Date.now() - statsCache.at < 15_000) return statsCache.data;
    const data = platformStats(db, period);
    statsCache = { at: Date.now(), key: period, data };
    return data;
  });
  app.get('/v1/prize', { schema: { tags: ['platform'], summary: 'Daily prize: current pool, period end, past winners with buyback transactions' } }, async () => {
    const s = getSettings(db);
    const start = periodStart(Date.now(), s.periods.prizeHours);
    return { poolLamports: bucketBalance(db, 'prize').toString(), platformBurnLamports: bucketBalance(db, 'platform_burn').toString(),
      periodStart: start, periodEnd: start + s.periods.prizeHours * 3_600_000, history: prizeView(db, 14) };
  });
  app.get('/v1/platform', { schema: { tags: ['platform'], summary: 'Public platform info: links, enabled features, economics' } }, async (req) => {
    const s = getSettings(db); const admin = hasAdminSession(req);
    return {
      xUrl: process.env.PROJECT_X_URL || null, cluster: config.cluster, execution: config.executionMode, auth: authMode(),
      // platform token: empty CA = beta (no Buy button anywhere); deploy/launch.sh go / pause sets / clears it
      token: { ca: s.platformTokenCa || null, buyUrl: s.platformTokenCa ? `https://pump.fun/coin/${s.platformTokenCa}` : null },
      features: visibleFor(db, req), admin,
      // public proof links: source, program, OtterSec verified build (hash of the deployed program = verified build of the commit)
      verification: {
        programId: config.programId, githubUrl: process.env.PROJECT_GITHUB_URL || 'https://github.com/sipLinchik/chainmind',
        verifiedBuildUrl: `https://verify.osec.io/status/${config.programId}`,
        buildHash: process.env.VERIFIED_BUILD_HASH || '1d70b0180f34dec7851b00cde7b7a4a3a29bd756805a2658662f90a71f6a94c9',
        commit: process.env.VERIFIED_BUILD_COMMIT || 'de1c324',
      },
      economics: { fees: s.fees, profitShareBps: s.profitShareBps, platformSplit: s.platformSplit, periods: s.periods, minStartBankLamports: s.agents.minStartBankLamports, launchFeeLamports: s.agents.launchFeeLamports, leaderboard: s.leaderboard,
        ...(visibleFor(db, req).forkRoyalties ? { forkRoyaltyBps: s.forkRoyaltyBps } : {}) },
      // hidden update "$CHAINMIND trader": the official agent (navbar tab, home card, docs)
      ...(visibleFor(db, req).chainmindTrader ? { chainmindTrader: officialPublic() } : {}),
    };
  });
  function officialPublic() {
    const a = officialAgent(db);
    if (a?.status === 'live') return { id: a.id, name: a.name, ticker: a.ticker, ...officialInfo(db, a), agentAccount: a.agent_pda };
    const ca = getSettings(db).platformTokenCa;
    return ca ? { id: null, name: OFFICIAL_NAME, ticker: OFFICIAL_TICKER, ...officialAddresses(ca), agentAccount: officialAddresses(ca).agent } : null;
  }

  // ------------------------------------------------------------------ $CHAINMIND trader (admin)
  const OfficialBody = z.object({ dryRun: z.boolean().default(false), strategy: z.string().min(20).max(1500).optional() }).strict();
  app.get('/v1/admin/chainmind-trader', { schema: { tags: ['chainmind-trader'], summary: '$CHAINMIND trader (admin): addresses, state, strategy', security: adm } }, async (req) => {
    adminActor(req);
    const a = officialAgent(db);
    const ca = getSettings(db).platformTokenCa;
    return { addresses: ca ? officialAddresses(ca) : null, agent: a ? { id: a.id, status: a.status, runState: a.run_state, hidden: !!a.hidden, error: a.error, launch: JSON.parse(a.launch_json) } : null,
      feature: getSettings(db).hiddenFeatures.chainmindTrader, minBankLamports: getSettings(db).chainmindTrader.minBankLamports, strategy: a?.strategy_text ?? OFFICIAL_STRATEGY };
  });
  app.post('/v1/admin/chainmind-trader', { schema: { tags: ['chainmind-trader'], summary: '$CHAINMIND trader (admin): compile the strategy (dryRun) or create the agent onchain (id = $CHAINMIND mint, burn, 80% profit share). Idempotent.', security: adm, body: { type: 'object', additionalProperties: true } } }, async (req) => {
    const actor = adminActor(req);
    const b = OfficialBody.parse(req.body ?? {});
    return createOfficialTrader(db, ai, actor, b);
  });

  // ------------------------------------------------------------------ admin
  const LoginBody = z.object({ password: z.string().min(1).max(200) }).strict();
  app.post('/v1/admin/login', { schema: { tags: ['admin'], summary: 'Admin password login (scrypt hash, lockout after failed attempts). Returns a 12h admin session.', body: js(LoginBody) } }, async (req) => {
    try { guard.check(req.ip); } catch (e) { return mapAuth(e); }
    const hash = (process.env.ADMIN_PASSWORD_HASH ?? '').trim();
    if (!hash) throw new HttpError(503, 'admin password is not configured');
    const ok = checkPassword(LoginBody.parse(req.body).password, hash);
    if (!ok) {
      const tripped = guard.fail(req.ip);
      audit(db, `ip:${req.ip}`, 'admin.login_failed');
      if (tripped) void alertAdmin(db, 'admin_bruteforce', 'admin login locked: too many failed attempts in the last hour', 'error');
      throw new HttpError(401, 'wrong password');
    }
    guard.ok(req.ip);
    audit(db, 'admin', 'admin.login', { ip: req.ip });
    return { token: signSession({ kind: 'admin', uid: 'admin' }, 12 * 3_600_000) };
  });
  app.get('/v1/admin/settings', { schema: { tags: ['admin'], summary: 'All product settings (applied without redeploy)', security: adm } }, async (req) => { adminActor(req); return getSettings(db); });
  app.put('/v1/admin/settings', { schema: { tags: ['admin'], summary: 'Update settings (deep-merge patch, validated, audited)', security: adm, body: { type: 'object', additionalProperties: true } } }, async (req) => {
    const actor = adminActor(req);
    const patch = req.body as Record<string, unknown>;
    if (typeof patch?.platformTokenCa === 'string' && patch.platformTokenCa && !isValidCa(patch.platformTokenCa.trim())) throw new HttpError(400, 'CA is not a valid address');
    if (typeof patch?.platformTokenCa === 'string') patch.platformTokenCa = patch.platformTokenCa.trim();
    const next = updateSettings(db, patch, actor);
    applyAiSettings(next); // provider / model / limits switch immediately
    return next;
  });
  app.post('/v1/admin/ai/probe', { schema: { tags: ['admin'], summary: 'Check the AI provider now (tiny request); returns provider state', security: adm } }, async (req) => {
    adminActor(req); applyAiSettings(getSettings(db)); await ai.probe(); return ai.view();
  });
  const ProbeBody = z.object({ ca: z.string().min(32).max(64) }).strict();
  app.post('/v1/admin/token/probe', { schema: { tags: ['admin'], summary: 'Check a CA before saving: token mint on this network, price source', security: adm, body: js(ProbeBody) } }, async (req) => {
    adminActor(req); return probeCa(ProbeBody.parse(req.body).ca.trim());
  });
  app.get('/v1/admin/agents', { schema: { tags: ['admin'], summary: 'All agents incl. hidden and failed', security: adm } }, async (req) => {
    adminActor(req);
    return { agents: db.prepare("SELECT id, name, ticker, status, run_state, mode, hidden, admin_paused, mint, creator_wallet, platform_fee_bps, error, created_at, launched_at FROM agents WHERE status != 'draft' ORDER BY created_at DESC LIMIT 500").all() };
  });
  const PauseBody = z.object({ paused: z.boolean() }).strict();
  app.post('/v1/admin/agents/:id/pause', { schema: { tags: ['admin'], summary: 'Pause / resume trading of one agent (no access to funds)', security: adm, params: js(IdP), body: js(PauseBody) } }, async (req) => {
    const actor = adminActor(req);
    const a = getAgent(db, IdP.parse(req.params).id); if (!a) throw new HttpError(404, 'agent not found');
    const { paused } = PauseBody.parse(req.body);
    db.prepare('UPDATE agents SET admin_paused = ?, run_state = ?, updated_at = ? WHERE id = ?').run(paused ? 1 : 0, paused ? 'paused' : 'idle', Date.now(), a.id);
    audit(db, actor, paused ? 'agent.pause' : 'agent.resume', { agent: a.id, name: a.name });
    return { ok: true, paused };
  });
  const HideBody = z.object({ hidden: z.boolean() }).strict();
  app.post('/v1/admin/agents/:id/hide', { schema: { tags: ['admin'], summary: 'Hide / show an agent on the showcase', security: adm, params: js(IdP), body: js(HideBody) } }, async (req) => {
    const actor = adminActor(req);
    const a = getAgent(db, IdP.parse(req.params).id); if (!a) throw new HttpError(404, 'agent not found');
    const { hidden } = HideBody.parse(req.body);
    db.prepare('UPDATE agents SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, a.id);
    audit(db, actor, hidden ? 'agent.hide' : 'agent.show', { agent: a.id, name: a.name });
    return { ok: true, hidden };
  });
  app.get('/v1/admin/users', { schema: { tags: ['admin'], summary: 'Users with wallets count and beta tier', security: adm } }, async (req) => {
    adminActor(req);
    return { users: db.prepare('SELECT u.id, u.wallet, u.x_handle, u.beta_tier, u.created_at, u.last_login_at, (SELECT COUNT(*) FROM wallets w WHERE w.user_id = u.id AND w.archived = 0) wallets, (SELECT COUNT(*) FROM copies c WHERE c.user_id = u.id AND c.status = \'active\') copies FROM users u ORDER BY u.created_at DESC LIMIT 1000').all() };
  });
  const TierBody = z.object({ tier: z.string().max(20).nullable() }).strict();
  app.post('/v1/admin/users/:id/tier', { schema: { tags: ['admin'], summary: 'Beta mode: set the tier of a user (ignored once the CA is set)', security: adm, params: js(IdP), body: js(TierBody) } }, async (req) => {
    const actor = adminActor(req);
    const { tier } = TierBody.parse(req.body);
    const id = IdP.parse(req.params).id;
    if (tier && !getSettings(db).tiers.some(t => t.id === tier)) throw new HttpError(400, 'unknown tier');
    const r = db.prepare('UPDATE users SET beta_tier = ? WHERE id = ? OR wallet = ?').run(tier, id, id);
    if (!r.changes) throw new HttpError(404, 'user not found');
    audit(db, actor, 'user.tier', { user: id, tier });
    return { ok: true };
  });
  app.get('/v1/admin/monitor', { schema: { tags: ['admin'], summary: 'Service wallet balances, API/AI spend, errors, alerts', security: adm } }, async (req) => { adminActor(req); return monitorView(db); });
  app.get('/v1/admin/audit', { schema: { tags: ['admin'], summary: 'Admin action journal', security: adm } }, async (req) => {
    adminActor(req);
    return { entries: (db.prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT 300').all() as { details_json: string }[]).map(e => ({ ...e, details: JSON.parse(e.details_json), details_json: undefined })) };
  });
  app.get('/v1/admin/ledger', { schema: { tags: ['admin'], summary: 'Platform treasury ledger (platform token burn bucket, prize bucket)', security: adm } }, async (req) => {
    adminActor(req);
    return { treasury: treasuryAddress(), entries: db.prepare('SELECT * FROM platform_ledger ORDER BY id DESC LIMIT 300').all(),
      buckets: { platformBurn: bucketBalance(db, 'platform_burn').toString(), prize: bucketBalance(db, 'prize').toString() } };
  });
  app.get('/v1/admin/copies', { schema: { tags: ['admin'], summary: 'All copy subscriptions and the latest copied trades', security: adm } }, async (req) => {
    adminActor(req);
    const copies = db.prepare('SELECT * FROM copies ORDER BY created_at DESC LIMIT 500').all() as unknown as CopyRow[];
    return { copies: copies.map(c => copyView(db, c)), trades: db.prepare('SELECT * FROM copy_trades ORDER BY id DESC LIMIT 300').all() };
  });
  const CreditBody = z.object({ bucket: z.enum(['platform_burn', 'prize']), lamports: z.number().int().positive().max(1e12), note: z.string().min(3).max(200) }).strict();
  app.post('/v1/admin/treasury/credit', { schema: { tags: ['admin'], summary: 'Add SOL already sitting in the treasury wallet to a bucket (e.g. seed the daily prize). Audited.', security: adm, body: js(CreditBody) } }, async (req) => {
    const actor = adminActor(req);
    const b = CreditBody.parse(req.body);
    db.prepare("INSERT INTO platform_ledger (ts, kind, bucket, lamports, note) VALUES (?, 'manual_credit', ?, ?, ?)").run(Date.now(), b.bucket, b.lamports, b.note);
    audit(db, actor, 'treasury.credit', b);
    return { buckets: { platformBurn: bucketBalance(db, 'platform_burn').toString(), prize: bucketBalance(db, 'prize').toString() } };
  });
  const JobP = z.object({ job: z.enum(['economy', 'prize', 'platform-burn', 'snapshot', 'test-alert']) });
  app.post('/v1/admin/jobs/:job', { schema: { tags: ['admin'], summary: 'Run a platform job now: economy (fees/profit/reward for all agents), prize, platform-burn, snapshot, test-alert', security: adm, params: js(JobP) } }, async (req) => {
    const actor = adminActor(req);
    const { job } = JobP.parse(req.params);
    audit(db, actor, `job.${job}`);
    if (job === 'economy') {
      const agents = db.prepare("SELECT * FROM agents WHERE status = 'live'").all() as unknown as AgentRow[];
      const out: Record<string, unknown> = {};
      for (const a of agents) out[a.name] = await runAgentEconomy(db, a, Date.now(), true);
      return out;
    }
    if (job === 'prize') return settlePrize(db);
    if (job === 'platform-burn') return platformBurn(db);
    if (job === 'snapshot') return { snapshots: await snapshotAll(db) };
    const sent = await alertAdmin(db, `test_${Date.now()}`, 'test alert from the admin panel', 'info', 0);
    return { delivered: sent, telegramConfigured: !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_ADMIN_CHAT_ID) };
  });

  void PublicKey;
}
