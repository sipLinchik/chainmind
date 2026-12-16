// Coin image upload (signed-in users): PNG / JPEG / GIF / WEBP up to 1 MB, content-addressed.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../services/agents.ts';

const TYPES: { ext: string; mime: string; magic: (b: Buffer) => boolean }[] = [
  { ext: 'png', mime: 'image/png', magic: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: 'jpg', mime: 'image/jpeg', magic: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'gif', mime: 'image/gif', magic: b => b.subarray(0, 4).toString() === 'GIF8' },
  { ext: 'webp', mime: 'image/webp', magic: b => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' },
];
const Body = z.object({ dataBase64: z.string().min(10).max(1_500_000) }).strict();
const FileP = z.object({ file: z.string().regex(/^[0-9a-f]{64}\.(png|jpg|gif|webp)$/) });

export async function registerUploads(app: FastifyInstance, o: { dir: string; creatorOf: (req: FastifyRequest) => unknown }) {
  mkdirSync(o.dir, { recursive: true });
  app.post('/v1/uploads/image', { bodyLimit: 1_600_000, schema: { tags: ['agents'], summary: 'Upload a coin image (base64, max 1 MB). Returns its public URL.', security: [{ user: [] }],
    body: z.toJSONSchema(Body, { target: 'draft-7' }) as Record<string, unknown> } }, async (req, reply) => {
    o.creatorOf(req);
    const raw = Body.parse(req.body).dataBase64.replace(/^data:[^,]+,/, '');
    const buf = Buffer.from(raw, 'base64');
    if (buf.length > 1_048_576) throw new HttpError(400, 'image is larger than 1 MB');
    const t = TYPES.find(x => x.magic(buf));
    if (!t) throw new HttpError(400, 'use a PNG, JPEG, GIF or WEBP image');
    const name = `${createHash('sha256').update(buf).digest('hex')}.${t.ext}`;
    const p = join(o.dir, name);
    if (!existsSync(p)) writeFileSync(p, buf);
    const base = process.env.PUBLIC_BASE_URL ?? '';
    return reply.status(201).send({ url: `${base}/v1/uploads/${name}` });
  });
  app.get('/v1/uploads/:file', { schema: { tags: ['agents'], summary: 'Uploaded image' } }, async (req, reply) => {
    const { file } = FileP.parse(req.params);
    const p = join(o.dir, file);
    if (!existsSync(p)) throw new HttpError(404, 'not found');
    const t = TYPES.find(x => file.endsWith('.' + x.ext))!;
    return reply.header('content-type', t.mime).header('cache-control', 'public, max-age=31536000, immutable').send(readFileSync(p));
  });
}
