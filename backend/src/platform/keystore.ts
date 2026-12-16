// Encrypted key storage for portfolio wallets: AES-256-GCM, master key from WALLET_ENC_KEY
// (32 bytes hex, kept only in the server env), random IV per key, wallet address as AAD.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';

let devKey: Buffer | null = null;
function masterKey(): Buffer {
  const hex = (process.env.WALLET_ENC_KEY ?? '').trim();
  if (hex) {
    const k = Buffer.from(hex, 'hex');
    if (k.length !== 32) throw new Error('WALLET_ENC_KEY must be 32 bytes hex');
    return k;
  }
  if (process.env.NODE_ENV === 'production') throw new Error('WALLET_ENC_KEY is not set');
  devKey ??= randomBytes(32);
  return devKey;
}

export function encryptSecret(secret: Uint8Array, address: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', masterKey(), iv);
  c.setAAD(Buffer.from(address));
  const ct = Buffer.concat([c.update(secret), c.final()]);
  return [iv, c.getAuthTag(), ct].map(b => b.toString('base64')).join('.');
}
export function decryptSecret(enc: string, address: string): Uint8Array {
  const [iv, tag, ct] = enc.split('.').map(s => Buffer.from(s, 'base64'));
  const d = createDecipheriv('aes-256-gcm', masterKey(), iv);
  d.setAAD(Buffer.from(address));
  d.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([d.update(ct), d.final()]));
}
export function keypairFrom(enc: string, address: string): Keypair {
  const kp = Keypair.fromSecretKey(decryptSecret(enc, address));
  if (kp.publicKey.toBase58() !== address) throw new Error('key mismatch');
  return kp;
}

/** Accepts base58 (Phantom/Solflare export) or a JSON byte array (solana-keygen). */
export function parsePrivateKey(input: string): Keypair {
  const s = input.trim();
  let bytes: Uint8Array;
  try {
    bytes = s.startsWith('[') ? Uint8Array.from(JSON.parse(s) as number[]) : bs58.decode(s);
  } catch { throw new Error('private key format not recognised (base58 or [..] byte array)'); }
  if (bytes.length === 64) return Keypair.fromSecretKey(bytes);
  if (bytes.length === 32) return Keypair.fromSeed(bytes);
  throw new Error('private key must be 64 bytes (or a 32-byte seed)');
}
