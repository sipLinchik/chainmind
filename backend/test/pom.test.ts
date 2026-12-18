// Hidden update "Proof of Mind": canonical JSON, Merkle paths, decision leaves, brain fingerprints
// (retroactive mark, change detection), settling of pending commits against the chain, routes off / admin / on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { openDb, logDecision, pomMinds } from '../src/db.ts';
import type { DB, AgentRow } from '../src/db.ts';
import { buildServer } from '../src/api/server.ts';
import type { LlmClient } from '../src/ai/openrouter.ts';
import { hashPassword } from '../src/platform/auth.ts';
import { updateSettings } from '../src/platform/settings.ts';
import { finalize } from '../src/strategy/compile.ts';
import { validateRules } from '../src/strategy/rules.ts';
import { canonical, merkleRoot, merklePath, rootFromPath, chainReplay, chainNext, ZERO32, sha256Hex } from '../src/proof/canonical.ts';
import { ProofOfMind, proofOfMind } from '../src/proof/mind.ts';

const noLlm: LlmClient = { available: () => false, complete: async () => { throw new Error('no'); } };
process.env.ADMIN_PASSWORD_HASH = hashPassword('pw-for-tests-123');
delete process.env.EXECUTOR_KEYPAIR;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('canonical JSON: sorted keys, no spaces, undefined dropped, nested', () => {
  assert.equal(canonical({ b: 1, a: [1, { d: null, c: 'x' }], u: undefined, f: 0.5 }), '{"a":[1,{"c":"x","d":null}],"b":1,"f":0.5}');
  assert.equal(canonical({ x: NaN }), '{"x":null}');
  assert.equal(canonical(JSON.parse(canonical({ z: { y: [true, 'é'] } }))), canonical({ z: { y: [true, 'é'] } }));
});

test('Merkle: every leaf of 1..13 leaves walks to the root', () => {
  for (let n = 1; n <= 13; n++) {
    const leaves = Array.from({ length: n }, (_, i) => sha(`leaf${i}`));
    const root = merkleRoot(leaves);
    if (n === 1) assert.equal(root, leaves[0]);
    for (let i = 0; i < n; i++) assert.equal(rootFromPath(leaves[i], merklePath(leaves, i)), root, `n=${n} i=${i}`);
    // a changed leaf does not
    assert.notEqual(rootFromPath(sha('other'), merklePath(leaves, 0)), root);
  }
  // node = sha256(0x01 || l || r)
  const l = sha('a'), r = sha('b');
  assert.equal(merkleRoot([l, r]), createHash('sha256').update(Buffer.concat([Buffer.from([1]), Buffer.from(l, 'hex'), Buffer.from(r, 'hex')])).digest('hex'));
});

test('hash chain matches the program: sha256(prev || entry) from zeros', () => {
  const e1 = sha('one'), e2 = sha('two');
  const h1 = createHash('sha256').update(Buffer.concat([Buffer.alloc(32), Buffer.from(e1, 'hex')])).digest('hex');
  assert.equal(chainNext(ZERO32, e1), h1);
  assert.equal(chainReplay([e1, e2]), chainNext(h1, e2));
});

const RULES = validateRules({ v: 1, universe: 'pumpfun_new', callers: [], filters: [], sensors: [], sizing: { type: 'pct_bank', pct: 10 },
  exit: { takeProfitPct: 20, stopLossPct: 12, trailingStopPct: null, maxHoldMin: 180 }, limits: { maxOpenPositions: 3, maxTradesPerHour: null, slippageBps: 1000 } });
function agentRow(db: DB, id = 'a1', pda = '4XL2NExVgNWw1GjHF1LvPxD2LyasHAywmKvqgdud2tN2') {
  const now = Date.now();
  db.prepare(`INSERT INTO agents (id, status, creator_wallet, name, ticker, mode, strategy_text, compile_json, mint, agent_pda, vault, inbox, reward, created_at, launched_at, updated_at)
    VALUES (?, 'live', '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', 'Mind Test', 'MIND', 'burn', 'buy new coins', ?, 'A3NcMiNvYR5JUz64J1WBhLFYS59roh7cS9zhyTttpump', ?, 'v', 'i', 'r', ?, ?, ?)`)
    .run(id, JSON.stringify(finalize('rules', 'buy new coins', RULES, [], [])), pda, now, now, now);
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as unknown as AgentRow;
}

test('decision leaf = sha256 of the stored canonical JSON, with input / model / rules / mind', () => {
  const db = openDb(':memory:');
  agentRow(db);
  pomMinds.set('a1', sha('brain'));
  logDecision(db, 'a1', 'skip', 'Holders 4, rule needs ≥ 25', { mint: 'M1', symbol: 'X', details: { checks: [{ metric: 'holders', value: 4, ok: false }] },
    pom: { input: { snapshot: { metrics: { holders: 4 } } }, model: null, rules: { pass: false } } });
  const d = db.prepare('SELECT * FROM decisions').get() as { id: number; ts: number; pom_json: string; pom_leaf: string };
  assert.equal(d.pom_leaf, sha256Hex(d.pom_json));
  const doc = JSON.parse(d.pom_json);
  assert.equal(canonical(doc), d.pom_json);
  assert.deepEqual([doc.v, doc.agent, doc.id, doc.ts, doc.action, doc.mind, doc.input.snapshot.metrics.holders, doc.rules.pass], ['cm-decision/1', 'a1', d.id, d.ts, 'skip', sha('brain'), 4, false]);
  pomMinds.delete('a1');
});

test('brain fingerprint: retroactive when decisions came first, unchanged brain = no new entry, new model = mind update', () => {
  const db = openDb(':memory:');
  agentRow(db);
  logDecision(db, 'a1', 'wait', 'waiting');
  const ai = { provider: 'proxy', enabled: true, models: { parse: 'gpt-6.2-sol', sensor: 'deepseek-v4.1-flash-1214' } };
  const pom = new ProofOfMind(db, ai);
  pom.refreshMinds();
  let minds = pom.rows('a1', "kind = 'mind'");
  assert.equal(minds.length, 1);
  assert.equal(minds[0].retro, 1);
  assert.equal(minds[0].status, 'queued');
  assert.equal(minds[0].entry, sha256Hex(minds[0].mind_json!));
  assert.equal(pomMinds.get('a1'), minds[0].entry);
  const doc = JSON.parse(minds[0].mind_json!);
  assert.equal(doc.record.retroactive, true);
  assert.equal(doc.brain.ai.models.sensor, 'deepseek-v4.1-flash-1214');
  assert.equal(doc.brain.rules.rulesHash, JSON.parse((db.prepare('SELECT compile_json FROM agents').get() as { compile_json: string }).compile_json).onchain.rulesHash);
  assert.ok(doc.brain.engine.source.every((s: { sha256: string }) => /^[0-9a-f]{64}$/.test(s.sha256)));
  pom.refreshMinds();
  assert.equal(pom.rows('a1', "kind = 'mind'").length, 1, 'same brain: nothing new');
  ai.models.sensor = 'claude-haiku-5-5';
  pom.refreshMinds();
  minds = pom.rows('a1', "kind = 'mind'");
  assert.equal(minds.length, 2);
  assert.equal(minds[1].retro, 0);
  assert.equal(JSON.parse(minds[1].mind_json!).record.previous, minds[0].entry);
  pomMinds.delete('a1');
});

test('pending commits settle against the agent account: landed / never landed / diverged', async () => {
  const db = openDb(':memory:');
  const a = agentRow(db);
  const pom = new ProofOfMind(db, {});
  let onchain = { logHash: ZERO32, logCount: 0 };
  pom.readOnchain = async () => onchain;
  const ins = (entry: string, count: number, status: string, ts = Date.now()) => Number(db.prepare("INSERT INTO pom_commits (agent_id, kind, entry, count, status, tx, ts) VALUES ('a1','batch',?,?,?, 'sig1', ?)").run(entry, count, status, ts).lastInsertRowid);
  // landed: the chain shows confirmed + pending
  const p1 = ins(sha('r1'), 5, 'pending');
  onchain = { logHash: chainReplay([sha('r1')]), logCount: 5 };
  assert.equal(await pom.reconcile(a), 'ok');
  assert.equal((db.prepare('SELECT status, seq FROM pom_commits WHERE id = ?').get(p1) as { status: string; seq: number }).status, 'confirmed');
  assert.deepEqual(pom.expected('a1'), { logHash: onchain.logHash, logCount: 5, entries: 1 });
  // not landed yet and young: wait; old: failed and its decisions are free again
  const p2 = ins(sha('r2'), 2, 'pending');
  db.prepare("INSERT INTO decisions (agent_id, ts, action, reason, pom_leaf, pom_commit) VALUES ('a1', 1, 'skip', 'x', ?, ?)").run(sha('l'), p2);
  assert.equal(await pom.reconcile(a), 'wait');
  db.prepare('UPDATE pom_commits SET ts = ? WHERE id = ?').run(Date.now() - 200_000, p2);
  assert.equal(await pom.reconcile(a), 'ok');
  assert.equal((db.prepare('SELECT status FROM pom_commits WHERE id = ?').get(p2) as { status: string }).status, 'failed');
  assert.equal((db.prepare('SELECT pom_commit FROM decisions').get() as { pom_commit: number | null }).pom_commit, null);
  // something else on chain: diverged, nothing gets sent for this agent
  onchain = { logHash: sha('foreign'), logCount: 9 };
  assert.equal(await pom.reconcile(a), 'diverged');
});

function signMsg(kp: Keypair, msg: string): string {
  const pk = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  return bs58.encode(edSign(null, Buffer.from(msg), pk));
}

test('routes: off = 404 for everyone, admin = admin only, on = public; decision proof walks to the committed root', async () => {
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://t' });
  const a = agentRow(db);
  const pom = proofOfMind(db, noLlm); // the instance the routes use
  pom.refreshMinds();
  for (let i = 0; i < 5; i++) logDecision(db, 'a1', 'skip', `r${i}`, { mint: `M${i}`, pom: { input: { i } } });
  // simulate a landed batch of the 5 decisions (the commit itself needs the executor and the network)
  const leaves = (db.prepare('SELECT id, pom_leaf FROM decisions ORDER BY id').all() as { id: number; pom_leaf: string }[]);
  const root = merkleRoot(leaves.map(l => l.pom_leaf));
  const mind = pom.rows('a1', "kind = 'mind'")[0];
  db.prepare("UPDATE pom_commits SET status = 'confirmed', seq = 1, tx = 'sigMind' WHERE id = ?").run(mind.id);
  const bid = Number(db.prepare("INSERT INTO pom_commits (agent_id, kind, entry, count, first_id, last_id, status, seq, tx, ts) VALUES ('a1','batch',?,5,?,?,'confirmed',2,'sigRoot',?)").run(root, leaves[0].id, leaves[4].id, Date.now()).lastInsertRowid);
  db.prepare('UPDATE decisions SET pom_commit = ?').run(bid);
  const kp = Keypair.generate();
  const n = await app.inject({ method: 'POST', url: '/v1/auth/nonce', payload: { wallet: kp.publicKey.toBase58() } });
  const user = (await app.inject({ method: 'POST', url: '/v1/auth/siws', payload: { wallet: kp.publicKey.toBase58(), message: n.json().message, signature: signMsg(kp, n.json().message) } })).json().token;
  const admin = (await app.inject({ method: 'POST', url: '/v1/admin/login', payload: { password: 'pw-for-tests-123' } })).json().token;
  const H = (t: string, adm?: string) => ({ authorization: `Bearer ${t}`, ...(adm ? { 'x-admin-token': adm } : {}) });
  const get = (url: string, h?: Record<string, string>) => app.inject({ method: 'GET', url, headers: h });
  const did = leaves[3].id;

  assert.equal((await get(`/v1/decisions/${did}/proof`, H(user, admin))).statusCode, 404, 'off even for the admin');
  assert.equal((await get('/v1/agents/a1/proofs', H(user, admin))).statusCode, 404);
  assert.equal((await get('/v1/platform', H(user, admin))).json().features.proofOfMind, false);
  const doc0 = (await get('/docs/json', H(admin))).json();
  assert.ok(!Object.keys(doc0.paths).some(p => p.includes('proof')), 'routes hidden from OpenAPI');

  updateSettings(db, { hiddenFeatures: { proofOfMind: 'admin' } }, 'test');
  assert.equal((await get(`/v1/decisions/${did}/proof`, H(user))).statusCode, 404, 'admin mode: users do not see it');
  const r = await get(`/v1/decisions/${did}/proof`, H(user, admin));
  assert.equal(r.statusCode, 200);
  const p = r.json();
  assert.equal(p.leaf, sha256Hex(p.json));
  assert.equal(p.commit.root, root);
  assert.equal(p.commit.index, 3);
  assert.equal(rootFromPath(p.leaf, p.path), root);
  assert.equal(p.mind.hash, mind.entry);
  assert.equal(JSON.parse(p.json).mind, mind.entry);

  updateSettings(db, { hiddenFeatures: { proofOfMind: 'on' } }, 'test');
  pom.readOnchain = async () => ({ logHash: chainReplay([mind.entry, root]), logCount: 5 });
  const pr = (await get('/v1/agents/a1/proofs')).json();
  assert.equal(pr.chain.length, 2);
  assert.equal(pr.expected.logHash, chainReplay([mind.entry, root]));
  assert.equal(pr.mind.retroactive, false, 'no decisions before the fingerprint');
  assert.equal(pr.decisions.committedOnchain, 5);
  assert.equal(a.agent_pda, pr.agent.account);
  pomMinds.delete('a1');
});
