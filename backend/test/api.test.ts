// Internal API contract: compile preview, draft editing, freeze after launch, validation, docs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { buildServer } from '../src/api/server.ts';
import type { LlmClient } from '../src/ai/openrouter.ts';

const noLlm: LlmClient = { available: () => false, complete: async () => { throw new Error('no'); } };
const WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

test('API: compile, draft, edit, frozen after launch, docs', async () => {
  delete process.env.EXECUTOR_KEYPAIR;
  const db = openDb(':memory:');
  const app = await buildServer({ db, llm: noLlm, publicBaseUrl: 'http://test' });

  const meta = await app.inject({ method: 'GET', url: '/v1/meta' });
  assert.equal(meta.statusCode, 200);
  assert.ok(meta.json().metrics.length > 10);

  const c = await app.inject({ method: 'POST', url: '/v1/strategy/compile', payload: { text: 'snipe new pump.fun coins, bundle under 20%, top 10 below 30%, 0.1 SOL per trade' } });
  assert.equal(c.statusCode, 200);
  assert.ok(c.json().understood.length > 3);
  assert.ok(Array.isArray(c.json().notExecutable));

  const bad = await app.inject({ method: 'POST', url: '/v1/strategy/compile', payload: { text: 'x', extra: 1 } });
  assert.equal(bad.statusCode, 400);

  process.env.ADMIN_API_TOKEN = 'test-admin-token';
  const { config } = await import('../src/config.ts');
  config.adminToken = 'test-admin-token';
  const A = { authorization: 'Bearer test-admin-token' };
  const unauth = await app.inject({ method: 'POST', url: '/v1/agents', payload: { strategy: 'snipe new pump.fun coins', name: 'Sniper', ticker: 'snp', mode: 'burn', creatorWallet: WALLET } });
  assert.equal(unauth.statusCode, 401);
  const created = await app.inject({ method: 'POST', url: '/v1/agents', headers: A, payload: { strategy: 'snipe new pump.fun coins, top 10 below 30%', name: 'Sniper', ticker: 'snp', mode: 'burn', creatorWallet: WALLET } });
  assert.equal(created.statusCode, 201, created.body);
  const id = created.json().id;
  assert.equal(created.json().ticker, 'SNP');
  assert.equal(created.json().status, 'draft');

  const edited = await app.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: A, payload: { strategy: 'snipe new pump.fun coins, top 10 below 25%' } });
  assert.equal(edited.statusCode, 200);
  assert.ok(edited.json().understood.some((l: string) => l.includes('25%')));

  const noExec = await app.inject({ method: 'POST', url: `/v1/agents/${id}/launch`, headers: A });
  assert.equal(noExec.statusCode, 503);

  db.prepare("UPDATE agents SET status = 'live' WHERE id = ?").run(id);
  const frozen = await app.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: A, payload: { strategy: 'buy everything' } });
  assert.equal(frozen.statusCode, 409);
  assert.match(frozen.json().error, /frozen/);

  const badWallet = await app.inject({ method: 'POST', url: '/v1/agents', headers: A, payload: { strategy: 'snipe', name: 'x', ticker: 'x', mode: 'burn', creatorWallet: 'not-a-wallet-not-a-wallet-not-a-wallet' } });
  assert.equal(badWallet.statusCode, 400);

  const list = await app.inject({ method: 'GET', url: '/v1/agents' });
  assert.equal(list.json().agents.length, 1);
  const dec = await app.inject({ method: 'GET', url: `/v1/agents/${id}/decisions` });
  assert.equal(dec.statusCode, 200);
  const adm = await app.inject({ method: 'POST', url: `/v1/admin/agents/${id}/pause`, payload: { paused: true } });
  assert.equal(adm.statusCode, 401);

  const spec = await app.inject({ method: 'GET', url: '/docs/json' });
  assert.equal(spec.statusCode, 200);
  assert.ok(spec.json().paths['/v1/agents/{id}/launch']);
  await app.close();
});
