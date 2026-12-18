// Proof of Mind primitives (no dependencies; the same rules are re-implemented in web/src/lib/pom.ts and
// backend/scripts/verify-mind.ts so anyone can check without our code):
//  - canonical JSON: object keys sorted by UTF-16 code units, no whitespace, JSON.stringify for scalars
//    (undefined fields dropped, non-finite numbers become null)
//  - hash: sha256 of the UTF-8 bytes of the canonical JSON
//  - Merkle tree over decision leaves: node = sha256(0x01 || left || right); an odd last node moves up as is;
//    a single leaf is its own root
//  - hash chain in the agent account (program instruction LogDecisions): next = sha256(prev || entry), starts at 32 zero bytes
import { createHash } from 'node:crypto';

export function canonical(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
  if (typeof v === 'bigint') return JSON.stringify(v.toString());
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(x => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter(k => o[k] !== undefined).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return 'null';
}

export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const sha = (...parts: Uint8Array[]): Buffer => createHash('sha256').update(Buffer.concat(parts)).digest();

export const ZERO32 = '0'.repeat(64);
const NODE = Buffer.from([1]);

export function merkleRoot(leaves: string[]): string {
  if (!leaves.length) throw new Error('no leaves');
  let level: Buffer[] = leaves.map(h => Buffer.from(h, 'hex'));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha(NODE, level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0].toString('hex');
}

export interface PathStep { side: 'left' | 'right'; hash: string }
/** Siblings from the leaf up; side = where the sibling sits. */
export function merklePath(leaves: string[], index: number): PathStep[] {
  if (index < 0 || index >= leaves.length) throw new Error('leaf index out of range');
  const path: PathStep[] = [];
  let level: Buffer[] = leaves.map(h => Buffer.from(h, 'hex'));
  let i = index;
  while (level.length > 1) {
    const sib = i % 2 === 0 ? i + 1 : i - 1;
    if (sib < level.length) path.push({ side: i % 2 === 0 ? 'right' : 'left', hash: level[sib].toString('hex') });
    const next: Buffer[] = [];
    for (let k = 0; k < level.length; k += 2) next.push(k + 1 < level.length ? sha(NODE, level[k], level[k + 1]) : level[k]);
    level = next; i = Math.floor(i / 2);
  }
  return path;
}

export function rootFromPath(leaf: string, path: PathStep[]): string {
  let h: Buffer = Buffer.from(leaf, 'hex');
  for (const s of path) h = s.side === 'right' ? sha(NODE, h, Buffer.from(s.hash, 'hex')) : sha(NODE, Buffer.from(s.hash, 'hex'), h);
  return h.toString('hex');
}

export const chainNext = (prev: string, entry: string) => sha(Buffer.from(prev, 'hex'), Buffer.from(entry, 'hex')).toString('hex');
export const chainReplay = (entries: string[], start = ZERO32) => entries.reduce(chainNext, start);
