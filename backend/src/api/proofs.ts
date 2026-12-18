// Proof of Mind routes (hidden update). 404 exactly like an unknown route while the update is off
// (or admin-only and the request is not admin); tag proof-of-mind is filtered out of /docs/json then.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DB, AgentRow } from '../db.ts';
import { getAgent } from '../db.ts';
import type { Visible } from '../platform/features.ts';
import { HttpError } from '../services/agents.ts';
import type { ProofOfMind } from '../proof/mind.ts';
import { audit } from '../platform/settings.ts';

const js = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-7', unrepresentable: 'any' }) as Record<string, unknown>;
const IdP = z.object({ id: z.string().min(1).max(64) });
const DecP = z.object({ id: z.coerce.number().int().min(1) });
const ProofsQ = z.object({ limit: z.coerce.number().int().min(1).max(500).default(30) }).strict();

export interface ProofDeps {
  db: DB; pom: ProofOfMind;
  vis: (req: FastifyRequest) => Visible;
  mustAgentFor: (req: FastifyRequest, id: string) => AgentRow;
  isAdmin: (req: FastifyRequest) => boolean;
}

export async function registerProofs(app: FastifyInstance, d: ProofDeps) {
  const need = (req: FastifyRequest) => { if (!d.vis(req).proofOfMind) throw new HttpError(404, 'not found'); };

  app.get('/v1/agents/:id/proofs', { schema: { tags: ['proof-of-mind'], summary: 'Proof of Mind of an agent: brain fingerprints (full JSON), decision batches (Merkle roots with tx), the whole hash chain written into the agent account and the value read from Solana now. Replaying the chain from 32 zero bytes must give the onchain log_hash.', params: js(IdP), querystring: js(ProofsQ) } },
    async (req) => {
      need(req);
      const a = d.mustAgentFor(req, IdP.parse(req.params).id);
      if (!a.agent_pda) throw new HttpError(409, 'agent is not launched');
      return d.pom.proofsFor(a, ProofsQ.parse(req.query ?? {}).limit);
    });

  app.get('/v1/decisions/:id/proof', { schema: { tags: ['proof-of-mind'], summary: 'Proof of one decision: the full decision JSON (what the agent saw, what the model answered, what the rules said), its leaf hash, the Merkle path to the batch root and the transaction that wrote the root into the agent account.', params: js(DecP) } },
    async (req) => {
      need(req);
      const p = d.pom.decisionProof(DecP.parse(req.params).id);
      if (!p) throw new HttpError(404, 'decision not found');
      d.mustAgentFor(req, p.decision.agentId); // same visibility as the agent (private / hidden agents)
      const a = getAgent(d.db, p.decision.agentId)!;
      return { ...p, agent: { id: a.id, account: a.agent_pda }, verify: `node verify-mind.ts decision ${p.decision.id}` };
    });

  app.get('/v1/admin/proof-of-mind', { schema: { tags: ['proof-of-mind'], summary: 'Admin: last commit round, queue, costs of the last 24 h', security: [{ admin: [] }] } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    const queue = d.db.prepare("SELECT agent_id, kind, status, COUNT(*) n FROM pom_commits WHERE status IN ('queued','pending') GROUP BY agent_id, kind, status").all();
    const waiting = d.db.prepare('SELECT agent_id, COUNT(*) n FROM decisions WHERE pom_leaf IS NOT NULL AND pom_commit IS NULL GROUP BY agent_id').all();
    return { last: d.pom.last, queue, waiting, cost: d.pom.costs() };
  });
  const CommitB = z.object({ batches: z.boolean().default(true) }).strict();
  app.post('/v1/admin/proof-of-mind/commit', { schema: { tags: ['proof-of-mind'], summary: 'Admin: commit queued fingerprints (and decision batches) now instead of waiting for the next round', security: [{ admin: [] }], body: js(CommitB) } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    need(req);
    const b = CommitB.parse(req.body ?? {});
    const r = await d.pom.tick({ force: b.batches });
    audit(d.db, 'admin', 'pom.commit', { batches: b.batches });
    return { result: r };
  });
}
