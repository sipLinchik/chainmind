// User docs (GitBook-style site at usechainmind.xyz/docs reads these). Pages are Markdown files in
// docs/user with a small front matter; a page with `feature:` appears only while that hidden update
// is visible to the request, so a switched-off update has no page, no link and no search hit.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Visible, FeatureKey } from '../platform/features.ts';
import { HttpError } from '../services/agents.ts';

export interface DocPage { slug: string; title: string; section: string; order: number; feature: FeatureKey | null; markdown: string }

export function loadDocs(dir: string): DocPage[] {
  let files: string[] = [];
  try { files = readdirSync(dir).filter(f => f.endsWith('.md')); } catch { return []; }
  const pages = files.map(f => {
    const raw = readFileSync(join(dir, f), 'utf8');
    const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
    const meta: Record<string, string> = {};
    if (m) for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
    return { slug: f.replace(/\.md$/, '').replace(/^\d+-/, ''), title: meta.title ?? f, section: meta.section ?? 'Docs', order: parseFloat(meta.order ?? '99'),
      feature: (meta.feature as FeatureKey) || null, markdown: m ? raw.slice(m[0].length) : raw };
  });
  return pages.sort((a, b) => a.order - b.order);
}

export async function registerDocs(app: FastifyInstance, d: { vis: (req: FastifyRequest) => Visible; dir?: string }) {
  const dir = d.dir ?? join(process.cwd(), 'docs', 'user');
  let cache: { at: number; pages: DocPage[] } | null = null;
  const pages = () => { if (!cache || Date.now() - cache.at > 60_000) cache = { at: Date.now(), pages: loadDocs(dir) }; return cache.pages; };
  const visible = (req: FastifyRequest) => { const v = d.vis(req); return pages().filter(p => !p.feature || v[p.feature]); };

  app.get('/v1/docs', { schema: { tags: ['docs'], summary: 'User docs: table of contents (pages of hidden updates appear once they are switched on)' } }, async (req) => ({
    pages: visible(req).map(({ slug, title, section, order }) => ({ slug, title, section, order })),
  }));
  const P = z.object({ slug: z.string().min(1).max(64) });
  app.get('/v1/docs/:slug', { schema: { tags: ['docs'], summary: 'One user docs page (Markdown) with previous / next links' } }, async (req) => {
    const { slug } = P.parse(req.params);
    const list = visible(req);
    const i = list.findIndex(p => p.slug === slug);
    if (i < 0) throw new HttpError(404, 'not found');
    const p = list[i];
    const link = (q?: DocPage) => (q ? { slug: q.slug, title: q.title } : null);
    return { slug: p.slug, title: p.title, section: p.section, markdown: p.markdown, prev: link(list[i - 1]), next: link(list[i + 1]) };
  });
}
