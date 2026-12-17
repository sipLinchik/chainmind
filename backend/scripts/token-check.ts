// Launch check of the platform token CA (deploy/launch.sh check): read-only, no keys, no Helius.
//   node scripts/token-check.ts <CA> [--json]
//   EXPECT_SYMBOL=CHAINMIND (default) | RPC_URL=<mainnet rpc> (default: free mainnet-beta, then publicnode)
// Exit 0 = OK or only warnings, 1 = a blocker (do not run `go`).
import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { OnlinePumpSdk, bondingCurvePda } from '@pump-fun/pump-sdk';

const ca = (process.argv[2] ?? '').trim();
const asJson = process.argv.includes('--json');
const EXPECT = (process.env.EXPECT_SYMBOL ?? 'CHAINMIND').toUpperCase();
const RPCS = [process.env.RPC_URL, 'https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'].filter(Boolean) as string[];
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const WSOL = 'So11111111111111111111111111111111111111112';
const META_PROGRAM = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
// Token-2022 extensions that let someone take or freeze holders' tokens, or tax transfers: a launch blocker
const BAD_EXT = ['permanentDelegate', 'transferHook', 'transferFeeConfig', 'nonTransferable', 'defaultAccountState', 'pausableConfig', 'confidentialTransferMint'];

const fails: string[] = []; const warns: string[] = []; const facts: Record<string, unknown> = { ca };
const fail = (s: string) => fails.push(s); const warn = (s: string) => warns.push(s);

async function withRpc<T>(fn: (c: Connection) => Promise<T>): Promise<T> {
  let last: unknown;
  for (const u of RPCS) { try { return await fn(new Connection(u, 'confirmed')); } catch (e) { last = e; } }
  throw last;
}

async function solUsd(): Promise<number | null> {
  try {
    const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${WSOL}`, { signal: AbortSignal.timeout(6000) });
    const j = await r.json() as Record<string, { usdPrice?: number }>; if (j[WSOL]?.usdPrice) return j[WSOL].usdPrice!;
  } catch { /* next */ }
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', { signal: AbortSignal.timeout(6000) });
    return ((await r.json()) as { solana?: { usd?: number } }).solana?.usd ?? null;
  } catch { return null; }
}

function borshStr(b: Buffer, o: number): [string, number] { const n = b.readUInt32LE(o); return [b.subarray(o + 4, o + 4 + n).toString('utf8').replace(/\0+$/, '').trim(), o + 4 + n]; }

async function main() {
  let mint: PublicKey;
  try { mint = new PublicKey(ca); } catch { fail('not a valid address'); return; }
  const info = await withRpc(c => c.getParsedAccountInfo(mint));
  const acc = info.value;
  if (!acc) { fail('account not found on mainnet (typo, or devnet address?)'); return; }
  const owner = acc.owner.toBase58();
  const parsed = (acc.data as { parsed?: { type?: string; info?: Record<string, unknown> } }).parsed;
  if (![TOKEN, TOKEN22].includes(owner) || parsed?.type !== 'mint') { fail(`not a token mint (owner ${owner})`); return; }
  const mi = parsed.info as { decimals: number; supply: string; mintAuthority: string | null; freezeAuthority: string | null; extensions?: { extension: string; state?: Record<string, unknown> }[] };
  facts.tokenProgram = owner === TOKEN22 ? 'Token-2022' : 'SPL Token (classic)';
  facts.decimals = mi.decimals; facts.supply = Number(mi.supply) / 10 ** mi.decimals;
  facts.mintAuthority = mi.mintAuthority; facts.freezeAuthority = mi.freezeAuthority;
  if (mi.mintAuthority) fail(`mint authority is set (${mi.mintAuthority}): supply can be inflated`);
  if (mi.freezeAuthority) fail(`freeze authority is set (${mi.freezeAuthority}): holders can be frozen`);
  if (mi.decimals !== 6) warn(`decimals ${mi.decimals} (pump.fun coins have 6)`);
  const exts = (mi.extensions ?? []).map(e => e.extension);
  facts.extensions = exts;
  for (const e of exts) if (BAD_EXT.includes(e)) fail(`Token-2022 extension ${e}`);
  // name / ticker: Token-2022 metadata extension, else Metaplex metadata account
  let name = '', symbol = '', uri = '';
  const tm = mi.extensions?.find(e => e.extension === 'tokenMetadata')?.state as { name?: string; symbol?: string; uri?: string; updateAuthority?: string | null } | undefined;
  if (tm) { name = tm.name ?? ''; symbol = tm.symbol ?? ''; uri = tm.uri ?? ''; facts.metadataUpdateAuthority = tm.updateAuthority ?? null; }
  else {
    const [pda] = PublicKey.findProgramAddressSync([Buffer.from('metadata'), META_PROGRAM.toBuffer(), mint.toBuffer()], META_PROGRAM);
    const m = await withRpc(c => c.getAccountInfo(pda)).catch(() => null);
    if (m) {
      let o = 1 + 32 + 32; [name, o] = borshStr(m.data, o); [symbol, o] = borshStr(m.data, o); [uri] = borshStr(m.data, o);
      facts.metadataUpdateAuthority = new PublicKey(m.data.subarray(1, 33)).toBase58();
    }
  }
  Object.assign(facts, { name, symbol, uri });
  if (!symbol) warn('no name / ticker metadata found');
  else if (symbol.replace(/^\$/, '').toUpperCase() !== EXPECT) warn(`ticker is "${symbol}", expected ${EXPECT}`);

  // pump.fun bonding curve: price, graduation, creation flags
  const sol = await solUsd(); facts.solUsd = sol;
  const bc = await withRpc(c => new OnlinePumpSdk(c).fetchBondingCurve(mint)).catch(() => null);
  if (!bc) {
    facts.pumpCurve = null;
    warn('no pump.fun bonding curve: price comes from Jupiter (graduated or not a pump.fun coin)');
    try {
      const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${ca}`, { signal: AbortSignal.timeout(6000) });
      const j = await r.json() as Record<string, { usdPrice?: number }>; facts.priceUsd = j[ca]?.usdPrice ?? null;
    } catch { facts.priceUsd = null; }
    if (facts.priceUsd == null) fail('no price source (no pump.fun curve, no Jupiter price): tiers would not work');
  } else {
    const quote = bc.quoteMint?.toBase58?.() ?? WSOL;
    const solQuoted = [WSOL, '11111111111111111111111111111111'].includes(quote);
    const vq = Number(bc.virtualQuoteReserves.toString()); const vt = Number(bc.virtualTokenReserves.toString());
    const priceSol = solQuoted && vt > 0 ? (vq / LAMPORTS_PER_SOL) / (vt / 10 ** mi.decimals) : null;
    const realSol = Number(bc.realQuoteReserves.toString()) / LAMPORTS_PER_SOL;
    // graduation at ~85 SOL real reserves (pump.fun default); progress by tokens left on the curve
    const initialReal = 793_100_000 * 10 ** mi.decimals;
    const progress = Math.max(0, Math.min(100, 100 - (Number(bc.realTokenReserves.toString()) / initialReal) * 100));
    facts.pumpCurve = {
      pda: bondingCurvePda(mint).toBase58(), complete: bc.complete, creator: bc.creator.toBase58(), quoteMint: quote,
      mayhem: bc.isMayhemMode, cashback: bc.isCashbackCoin, holderReward: (bc as { isHolderReward?: boolean }).isHolderReward ?? false,
      creatorFeeBps: Number((bc as { creatorFeeBps?: { toString(): string } }).creatorFeeBps?.toString() ?? 0),
      realSol: +realSol.toFixed(4), progressPct: +progress.toFixed(2),
    };
    facts.priceSol = priceSol; facts.priceUsd = priceSol != null && sol ? priceSol * sol : null;
    facts.marketCapUsd = facts.priceUsd != null ? (facts.priceUsd as number) * (facts.supply as number) : null;
    if (!solQuoted) fail(`curve is quoted in ${quote}, not SOL: price / buyback code expects SOL`);
    if (bc.isMayhemMode) warn('Mayhem mode is ON');
    if (bc.isCashbackCoin) warn('Cashback coin');
    if ((bc as { isHolderReward?: boolean }).isHolderReward) warn('holder rewards ON: creator fees go to holders, not to the owner wallet');
    if (bc.complete) warn('curve complete (graduated): price via the pool / Jupiter');
    if (facts.priceUsd == null && !bc.complete) fail('no USD price (SOL price source down?)');
  }
  // tiers in USD: how many tokens Holder ($100) / Pro ($1000) means at this price
  const p = facts.priceUsd as number | null;
  if (p) facts.tierTokens = { holder100usd: Math.ceil(100 / p), pro1000usd: Math.ceil(1000 / p), holderPctSupply: +((100 / p) / (facts.supply as number) * 100).toFixed(3), proPctSupply: +((1000 / p) / (facts.supply as number) * 100).toFixed(3) };
}

await main().catch(e => fail(`RPC error: ${String((e as Error).message).slice(0, 200)}`));
const verdict = fails.length ? 'CHECK_FAIL' : warns.length ? 'CHECK_WARN' : 'CHECK_OK';
if (asJson) console.log(JSON.stringify({ verdict, facts, fails, warns }));
else {
  console.log(`# token check ${new Date().toISOString()}`);
  for (const [k, v] of Object.entries(facts)) console.log(`${k.padEnd(24)} ${typeof v === 'object' && v !== null ? JSON.stringify(v) : v}`);
  for (const f of fails) console.log(`FAIL  ${f}`);
  for (const w of warns) console.log(`WARN  ${w}`);
  console.log(verdict);
}
process.exit(fails.length ? 1 : 0);
