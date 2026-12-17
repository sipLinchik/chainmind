// Auth: user sessions (Privy when PRIVY_APP_ID is set, Sign-In With Solana otherwise), admin
// password login (scrypt hash + brute-force lockout), signed stateless session tokens.
import { createHmac, createPublicKey, randomBytes, scryptSync, timingSafeEqual, verify as edVerify, createVerify, randomUUID } from 'node:crypto';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import type { DB } from '../db.ts';

const env = (k: string, d = '') => (process.env[k] ?? d).trim();

export class AuthError extends Error { status: number; constructor(status: number, m: string) { super(m); this.status = status; } }

let devSecret: string | null = null;
function sessionSecret(): string {
  const s = env('SESSION_SECRET');
  if (s) return s;
  devSecret ??= randomBytes(32).toString('hex'); // dev/test only: sessions die on restart
  return devSecret;
}
const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export interface Session { kind: 'user' | 'admin'; uid: string; wallet?: string; iat: number; exp: number }

export function signSession(s: Omit<Session, 'iat' | 'exp'>, ttlMs: number): string {
  const now = Date.now();
  const body = b64u(JSON.stringify({ ...s, iat: now, exp: now + ttlMs }));
  return `${body}.${b64u(createHmac('sha256', sessionSecret()).update(body).digest())}`;
}
export function readSession(token: string | undefined): Session | null {
  if (!token) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const want = createHmac('sha256', sessionSecret()).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString()) as Session;
    return s.exp > Date.now() ? s : null;
  } catch { return null; }
}
export function bearer(h: string | undefined): string | undefined {
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
}

// ------------------------------------------------------------ users
export interface UserRow { id: string; wallet: string; privy_id: string | null; x_handle: string | null; x_id: string | null; beta_tier: string | null; created_at: number; last_login_at: number | null }
export function upsertUser(db: DB, wallet: string, extra: { privyId?: string; xHandle?: string | null; xId?: string | null } = {}): UserRow {
  const now = Date.now();
  let u = db.prepare('SELECT * FROM users WHERE wallet = ?').get(wallet) as UserRow | undefined;
  if (!u) {
    db.prepare('INSERT INTO users (id, wallet, privy_id, x_handle, x_id, created_at, last_login_at) VALUES (?,?,?,?,?,?,?)')
      .run(randomUUID().replace(/-/g, '').slice(0, 16), wallet, extra.privyId ?? null, extra.xHandle ?? null, extra.xId ?? null, now, now);
  } else {
    db.prepare('UPDATE users SET last_login_at = ?, privy_id = COALESCE(?, privy_id), x_handle = COALESCE(?, x_handle), x_id = COALESCE(?, x_id) WHERE id = ?')
      .run(now, extra.privyId ?? null, extra.xHandle ?? null, extra.xId ?? null, u.id);
  }
  u = db.prepare('SELECT * FROM users WHERE wallet = ?').get(wallet) as unknown as UserRow;
  return u;
}

// ------------------------------------------------------------ Sign-In With Solana
const nonces = new Map<string, { wallet: string; exp: number }>();
export function authMode(): 'privy' | 'siws' { return env('PRIVY_APP_ID') ? 'privy' : 'siws'; }

export function siwsMessage(wallet: string, domain = env('AUTH_DOMAIN', 'usechainmind.xyz')): { message: string; nonce: string } {
  try { new PublicKey(wallet); } catch { throw new AuthError(400, 'invalid wallet'); }
  const nonce = randomBytes(12).toString('hex');
  for (const [k, v] of nonces) if (v.exp < Date.now()) nonces.delete(k);
  nonces.set(nonce, { wallet, exp: Date.now() + 5 * 60_000 });
  const message = `${domain} wants you to sign in with your Solana account:\n${wallet}\n\nSign in to Chainmind. This request will not trigger a transaction or cost any fees.\n\nNonce: ${nonce}\nIssued At: ${new Date().toISOString()}`;
  return { message, nonce };
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
export function verifyEd25519(wallet: string, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, new PublicKey(wallet).toBuffer()]), format: 'der', type: 'spki' });
    return edVerify(null, message, key, signature);
  } catch { return false; }
}

export function verifySiws(wallet: string, message: string, signatureB58: string): void {
  const m = /Nonce: ([0-9a-f]{24})/.exec(message);
  const n = m ? nonces.get(m[1]) : undefined;
  if (!m || !n || n.exp < Date.now() || n.wallet !== wallet || !message.includes(`\n${wallet}\n`)) throw new AuthError(401, 'sign-in request expired, try again');
  let sig: Uint8Array;
  try { sig = bs58.decode(signatureB58); } catch { throw new AuthError(400, 'bad signature encoding'); }
  if (!verifyEd25519(wallet, Buffer.from(message, 'utf8'), sig)) throw new AuthError(401, 'signature does not match the wallet');
  nonces.delete(m[1]);
}

// ------------------------------------------------------------ Privy
let jwks: { at: number; keys: { kid: string; pem: ReturnType<typeof createPublicKey> }[] } | null = null;
async function privyKeys(): Promise<{ kid: string; pem: ReturnType<typeof createPublicKey> }[]> {
  const pem = env('PRIVY_VERIFICATION_KEY').replace(/\\n/g, '\n');
  if (pem) return [{ kid: '*', pem: createPublicKey(pem) }];
  if (jwks && Date.now() - jwks.at < 3_600_000) return jwks.keys;
  const r = await fetch(`https://auth.privy.io/api/v1/apps/${env('PRIVY_APP_ID')}/jwks.json`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new AuthError(503, 'Privy keys unavailable');
  const j = await r.json() as { keys: (Record<string, string>)[] };
  jwks = { at: Date.now(), keys: j.keys.map(k => ({ kid: k.kid, pem: createPublicKey({ key: k as unknown as Parameters<typeof createPublicKey>[0] & object as never, format: 'jwk' }) })) };
  return jwks.keys;
}
/** Verifies a Privy ES256 JWT (access or identity token) and returns its claims. */
export async function verifyPrivyJwt(token: string): Promise<Record<string, unknown>> {
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new AuthError(401, 'bad Privy token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg: string; kid?: string };
  if (header.alg !== 'ES256') throw new AuthError(401, 'bad Privy token alg');
  const keys = await privyKeys();
  const key = keys.find(k => k.kid === '*' || k.kid === header.kid);
  if (!key) throw new AuthError(401, 'unknown Privy key');
  const v = createVerify('SHA256');
  v.update(`${h}.${p}`);
  if (!v.verify({ key: key.pem, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))) throw new AuthError(401, 'Privy token signature invalid');
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
  if (claims.iss !== 'privy.io' || claims.aud !== env('PRIVY_APP_ID')) throw new AuthError(401, 'Privy token is for another app');
  if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) throw new AuthError(401, 'Privy token expired');
  return claims;
}
/** Identity token: Solana wallet (required) and X account (optional) from linked_accounts.
 *  Access token (when identity tokens are off in the Privy dashboard): verified the same way, then the linked
 *  accounts come from the Privy REST API with the app secret (PRIVY_APP_SECRET). */
export async function privyIdentity(idToken: string, kind: 'id' | 'access' = 'id'): Promise<{ privyId: string; wallet: string; xHandle: string | null; xId: string | null }> {
  const c = await verifyPrivyJwt(idToken);
  if (kind === 'access') {
    const secret = env('PRIVY_APP_SECRET');
    if (!secret) throw new AuthError(400, 'identity token required');
    const r = await fetch(`https://auth.privy.io/api/v1/users/${encodeURIComponent(String(c.sub))}`, {
      headers: { authorization: `Basic ${Buffer.from(`${env('PRIVY_APP_ID')}:${secret}`).toString('base64')}`, 'privy-app-id': env('PRIVY_APP_ID') },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new AuthError(503, 'Privy user lookup failed');
    c.linked_accounts = ((await r.json()) as { linked_accounts?: unknown }).linked_accounts ?? [];
  }
  const linked = (typeof c.linked_accounts === 'string' ? JSON.parse(c.linked_accounts) : c.linked_accounts ?? []) as Record<string, string>[];
  const sol = linked.find(a => a.type === 'wallet' && (a.chain_type === 'solana'));
  if (!sol) throw new AuthError(400, 'connect a Solana wallet to sign in');
  const x = linked.find(a => a.type === 'twitter_oauth');
  return { privyId: String(c.sub), wallet: sol.address, xHandle: x?.username ?? null, xId: x?.subject ?? null };
}

// ------------------------------------------------------------ admin password
export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const h = scryptSync(pw, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  // ':' separators: safe in docker env files (no '$' interpolation)
  return `scrypt:32768:8:1:${salt.toString('base64')}:${h.toString('base64')}`;
}
export function checkPassword(pw: string, stored: string): boolean {
  const [alg, N, r, p, salt, hash] = stored.split(stored.includes(':') ? ':' : '$');
  if (alg !== 'scrypt' || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = scryptSync(pw, Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p, maxmem: 64 * 1024 * 1024 });
  return timingSafeEqual(got, want);
}

/** Per-IP lockout with exponential backoff, plus a global circuit breaker. */
export class LoginGuard {
  perIp = new Map<string, { fails: number; lockedUntil: number }>();
  globalFails: number[] = [];
  globalLockedUntil = 0;
  maxPerIp: number; baseLockMs: number; globalMax: number; now: () => number;
  constructor(maxPerIp = 5, baseLockMs = 15 * 60_000, globalMax = 30, now: () => number = Date.now) {
    this.maxPerIp = maxPerIp; this.baseLockMs = baseLockMs; this.globalMax = globalMax; this.now = now;
  }
  check(ip: string): void {
    const t = this.now();
    if (this.globalLockedUntil > t) throw new AuthError(429, `admin login is locked for ${Math.ceil((this.globalLockedUntil - t) / 60_000)} min (too many failed attempts)`);
    const e = this.perIp.get(ip);
    if (e && e.lockedUntil > t) throw new AuthError(429, `too many attempts, try again in ${Math.ceil((e.lockedUntil - t) / 60_000)} min`);
  }
  /** Returns true when the global breaker just tripped (alert the admin). */
  fail(ip: string): boolean {
    const t = this.now();
    const e = this.perIp.get(ip) ?? { fails: 0, lockedUntil: 0 };
    e.fails++;
    if (e.fails >= this.maxPerIp) e.lockedUntil = t + this.baseLockMs * 2 ** Math.min(6, Math.floor(e.fails / this.maxPerIp) - 1);
    this.perIp.set(ip, e);
    this.globalFails = this.globalFails.filter(x => x > t - 3_600_000);
    this.globalFails.push(t);
    if (this.globalFails.length >= this.globalMax && this.globalLockedUntil <= t) { this.globalLockedUntil = t + this.baseLockMs; return true; }
    return false;
  }
  ok(ip: string) { this.perIp.delete(ip); }
}
