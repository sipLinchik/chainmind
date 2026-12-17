// Acceptance helper: open a user session on the API with a throwaway test wallet (Sign-In With Solana,
// real ed25519 signature via node:crypto) and print the wallet + session token (for the browser check of
// signed-in pages). The throwaway key lives in memory only. usage: node scripts/test-session.ts [api]
import { generateKeyPairSync, sign } from 'node:crypto';
import bs58 from 'bs58';
const API = process.argv[2] ?? 'https://api.usechainmind.xyz';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const wallet = bs58.encode(Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url'));
const post = async (p: string, b: unknown) => (await fetch(API + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json() as Promise<Record<string, string>>;
const { message } = await post('/v1/auth/nonce', { wallet });
const signature = bs58.encode(sign(null, Buffer.from(message, 'utf8'), privateKey));
const s = await post('/v1/auth/siws', { wallet, message, signature });
console.log(JSON.stringify({ wallet, token: s.token ?? null, error: s.error ?? null }));
