// Load test of the public API as real users would hit it (run from any machine).
//   BASE=https://preview.usechainmind.xyz USERS=30 CONC=50 READ_SECONDS=60 node scripts/load-test.ts [out.json]
// Phases: sign-in (SIWS, real signatures) -> portfolio wallet per user -> agent drafts (strategy
// compile) -> mixed reads (leaderboard, agents, decisions, feed, portfolio, prize...) -> copy trading
// starts -> optional real devnet launches (LAUNCH=N, FUND_KEY=<devnet keypair json> pays the banks).
import { writeFileSync, readFileSync } from 'node:fs';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair, Connection, SystemProgram, Transaction, sendAndConfirmTransaction, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';

const BASE = process.env.BASE ?? 'https://preview.usechainmind.xyz';
const USERS = parseInt(process.env.USERS ?? '30');
const CONC = parseInt(process.env.CONC ?? '50');
const READ_SECONDS = parseInt(process.env.READ_SECONDS ?? '60');
const DRAFTS = parseInt(process.env.DRAFTS ?? String(CONC));
const LAUNCH = parseInt(process.env.LAUNCH ?? '0');
const BANK = BigInt(process.env.LAUNCH_BANK_LAMPORTS ?? '5000000');
const out = process.argv[2] ?? `load-${Date.now()}.json`;

interface Sample { name: string; ms: number; status: number; err?: string }
const samples: Sample[] = [];
const phases: Record<string, { startedAt: number; ms: number; n: number }> = {};

async function call(name: string, method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  const t0 = performance.now();
  let status = 0, json: any = null, err: string | undefined;
  try {
    const r = await fetch(BASE + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
    status = r.status;
    const t = await r.text();
    try { json = JSON.parse(t); } catch { json = t; }
    if (status >= 400) err = typeof json === 'object' ? json?.error ?? json?.message : String(json).slice(0, 100);
  } catch (e) { err = String((e as Error).message).slice(0, 100); }
  samples.push({ name, ms: performance.now() - t0, status, err });
  return { status, json };
}

async function pool<T>(items: T[], conc: number, fn: (x: T, i: number) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}
async function phase(name: string, fn: () => Promise<number>) {
  const t0 = Date.now();
  const n = await fn();
  phases[name] = { startedAt: t0, ms: Date.now() - t0, n };
  console.log(`phase ${name}: ${n} actions in ${Date.now() - t0} ms`);
}

function signMsg(kp: Keypair, msg: string): string {
  const pk = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.slice(0, 32))]), format: 'der', type: 'pkcs8' });
  return bs58.encode(edSign(null, Buffer.from(msg, 'utf8'), pk));
}

const STRATS = [
  'snipe new pump.fun coins where top 10 holders own less than 30%, liquidity above $5k, buy 0.05 SOL, take profit 80%, stop loss 25%',
  'buy new pump coins with more than 50 holders and volume 5m above $3k, 0.02 SOL each, sell at +50% or -20%, max 3 positions',
  'снайпь новые монеты pump.fun, где топ-10 держат меньше 25% и ликвидность больше $8k, ставка 0.03 SOL, тейк 100%, стоп 30%',
  'trade trending tokens with 1h price change above 10% and liquidity over $50k, 0.05 SOL, trailing stop 15%, hold max 120 minutes',
  'buy pump.fun coins younger than 10 minutes with mint authority disabled, dev holds under 5%, 0.01 SOL, take profit 60%, stop 20%',
];

interface U { kp: Keypair; token: string; walletId?: string; walletAddr?: string; agentId?: string }

const users: U[] = Array.from({ length: USERS }, () => ({ kp: Keypair.generate(), token: '' }));

await phase('signin', async () => {
  await pool(users, CONC, async u => {
    const w = u.kp.publicKey.toBase58();
    const n = await call('POST /v1/auth/nonce', 'POST', '/v1/auth/nonce', { wallet: w });
    if (n.status !== 200) return;
    const s = await call('POST /v1/auth/siws', 'POST', '/v1/auth/siws', { wallet: w, message: n.json.message, signature: signMsg(u.kp, n.json.message) });
    if (s.status === 200) u.token = s.json.token;
  });
  return users.length;
});
const signed = users.filter(u => u.token);
console.log(`signed in: ${signed.length}/${users.length}`);

await phase('wallets', async () => {
  await pool(signed, CONC, async u => {
    const r = await call('POST /v1/portfolio/wallets', 'POST', '/v1/portfolio/wallets', { label: 'load' }, u.token);
    if (r.status < 300) { u.walletId = r.json.id ?? r.json.wallet?.id; u.walletAddr = r.json.address ?? r.json.wallet?.address; }
  });
  return signed.length;
});

const drafts: string[] = [];
await phase('drafts', async () => {
  await pool(Array.from({ length: DRAFTS }, (_, i) => i), CONC, async i => {
    const u = signed[i % signed.length];
    const r = await call('POST /v1/agents', 'POST', '/v1/agents', { strategy: STRATS[i % STRATS.length], name: `Load ${i}`, ticker: `LD${i}`, mode: i % 2 ? 'burn' : 'holders' }, u.token);
    if (r.status === 201) { drafts.push(r.json.id); u.agentId ??= r.json.id; }
  });
  return DRAFTS;
});

const live = (await call('GET /v1/agents?status=live', 'GET', '/v1/agents?status=live&limit=200')).json;
const liveIds: string[] = (Array.isArray(live) ? live : live?.agents ?? live?.items ?? []).map((a: any) => a.id);
console.log(`live agents: ${liveIds.length}`);

await phase('reads', async () => {
  const until = Date.now() + READ_SECONDS * 1000;
  let n = 0;
  const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (Date.now() < until) {
      const u = pick(signed);
      const id = liveIds.length ? pick(liveIds) : drafts[0];
      const r = Math.random();
      if (r < 0.18) await call('GET /v1/leaderboard', 'GET', `/v1/leaderboard?tab=${pick(['day', 'all', 'new'])}`);
      else if (r < 0.30) await call('GET /v1/agents', 'GET', '/v1/agents?status=live&limit=50');
      else if (r < 0.45) await call('GET /v1/agents/:id', 'GET', `/v1/agents/${id}`);
      else if (r < 0.55) await call('GET /v1/agents/:id/decisions', 'GET', `/v1/agents/${id}/decisions?limit=50`);
      else if (r < 0.62) await call('GET /v1/agents/:id/positions', 'GET', `/v1/agents/${id}/positions`);
      else if (r < 0.70) await call('GET /v1/feed/trades', 'GET', '/v1/feed/trades');
      else if (r < 0.75) await call('GET /v1/prize', 'GET', '/v1/prize');
      else if (r < 0.87) await call('GET /v1/portfolio', 'GET', '/v1/portfolio', undefined, u.token);
      else if (r < 0.92) await call('GET /v1/me', 'GET', '/v1/me', undefined, u.token);
      else if (r < 0.96) await call('GET /v1/copies', 'GET', '/v1/copies', undefined, u.token);
      else await call('GET /v1/platform', 'GET', '/v1/platform');
      n++;
    }
  }));
  return n;
});

if (liveIds.length) await phase('copies', async () => {
  await pool(signed.filter(u => u.walletId), CONC, async (u, i) => {
    await call('POST /v1/copies', 'POST', '/v1/copies', { agentId: liveIds[i % liveIds.length], walletId: u.walletId, perTradeLamports: 10_000_000, totalLimitLamports: 100_000_000 }, u.token);
  });
  return signed.length;
});

if (LAUNCH > 0 && process.env.FUND_KEY) {
  await phase('launch', async () => {
    const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUND_KEY!, 'utf8'))));
    const c = new Connection(process.env.DEVNET_RPC ?? 'https://api.devnet.solana.com', 'confirmed');
    const who = signed.filter(u => u.walletAddr && u.agentId).slice(0, LAUNCH);
    // one funding tx for all launch wallets (bank + 0.003 SOL for fees / rent)
    const tx = new Transaction();
    for (const u of who) tx.add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: new PublicKey(u.walletAddr!), lamports: Number(BANK + 3_000_000n) }));
    console.log('funding tx', await sendAndConfirmTransaction(c, tx, [funder]));
    await Promise.all(who.map(async u => {
      const r = await call('POST /v1/agents/:id/launch', 'POST', `/v1/agents/${u.agentId}/launch`, { walletId: u.walletId, bankLamports: BANK.toString() }, u.token);
      console.log('launch', u.agentId, r.status, r.json?.mint ?? r.json?.error, r.json?.funding?.tx ?? r.json?.funding?.error ?? '');
    }));
    return who.length;
  });
}

// ------------------------------------------------------------ report
const by = new Map<string, Sample[]>();
for (const s of samples) by.set(s.name, [...(by.get(s.name) ?? []), s]);
const q = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
const rows = [...by].map(([name, ss]) => {
  const ms = ss.map(s => s.ms).sort((a, b) => a - b);
  const errs = ss.filter(s => s.status === 0 || s.status >= 400);
  const errKinds: Record<string, number> = {};
  for (const e of errs) errKinds[`${e.status} ${e.err ?? ''}`.trim()] = (errKinds[`${e.status} ${e.err ?? ''}`.trim()] ?? 0) + 1;
  return { name, n: ss.length, p50: Math.round(q(ms, 0.5)), p95: Math.round(q(ms, 0.95)), max: Math.round(ms.at(-1)!), errors: errs.length, errKinds };
});
const all = samples.map(s => s.ms).sort((a, b) => a - b);
const summary = { base: BASE, users: USERS, signedIn: signed.length, conc: CONC, drafts: drafts.length, liveAgents: liveIds.length, phases,
  total: { n: samples.length, p50: Math.round(q(all, 0.5)), p95: Math.round(q(all, 0.95)), errors: samples.filter(s => s.status === 0 || s.status >= 400).length }, rows };
writeFileSync(out, JSON.stringify(summary, null, 2));
console.log('\n| endpoint | n | p50 ms | p95 ms | max ms | errors |\n|---|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.name} | ${r.n} | ${r.p50} | ${r.p95} | ${r.max} | ${r.errors}${r.errors ? ' ' + JSON.stringify(r.errKinds) : ''} |`);
console.log(`| total | ${summary.total.n} | ${summary.total.p50} | ${summary.total.p95} | | ${summary.total.errors} |`);
console.log('saved', out);
