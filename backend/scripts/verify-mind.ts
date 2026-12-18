// verify-mind.ts: check a Chainmind agent's Proof of Mind without trusting Chainmind.
// No dependencies, Node.js 22.6+ (node 24 runs .ts directly). It downloads the published documents from the
// Chainmind API and checks every hash itself, then reads the agent account and the transactions from a
// Solana RPC of your choice.
//
//   node verify-mind.ts agent <agent id>            brain fingerprints + the whole hash chain vs the agent account
//   node verify-mind.ts decision <decision id>      one decision: JSON -> leaf -> Merkle path -> root -> tx -> chain
//   options: --api https://api.usechainmind.xyz  --rpc https://api.mainnet-beta.solana.com  --deep (agent: also fetch every tx)
//
// Rules (the same in the program and the API):
//   canonical JSON = keys sorted, no whitespace; leaf / fingerprint = sha256(utf8 bytes of that JSON)
//   Merkle node = sha256(0x01 || left || right), an odd last node moves up unchanged
//   agent account: log_hash = sha256(log_hash || entry) for every LogDecisions instruction (data = 13 | entry[32] | count u32 LE),
//   log_count = sum of counts; log_count is a u64 at byte 256, log_hash the 32 bytes at 264
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const API = opt('--api', 'https://api.usechainmind.xyz').replace(/\/+$/, '');
const RPC = opt('--rpc', 'https://api.mainnet-beta.solana.com');
const DEEP = args.includes('--deep');
const pos: string[] = [];
for (let i = 0; i < args.length; i++) { if (args[i] === '--api' || args[i] === '--rpc') { i++; continue; } if (!args[i].startsWith('--')) pos.push(args[i]); }
const [mode, id] = pos;

let failed = 0;
const ok = (cond: boolean, msg: string, extra = '') => { console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}${extra ? `  ${extra}` : ''}`); if (!cond) failed++; return cond; };

function canonical(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(x => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}
const sha = (...parts: Uint8Array[]) => createHash('sha256').update(Buffer.concat(parts)).digest();
const hex = (s: string) => Buffer.from(s, 'hex');
const chainNext = (prev: string, entry: string) => sha(hex(prev), hex(entry)).toString('hex');
const ZERO = '0'.repeat(64);
function rootFromPath(leaf: string, path: { side: 'left' | 'right'; hash: string }[]) {
  let h = hex(leaf);
  for (const s of path) h = s.side === 'right' ? sha(Buffer.from([1]), h, hex(s.hash)) : sha(Buffer.from([1]), hex(s.hash), h);
  return h.toString('hex');
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s: string): Buffer {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new Error('bad base58'); n = n * 58n + BigInt(i); }
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== '1') break; bytes.unshift(0); }
  return Buffer.from(bytes);
}

async function get(path: string) {
  const r = await fetch(`${API}${path}`, { headers: process.env.CM_ADMIN_TOKEN ? { 'x-admin-token': process.env.CM_ADMIN_TOKEN } : {} });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json() as Promise<any>;
}
async function rpc(method: string, params: unknown[]) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (r.status === 429) { await new Promise(res => setTimeout(res, 1500 * (i + 1))); continue; }
    const j = await r.json() as any;
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  }
  throw new Error(`${method}: rate limited`);
}

async function readAccount(account: string, program: string) {
  const res = await rpc('getAccountInfo', [account, { encoding: 'base64', commitment: 'confirmed' }]);
  if (!res?.value) throw new Error('agent account not found');
  const d = Buffer.from(res.value.data[0], 'base64');
  ok(res.value.owner === program, 'agent account is owned by the Chainmind program', program);
  return { logCount: Number(d.readBigUInt64LE(256)), logHash: d.subarray(264, 296).toString('hex') };
}

/** The tx succeeded and has a LogDecisions instruction of the program for this agent account with this entry. */
async function checkTx(sig: string, program: string, account: string, entry: string, count: number) {
  const tx = await rpc('getTransaction', [sig, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
  if (!tx) return ok(false, `tx ${sig.slice(0, 12)}… found`);
  const keys: string[] = [...tx.transaction.message.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
  const hit = tx.transaction.message.instructions.some((ix: { programIdIndex: number; accounts: number[]; data: string }) => {
    if (keys[ix.programIdIndex] !== program) return false;
    const data = b58decode(ix.data);
    return data.length === 37 && data[0] === 13 && data.subarray(1, 33).toString('hex') === entry && data.readUInt32LE(33) === count && keys[ix.accounts[2]] === account;
  });
  return ok(!tx.meta?.err && hit, `tx ${sig.slice(0, 12)}… writes ${entry.slice(0, 12)}… (count ${count}) into the agent account`);
}

async function verifyChain(p: any) {
  let h = ZERO, n = 0;
  for (const e of p.chain) { h = chainNext(h, e.entry); n += e.count; }
  const on = await readAccount(p.agent.account, p.program);
  ok(on.logHash === h && on.logCount === n, `replayed ${p.chain.length} chain entries = onchain log_hash`, `onchain ${on.logHash.slice(0, 16)}… count ${on.logCount}, replayed ${h.slice(0, 16)}… count ${n}`);
}

async function agent(agentId: string) {
  const p = await get(`/v1/agents/${encodeURIComponent(agentId)}/proofs?limit=500`);
  console.log(`agent ${p.agent.name} (${p.agent.id}), account ${p.agent.account}, program ${p.program}`);
  for (const m of p.minds) {
    const doc = JSON.parse(m.json);
    ok(createHash('sha256').update(m.json).digest('hex') === m.hash && canonical(doc) === m.json,
      `brain fingerprint ${m.hash.slice(0, 16)}… = sha256(canonical JSON)`, `${doc.brain.ai.provider} parse=${doc.brain.ai.models.parse} sensor=${doc.brain.ai.models.sensor}, engine ${doc.brain.engine.version}${m.retroactive ? ', recorded after launch (retroactive)' : ''}`);
    const inChain = p.chain.find((e: { entry: string }) => e.entry === m.hash);
    if (m.status === 'confirmed') ok(!!inChain, '  it is in the agent account hash chain', inChain?.tx ?? '');
    else console.log(`     not onchain yet (${m.status})`);
  }
  await verifyChain(p);
  if (DEEP) for (const e of p.chain) if (e.tx) await checkTx(e.tx, p.program, p.agent.account, e.entry, e.count);
}

async function decision(decisionId: string) {
  const p = await get(`/v1/decisions/${encodeURIComponent(decisionId)}/proof`);
  console.log(`decision ${p.decision.id}: ${p.decision.action} ${p.decision.symbol ?? p.decision.mint ?? ''} "${p.decision.reason}"`);
  if (!p.json) { ok(false, 'decision document exists', p.note ?? ''); return; }
  const doc = JSON.parse(p.json);
  ok(canonical(doc) === p.json, 'decision JSON is canonical');
  ok(createHash('sha256').update(p.json).digest('hex') === p.leaf, `leaf = sha256(JSON) ${p.leaf.slice(0, 16)}…`);
  ok(doc.id === p.decision.id && doc.agent === p.decision.agentId && doc.action === p.decision.action, 'JSON is this decision of this agent');
  if (!p.commit || p.commit.status !== 'confirmed') { console.log(`     not committed onchain yet, next batch ~${p.nextBatchAt ? new Date(p.nextBatchAt).toISOString() : 'soon'}`); return; }
  ok(rootFromPath(p.leaf, p.path) === p.commit.root, `Merkle path (${p.path.length} steps) leads to root ${p.commit.root.slice(0, 16)}…`);
  const proofs = await get(`/v1/agents/${encodeURIComponent(p.decision.agentId)}/proofs?limit=1`);
  await checkTx(p.commit.tx, proofs.program, proofs.agent.account, p.commit.root, p.commit.count);
  ok(proofs.chain.some((e: { entry: string }) => e.entry === p.commit.root), 'root is in the agent account hash chain');
  if (doc.mind) ok(proofs.chain.some((e: { entry: string }) => e.entry === doc.mind), `decision made by brain ${doc.mind.slice(0, 16)}…, which is in the chain`);
  await verifyChain(proofs);
}

if (mode === 'agent' && id) await agent(id);
else if (mode === 'decision' && id) await decision(id);
else { console.log('usage: node verify-mind.ts agent <agent id> | decision <decision id> [--api URL] [--rpc URL] [--deep]'); process.exit(2); }
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
process.exit(failed ? 1 : 0);
