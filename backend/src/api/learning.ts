// Self-learning routes (hidden update). 404 like an unknown route while the update is off (or admin-only
// and the request is not admin); tag self-learning is filtered out of /docs/json then.
// There is deliberately no route that edits a version or a corridor: nobody can change them.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DB, AgentRow } from '../db.ts';
import type { Visible } from '../platform/features.ts';
import type { LlmClient } from '../ai/openrouter.ts';
import { HttpError } from '../services/agents.ts';
import { audit } from '../platform/settings.ts';
import { learningView, ensureGenesis, reviewAll, commitVersions, lastRun } from '../learn/learn.ts';

const js = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-7', unrepresentable: 'any' }) as Record<string, unknown>;
const IdP = z.object({ id: z.string().min(1).max(64) });

export interface LearningDeps { db: DB; vis: (req: FastifyRequest) => Visible; isAdmin: (req: FastifyRequest) => boolean; llm: LlmClient; mustAgentFor: (req: FastifyRequest, id: string) => AgentRow }

export async function registerLearning(app: FastifyInstance, d: LearningDeps) {
  const need = (req: FastifyRequest) => { if (!d.vis(req).selfLearning) throw new HttpError(404, 'not found'); };

  app.get('/v1/agents/:id/learning', { schema: { tags: ['self-learning'], summary: 'Self-learning trader: corridors fixed onchain at launch, what never changes, every version (what was / what became / why) with its onchain memo tx', params: js(IdP) } },
    async (req) => {
      need(req);
      const a = d.mustAgentFor(req, IdP.parse(req.params).id);
      return learningView(d.db, a);
    });

  app.post('/v1/admin/learning/run', { schema: { tags: ['self-learning'], summary: 'Admin: run one review round now (same rules as the 10-minute job) and write queued versions onchain', security: [{ admin: [] }] } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    need(req);
    audit(d.db, 'admin', 'learning.run', {});
    ensureGenesis(d.db);
    const reviews = await reviewAll(d.db, d.llm);
    const commit = await commitVersions(d.db);
    return { reviews, commit };
  });

  app.get('/v1/admin/learning/status', { schema: { tags: ['self-learning'], summary: 'Admin: last run of the self-learning job', security: [{ admin: [] }] } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    return { last: lastRun(d.db) };
  });
}
