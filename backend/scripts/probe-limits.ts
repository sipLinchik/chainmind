// Probe the real rate limits of the shared Jupiter key and the Helius key (small bursts, read-only).
//   JUPITER_API_KEY=.. HELIUS_API_KEY=.. node scripts/probe-limits.ts [burst=20]
const burst = parseInt(process.argv[2] ?? '20');
const jk = process.env.JUPITER_API_KEY ?? '';
const hk = process.env.HELIUS_API_KEY ?? '';
const SOL = 'So11111111111111111111111111111111111111112';

async function shot(name: string, n: number, fn: (i: number) => Promise<Response>) {
  const t0 = Date.now();
  const res = await Promise.all(Array.from({ length: n }, (_, i) => fn(i).then(r => ({ s: r.status, h: r.headers })).catch(e => ({ s: 0, h: null as Headers | null, e }))));
  const codes: Record<number, number> = {};
  for (const r of res) codes[r.s] = (codes[r.s] ?? 0) + 1;
  const h = res.find(r => r.h)?.h;
  const rl = h ? [...h.entries()].filter(([k]) => /rate|limit|retry/i.test(k)).map(([k, v]) => `${k}=${v}`).join(' ') : '';
  console.log(`${name}: ${n} parallel in ${Date.now() - t0} ms -> ${JSON.stringify(codes)} ${rl}`);
}

async function paced(name: string, rps: number, seconds: number, fn: (i: number) => Promise<Response>) {
  const codes: Record<number, number> = {};
  const all: Promise<void>[] = [];
  for (let i = 0; i < rps * seconds; i++) {
    all.push(fn(i).then(r => { codes[r.status] = (codes[r.status] ?? 0) + 1; }).catch(() => { codes[0] = (codes[0] ?? 0) + 1; }));
    await new Promise(r => setTimeout(r, 1000 / rps));
  }
  await Promise.all(all);
  console.log(`${name}: ${rps} rps for ${seconds}s -> ${JSON.stringify(codes)}`);
}

const jup = (i: number) => fetch(`https://api.jup.ag/price/v3?ids=${SOL}&n=${i}`, { headers: { 'x-api-key': jk } });
const hel = (i: number) => fetch(`https://mainnet.helius-rpc.com/?api-key=${hk}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'getSlot' }) });

if (jk) {
  await shot('jupiter burst', burst, jup);
  await new Promise(r => setTimeout(r, 11_000));
  for (const rps of [1, 2, 5]) { await paced('jupiter paced', rps, 10, jup); await new Promise(r => setTimeout(r, 11_000)); }
}
if (hk) {
  await shot('helius burst', burst * 2, hel);
  await new Promise(r => setTimeout(r, 2_000));
  for (const rps of [10, 25, 50]) { await paced('helius paced', rps, 5, hel); await new Promise(r => setTimeout(r, 2_000)); }
}
