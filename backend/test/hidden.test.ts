// Hidden updates: off = invisible everywhere (routes, OpenAPI, docs, agent fields), admin = only an
// admin session sees them, on = everyone. Plus the logic of each update.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { openDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { buildServer } from '../src/api/server.ts';
import type { LlmClient } from '../src/ai/openrouter.ts';
import { hashPassword } from '../src/platform/auth.ts';
import { updateSettings } from '../src/platform/settings.ts';
import { finalize } from '../src/strategy/compile.ts';
import { validateRules } from '../src/strategy/rules.ts';
import { splitOf } from '../src/services/agents.ts';
import { parseLaunchTweet } from '../src/platform/xlaunch.ts';
import { oauth1Header } from '../src/data/xapi.ts';
import { filterOpenApi } from '../src/platform/features.ts';

const noLlm: LlmClient = { available: () => false, complete: async () => { throw new Error('no'); } };
process.env.ADMIN_PASSWORD_HASH = hashPassword('pw-for-tests-123');
process.env.PLATFORM_KEYPAIR = '';
delete process.env.EXECUTOR_KEYPAIR;
for (const k of ['X_BEARER_TOKEN', 'X_ACCOUNT_ID', 'X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_SECRET']) delete process.env[k];

function signMsg(kp: Keypair, msg: string): string {
  const pk = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  return bs58.encode(edSign(null, Buffer.from(msg), pk));
}
type App = Awaited<ReturnType<typeof buildServer>>;
async function login(app: App, kp: Keypair): Promise<string> {
  const n = await app.inject({ method: 'POST', url: '/v1/auth/nonce', payload: { wallet: kp.publicKey.toBase58() } });
  const r = await app.inject({ method: 'POST', url: '/v1/auth/siws', payload: { wallet: kp.publicKey.toBase58(), message: n.json().message, signature: signMsg(kp, n.json().message) } });
  return r.json().token;
}
async function adminLogin(app: App): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/v1/admin/login', payload: { password: 'pw-for-tests-123' } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().token;
}
const H = (t: string, admin?: string) => ({ authorization: `Bearer ${t}`, ...(admin ? { 'x-admin-token': admin } : {}) });
const RULES = validateRules({ v: 1, universe: 'pumpfun_new', callers: [], filters: [], sensors: [], sizing: { type: 'fixed_sol', sol: 0.1 },
  exit: { takeProfitPct: 100, stopLossPct: 30, trailingStopPct: null, maxHoldMin: null }, limits: { maxOpenPositions: 2, maxTradesPerHour: null, slippageBps: 500 } });
function liveAgent(db: DB, id: string, extra: Record<string, unknown> = {}) {
  const now = Date.now();
  const cols = { id, status: 'live', creator_wallet: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', name: `Agent ${id}`, ticker: id.toUpperCase().slice(0, 6), mode: 'burn',
    strategy_text: 'snipe new pump.fun coins, top 10 below 30%', compile_json: JSON.stringify(finalize('rules', 't', RULES, [], [])), mint: `M${id}`, agent_pda: `P${id}`,
    created_at: now, launched_at: now, updated_at: now, ...extra };
  db.prepare(`INSERT INTO agents (${Object.keys(cols).join(',')}) VALUES (${Object.keys(cols).map(() => '?').join(',')})`).run(...Object.values(cols) as (string | number | null)[]);
}
const set = (db: DB, f: Record<string, 'off' | 'admin' | 'on'>) => updateSettings(db, { hiddenFeatures: f }, 'test');
const HIDDEN_PATHS = ['/v1/agents/{id}/fork', '/v1/agents/{id}/tree', '/v1/agents/{id}/stop', '/v1/private/limits', '/v1/agents/{id}/claim', '/v1/admin/x', '/v1/admin/x/mention'];

test('off: hidden updates are invisible in the API, OpenAPI, docs and agent data', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  liveAgent(db, 'orig');
  const user = await login(app, Keypair.generate());
  const admin = await adminLogin(app);

  const p = (await app.inject({ method: 'GET', url: '/v1/platform', headers: H(admin) })).json();
  assert.deepEqual(p.features, { launchFromX: false, forkRoyalties: false, privateAgents: false, chainmindTrader: false, proofOfMind: false, hiveMemory: false, selfLearning: false }, 'off even for the admin');

  const unknown = await app.inject({ method: 'POST', url: '/v1/agents/orig/nonexistent', headers: H(user), payload: {} });
  for (const [m, u] of [['POST', '/v1/agents/orig/fork'], ['GET', '/v1/agents/orig/tree'], ['GET', '/v1/private/limits'], ['POST', '/v1/agents/orig/stop'], ['POST', '/v1/agents/orig/claim']] as const) {
    const r = await app.inject({ method: m, url: u, headers: H(user, admin), payload: m === 'POST' ? { name: 'F', ticker: 'F', mode: 'burn' } : undefined });
    assert.equal(r.statusCode, 404, `${m} ${u}`);
    assert.deepEqual(r.json(), unknown.json(), 'same answer as an unknown route');
  }
  const ax = await app.inject({ method: 'GET', url: '/v1/admin/x', headers: H(admin) });
  assert.equal(ax.statusCode, 404);

  const spec = (await app.inject({ method: 'GET', url: '/docs/json', headers: H(admin) })).json();
  for (const path of HIDDEN_PATHS) assert.ok(!spec.paths[path], `${path} must not be in OpenAPI`);
  assert.ok(!spec.tags.some((t: { name: string }) => ['forks', 'private-agents', 'launch-from-x'].includes(t.name)));
  assert.ok(spec.paths['/v1/agents/{id}/launch']);
  assert.equal((await app.inject({ method: 'GET', url: '/docs/yaml' })).statusCode, 404);
  assert.ok(!JSON.stringify(spec).includes('royalt'), 'no word about royalties in the spec');
  assert.ok(!JSON.stringify(spec).includes('"private"'), 'no private mode in the agent mode enum');

  const docs = (await app.inject({ method: 'GET', url: '/v1/docs' })).json();
  assert.ok(docs.pages.length >= 5);
  assert.ok(!docs.pages.some((x: { slug: string }) => ['fork-and-royalties', 'private-agents', 'launch-from-x'].includes(x.slug)));
  assert.equal((await app.inject({ method: 'GET', url: '/v1/docs/private-agents' })).statusCode, 404);

  const ag = (await app.inject({ method: 'GET', url: '/v1/agents/orig' })).json();
  assert.equal(ag.fork, undefined); assert.equal(ag.parentId, undefined);
  const priv = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(user), payload: { strategy: 'snipe new pump.fun coins', name: 'P', ticker: 'P', mode: 'private' } });
  assert.equal(priv.statusCode, 400);
  assert.match(priv.json().error, /burn or holders/);
  await app.close();
});

test('admin-only: visible to an admin session (header next to the user session), invisible to everyone else', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  liveAgent(db, 'orig');
  set(db, { forkRoyalties: 'admin', privateAgents: 'admin', launchFromX: 'admin' });
  const user = await login(app, Keypair.generate());
  const admin = await adminLogin(app);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/v1/platform', headers: H(user) })).json().features, { launchFromX: false, forkRoyalties: false, privateAgents: false, chainmindTrader: false, proofOfMind: false, hiveMemory: false, selfLearning: false });
  assert.deepEqual((await app.inject({ method: 'GET', url: '/v1/platform', headers: H(user, admin) })).json().features, { launchFromX: true, forkRoyalties: true, privateAgents: true, chainmindTrader: false, proofOfMind: false, hiveMemory: false, selfLearning: false });
  assert.equal((await app.inject({ method: 'GET', url: '/v1/agents/orig/tree', headers: H(user) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/agents/orig/tree', headers: H(user, admin) })).statusCode, 200);
  const pub = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
  const adm = (await app.inject({ method: 'GET', url: '/docs/json', headers: H(admin) })).json();
  assert.ok(!pub.paths['/v1/agents/{id}/fork']);
  for (const path of HIDDEN_PATHS) assert.ok(adm.paths[path], `${path} visible to admin`);
  assert.ok(!(await app.inject({ method: 'GET', url: '/v1/docs' })).json().pages.some((x: { slug: string }) => x.slug === 'fork-and-royalties'));
  assert.ok((await app.inject({ method: 'GET', url: '/v1/docs', headers: { 'x-admin-token': admin } })).json().pages.some((x: { slug: string }) => x.slug === 'fork-and-royalties'));
  await app.close();
});

test('fork & royalties: draft from the original strategy, royalty to the original author out of the bank share, tree', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  liveAgent(db, 'orig');
  set(db, { forkRoyalties: 'on' });
  updateSettings(db, { forkRoyaltyBps: 1500 }, 'test');
  const kp = Keypair.generate();
  const user = await login(app, kp);
  const f = await app.inject({ method: 'POST', url: '/v1/agents/orig/fork', headers: H(user), payload: { name: 'Fork', ticker: 'frk', mode: 'holders', strategy: 'snipe new pump.fun coins, top 10 below 20%' } });
  assert.equal(f.statusCode, 201, f.body);
  const fk = f.json();
  assert.equal(fk.status, 'draft');
  assert.equal(fk.fork.parentId, 'orig');
  assert.equal(fk.fork.royaltyBps, 1500);
  assert.equal(fk.fork.royaltyWallet, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
  assert.equal(fk.creatorWallet, kp.publicKey.toBase58());
  assert.deepEqual(fk.economics.feeSplit, { bankBps: 3500, rewardBps: 4000, platformBps: 1000, royaltyBps: 1500, royaltyWallet: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM' });
  // default strategy = the original one
  const f2 = (await app.inject({ method: 'POST', url: '/v1/agents/orig/fork', headers: H(user), payload: { name: 'Fork2', ticker: 'fk2', mode: 'burn' } })).json();
  assert.equal(f2.strategy, 'snipe new pump.fun coins, top 10 below 30%');
  // royalty cannot exceed the bank share
  assert.equal(splitOf({ mode: 'burn', reward_bps: 4000, platform_fee_bps: 1000, royalty_bps: 9000, royalty_wallet: 'W' }).bankBps, 0);
  // the parent stays fixed after launch: tree
  db.prepare("UPDATE agents SET status = 'live', agent_pda = 'PF' WHERE id = ?").run(fk.id);
  liveAgent(db, 'grand', { parent_id: fk.id, royalty_bps: 1500, royalty_wallet: kp.publicKey.toBase58() });
  const t = (await app.inject({ method: 'GET', url: `/v1/agents/${fk.id}/tree` })).json();
  assert.equal(t.ancestors.length, 1); assert.equal(t.ancestors[0].id, 'orig');
  assert.equal(t.agent.children.length, 1); assert.equal(t.agent.children[0].id, 'grand');
  const root = (await app.inject({ method: 'GET', url: '/v1/agents/orig' })).json();
  assert.equal(root.fork.forks, 1);
  // cannot fork a draft or a private agent
  assert.equal((await app.inject({ method: 'POST', url: `/v1/agents/${f2.id}/fork`, headers: H(user), payload: { name: 'x', ticker: 'x', mode: 'burn' } })).statusCode, 400);
  await app.close();
});

test('private agents: tier limit, hidden from public lists, owner only, stop keeps the rules', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  set(db, { privateAgents: 'on' });
  const kp = Keypair.generate();
  const user = await login(app, kp);
  const other = await login(app, Keypair.generate());
  const w = (await app.inject({ method: 'POST', url: '/v1/portfolio/wallets', headers: H(user), payload: { label: 'bot' } })).json();
  const noWallet = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(user), payload: { strategy: 'snipe new pump.fun coins', name: 'P', ticker: 'P', mode: 'private' } });
  assert.equal(noWallet.statusCode, 400);
  const d1 = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(user), payload: { strategy: 'snipe new pump.fun coins, 0.05 SOL per trade', name: 'Mine', ticker: 'MINE', mode: 'private', walletId: w.id } });
  assert.equal(d1.statusCode, 201, d1.body);
  const pa = d1.json();
  assert.equal(pa.private.wallet.id, w.id);
  assert.deepEqual(pa.economics.feeSplit, { bankBps: 9000, rewardBps: 0, platformBps: 1000 });
  // make it live: the "Everyone" tier allows 1 running private agent
  const uid = (db.prepare('SELECT id FROM users WHERE wallet = ?').get(kp.publicKey.toBase58()) as { id: string }).id;
  db.prepare("UPDATE agents SET status = 'live', launched_at = ? WHERE id = ?").run(Date.now(), pa.id);
  const lim = (await app.inject({ method: 'GET', url: '/v1/private/limits', headers: H(user) })).json();
  assert.deepEqual({ limit: lim.limit, used: lim.used }, { limit: 1, used: 1 });
  const d2 = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(user), payload: { strategy: 'snipe new pump.fun coins', name: 'Two', ticker: 'TWO', mode: 'private', walletId: w.id } });
  assert.equal(d2.statusCode, 403);
  assert.match(d2.json().error, /allows 1 running private agent: stop one first/);
  // Holder tier: 3
  db.prepare("UPDATE users SET beta_tier = 'holder' WHERE id = ?").run(uid);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/agents', headers: H(user), payload: { strategy: 'snipe new pump.fun coins', name: 'Two', ticker: 'TWO', mode: 'private', walletId: w.id } })).statusCode, 201);
  // not public: list, leaderboard, feed, other users, copy
  assert.ok(!(await app.inject({ method: 'GET', url: '/v1/agents' })).json().agents.some((a: { id: string }) => a.id === pa.id));
  assert.ok(!(await app.inject({ method: 'GET', url: '/v1/leaderboard?tab=all' })).json().rows.some((a: { id: string }) => a.id === pa.id));
  assert.equal((await app.inject({ method: 'GET', url: `/v1/agents/${pa.id}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/agents/${pa.id}`, headers: H(other) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/agents/${pa.id}`, headers: H(user) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/agents/${pa.id}/stop`, headers: H(other), payload: {} })).statusCode, 404);
  // rules cannot be changed after launch, the agent can only be stopped
  const patch = await app.inject({ method: 'PATCH', url: `/v1/agents/${pa.id}`, headers: H(user), payload: { strategy: 'buy everything' } });
  assert.equal(patch.statusCode, 409);
  const st = await app.inject({ method: 'POST', url: `/v1/agents/${pa.id}/stop`, headers: H(user), payload: { closePositions: true } });
  assert.equal(st.statusCode, 200, st.body);
  assert.equal(st.json().status, 'stopped');
  assert.ok(st.json().private.stoppedAt > 0);
  const relaunch = await app.inject({ method: 'POST', url: `/v1/agents/${pa.id}/launch`, headers: H(user), payload: {} });
  assert.equal(relaunch.statusCode, 409);
  assert.match(relaunch.json().error, /cannot be started again/);
  assert.equal((db.prepare('SELECT status FROM agents WHERE id = ?').get(pa.id) as { status: string }).status, 'stopped');
  // a coin agent cannot be stopped by its creator
  liveAgent(db, 'coin', { owner_user_id: uid });
  assert.equal((await app.inject({ method: 'POST', url: '/v1/agents/coin/stop', headers: H(user), payload: {} })).statusCode, 400);
  await app.close();
});

test('launch from X: tweet -> draft (creator = tweet author) -> reply with link -> only that X account can claim', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'https://api.usechainmind.xyz' });
  const admin = await adminLogin(app);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/x/mention', headers: H(admin), payload: { authorId: '1', authorHandle: 'a', text: 'x' } })).statusCode, 404, 'off: no test tool either');
  set(db, { launchFromX: 'admin' });
  const m = await app.inject({ method: 'POST', url: '/v1/admin/x/mention', headers: H(admin), payload: { authorId: '777', authorHandle: 'alice', text: '@chainmind $ALICE snipe new pump.fun coins where top 10 hold less than 30%, 0.1 SOL per trade, take profit 2x' } });
  assert.equal(m.statusCode, 200, m.body);
  const row = m.json();
  assert.equal(row.status, 'draft');
  assert.equal(row.reply_mode, 'stub');
  assert.equal(row.reply_text, "your trader $ALICE is ready. sign in at usechainmind.xyz with this X account to confirm and launch.");
  assert.equal(row.reply_cost_usd, 0.01);
  const id = row.agent_id;
  // the draft is visible only while the update is visible
  assert.equal((await app.inject({ method: 'GET', url: `/v1/agents/${id}` })).statusCode, 404);
  const ag = (await app.inject({ method: 'GET', url: `/v1/agents/${id}`, headers: H(admin) })).json();
  assert.equal(ag.x.authorHandle, 'alice'); assert.equal(ag.x.claimed, false);
  assert.equal(ag.ticker, 'ALICE');
  set(db, { launchFromX: 'on' });
  const kp = Keypair.generate();
  const user = await login(app, kp);
  const c1 = await app.inject({ method: 'POST', url: `/v1/agents/${id}/claim`, headers: H(user) });
  assert.equal(c1.statusCode, 403); assert.match(c1.json().error, /link your X account/);
  await app.inject({ method: 'POST', url: '/v1/admin/x/link', headers: H(admin), payload: { wallet: kp.publicKey.toBase58(), xId: '888', xHandle: 'bob' } });
  const c2 = await app.inject({ method: 'POST', url: `/v1/agents/${id}/claim`, headers: H(user) });
  assert.equal(c2.statusCode, 403); assert.match(c2.json().error, /only @alice/);
  await app.inject({ method: 'POST', url: '/v1/admin/x/link', headers: H(admin), payload: { wallet: kp.publicKey.toBase58(), xId: '777', xHandle: 'alice' } });
  const c3 = await app.inject({ method: 'POST', url: `/v1/agents/${id}/claim`, headers: H(user) });
  assert.equal(c3.statusCode, 200, c3.body);
  assert.equal(c3.json().creatorWallet, kp.publicKey.toBase58());
  assert.equal(c3.json().x.claimed, true);
  // a bad tweet: no reply, no draft
  const bad = (await app.inject({ method: 'POST', url: '/v1/admin/x/mention', headers: H(admin), payload: { authorId: '9', authorHandle: 'eve', text: '@chainmind make me rich' } })).json();
  assert.equal(bad.status, "ignored"); assert.equal(bad.note, "add a ticker like $ABC"); assert.equal(bad.reply_text, null);
  // per-author daily limit (3)
  for (let i = 0; i < 4; i++) await app.inject({ method: 'POST', url: '/v1/admin/x/mention', headers: H(admin), payload: { authorId: '5', authorHandle: 'spam', text: `@chainmind $SP${i} snipe new pump.fun coins with 0.1 SOL per trade` } });
  assert.equal((db.prepare("SELECT COUNT(*) n FROM x_mentions WHERE author_id = '5' AND status = 'draft'").get() as { n: number }).n, 3);
  await app.close();
});

test('launch from X via twitterapi.io: real mention -> draft -> queued reply -> relay marks sent', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'https://api.usechainmind.xyz' });
  const admin = await adminLogin(app);
  set(db, { launchFromX: 'admin' });
  const realFetch = globalThis.fetch;
  process.env.TWITTERAPI_IO_KEY = 'test'; process.env.X_TEST_AUTHOR_IDS = '4242';
  const now = new Date().toUTCString().replace('GMT', '+0000');
  const tweets = [
    { id: '1001', text: '@usechainmindxyz $QQQ snipe new pump.fun coins where top 10 hold less than 30%, 0.1 SOL per trade', createdAt: now, author: { id: '4242', userName: 'tester' } },
    { id: '1002', text: '@usechainmindxyz $NOPE snipe new pump.fun coins, 0.1 SOL per trade', createdAt: now, author: { id: '99', userName: 'stranger' } },
    { id: '1003', text: '@usechainmindxyz scam', createdAt: now, author: { id: '4242', userName: 'tester' } },
  ];
  let calls = 0;
  globalThis.fetch = (async (u: string | URL, init?: RequestInit) => {
    if (String(u).startsWith('https://api.twitterapi.io/')) { calls++; assert.match(String(u), /userName=usechainmindxyz/); return new Response(JSON.stringify({ status: 'success', msg: 'success', tweets, has_next_page: false })); }
    return realFetch(u, init);
  }) as typeof fetch;
  try {
    const { XLauncher } = await import('../src/platform/xlaunch.ts');
    const l = new XLauncher(db, noLlm, 'https://api.usechainmind.xyz');
    assert.equal(l.client().kind, 'twitterapi');
    await l.tick(); await l.tick();
    assert.equal(calls, 2);
    const st = (id: string) => db.prepare('SELECT status, note FROM x_mentions WHERE tweet_id = ?').get(id) as { status: string; note: string | null };
    assert.equal(st('1001').status, 'draft'); assert.equal(st('1002').note, 'admin-only stage'); assert.equal(st('1003').status, 'ignored');
    const q = (await app.inject({ method: 'GET', url: '/v1/admin/x/replies?status=pending', headers: H(admin) })).json();
    assert.equal(q.replies.length, 1);
    assert.equal(q.replies[0].inReplyTo, '1001');
    assert.equal(q.replies[0].text, 'your trader $QQQ is ready. sign in at usechainmind.xyz with this X account to confirm and launch.');
    assert.match(q.replies[0].draftUrl, /^https:\/\/app\.usechainmind\.xyz\/agent\/\w+$/);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/x/replies' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/x/replies/1001/sent', headers: H(admin), payload: { reply_id: '5550001' } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/x/replies?status=pending', headers: H(admin) })).json().replies.length, 0);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/x/replies?status=sent', headers: H(admin) })).json().replies[0].replyId, '5550001');
    // the author sees the draft after signing in with the same X account
    set(db, { launchFromX: 'on' });
    const kp = Keypair.generate(); const user = await login(app, kp);
    await app.inject({ method: 'POST', url: '/v1/admin/x/link', headers: H(admin), payload: { wallet: kp.publicKey.toBase58(), xId: '4242', xHandle: 'tester' } });
    const dr = (await app.inject({ method: 'GET', url: '/v1/me/x-drafts', headers: H(user) })).json();
    assert.equal(dr.drafts.length, 1); assert.equal(dr.drafts[0].ticker, 'QQQ');
  } finally { globalThis.fetch = realFetch; delete process.env.TWITTERAPI_IO_KEY; delete process.env.X_TEST_AUTHOR_IDS; }
  await app.close();
});

test('tweet parser and OAuth 1.0a signature', () => {
  assert.deepEqual(parseLaunchTweet('@chainmind $Abc name: "Moon Bot" holders mode snipe new pump.fun coins, 0.1 SOL per trade', 'chainmind'),
    { ticker: 'ABC', name: 'Moon Bot', mode: 'holders', strategy: 'snipe new pump.fun coins, 0.1 SOL per trade' });
});

test('tweet parser cases', () => {
  const r = parseLaunchTweet('@someone @chainmind launch $DOG snipe new pump.fun coins where top 10 below 30% https://t.co/x', 'chainmind');
  assert.ok(!('error' in r));
  if (!('error' in r)) { assert.equal(r.ticker, 'DOG'); assert.equal(r.mode, 'burn'); assert.equal(r.strategy, 'snipe new pump.fun coins where top 10 below 30%'); }
  assert.deepEqual(parseLaunchTweet('@chainmind hello', 'chainmind'), { error: 'add a ticker like $ABC' });
  assert.deepEqual(parseLaunchTweet('@chainmind $X go', 'chainmind'), { error: 'describe the strategy in plain words after the ticker' });
  assert.deepEqual(parseLaunchTweet('@usechainmindxyz $PEPE to the moon lfg guys', 'usechainmindxyz'), { error: 'no trading words in the strategy' });
  assert.deepEqual(parseLaunchTweet('@usechainmindxyz $CHAINMIND buy the dip and hold', 'usechainmindxyz'), { error: 'platform ticker' });
  assert.ok(!('error' in parseLaunchTweet('@usechainmindxyz $CAT buy coins with rising volume, take profit 2x', 'usechainmindxyz')));
  // OAuth 1.0a: example from the X developer docs (creating a signature)
  const h = oauth1Header('POST', 'https://api.x.com/1.1/statuses/update.json?include_entities=true',
    { key: 'xvz1evFS4wEEPTGEFPHBog', secret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw', token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb', tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE' },
    'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg', '1318622958');
  assert.match(h, /^OAuth /);
  assert.match(h, /oauth_signature="[A-Za-z0-9%]+"/);
});

test('OpenAPI filter keeps visible paths only', () => {
  const doc = { paths: { '/a': { get: { tags: ['agents'] } }, '/f': { post: { tags: ['forks'] } }, '/m': { get: { tags: ['agents'] }, post: { tags: ['private-agents'] } } }, tags: [{ name: 'agents' }, { name: 'forks' }, { name: 'private-agents' }] };
  const out = filterOpenApi(doc, { forkRoyalties: false, privateAgents: false, launchFromX: false, chainmindTrader: false, proofOfMind: false, hiveMemory: false, selfLearning: false });
  assert.deepEqual(Object.keys(out.paths), ['/a', '/m']);
  assert.deepEqual(Object.keys(out.paths['/m']), ['get']);
  assert.deepEqual(out.tags, [{ name: 'agents' }]);
});
