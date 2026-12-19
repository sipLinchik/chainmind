// Hidden updates (Launch from X, Fork & royalties, Private Agents). Each one is off / admin / on in
// the admin panel. "off" means invisible everywhere: routes answer 404 like an unknown route, the
// OpenAPI document drops their paths, user docs drop their pages, agent views drop their fields.
// "admin" = visible only to a request that carries an admin session (Authorization or X-Admin-Token).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DB } from '../db.ts';
import { config } from '../config.ts';
import { bearer, readSession } from './auth.ts';
import { getSettings, featureVisible } from './settings.ts';
import type { Settings } from './settings.ts';
import { HttpError } from '../services/agents.ts';

export type FeatureKey = keyof Settings['hiddenFeatures'];
export const FEATURES: FeatureKey[] = ['launchFromX', 'forkRoyalties', 'privateAgents', 'chainmindTrader', 'proofOfMind', 'hiveMemory', 'selfLearning'];
/** OpenAPI tag of every route that belongs to a hidden update. */
export const FEATURE_TAGS: Record<FeatureKey, string> = { launchFromX: 'launch-from-x', forkRoyalties: 'forks', privateAgents: 'private-agents', chainmindTrader: 'chainmind-trader', proofOfMind: 'proof-of-mind', hiveMemory: 'hive-memory', selfLearning: 'self-learning' };
export type Visible = Record<FeatureKey, boolean>;
export const NONE: Visible = { launchFromX: false, forkRoyalties: false, privateAgents: false, chainmindTrader: false, proofOfMind: false, hiveMemory: false, selfLearning: false };

const isAdminToken = (t: string | null | undefined) => !!t && ((!!config.adminToken && t === config.adminToken) || readSession(t)?.kind === 'admin');

/** Admin session on this request: Authorization bearer, or X-Admin-Token next to a user session. */
export function hasAdminSession(req: FastifyRequest): boolean {
  if (isAdminToken(bearer(req.headers.authorization))) return true;
  const h = req.headers['x-admin-token'];
  return isAdminToken(Array.isArray(h) ? h[0] : h);
}

export function visibleFor(db: DB, req: FastifyRequest | null): Visible {
  const s = getSettings(db);
  const admin = req ? hasAdminSession(req) : false;
  return { launchFromX: featureVisible(s, 'launchFromX', admin), forkRoyalties: featureVisible(s, 'forkRoyalties', admin), privateAgents: featureVisible(s, 'privateAgents', admin),
    chainmindTrader: featureVisible(s, 'chainmindTrader', admin), proofOfMind: featureVisible(s, 'proofOfMind', admin), hiveMemory: featureVisible(s, 'hiveMemory', admin), selfLearning: featureVisible(s, 'selfLearning', admin) };
}

/** Same answer as an unknown route when the update is hidden for this request. */
export function requireFeature(db: DB, req: FastifyRequest, f: FeatureKey): void {
  if (!visibleFor(db, req)[f]) throw new HttpError(404, 'not found');
}

/** Removes paths (and tags) of hidden updates from the OpenAPI document served at /docs/json. */
export function filterOpenApi(doc: Record<string, any>, vis: Visible): Record<string, any> {
  const hiddenTags = new Set(FEATURES.filter(f => !vis[f]).map(f => FEATURE_TAGS[f]));
  if (!hiddenTags.size) return doc;
  if (!vis.privateAgents) doc = stripPrivateMode(doc) as Record<string, any>;
  const paths: Record<string, any> = {};
  for (const [p, ops] of Object.entries(doc.paths ?? {})) {
    const kept: Record<string, any> = {};
    for (const [m, op] of Object.entries(ops as Record<string, any>)) if (!(op?.tags ?? []).some((t: string) => hiddenTags.has(t))) kept[m] = op;
    if (Object.keys(kept).length) paths[p] = kept;
  }
  return { ...doc, paths, tags: (doc.tags ?? []).filter((t: { name: string }) => !hiddenTags.has(t.name)) };
}

/** The agent mode enum mentions "private" (hidden update 3): drop it from enums and descriptions. */
function stripPrivateMode(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripPrivateMode);
  if (!v || typeof v !== 'object') return v;
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === 'enum' && Array.isArray(x) && x.includes('burn') && x.includes('private')) o[k] = x.filter(e => e !== 'private');
    else if (k === 'description' && typeof x === 'string') o[k] = x.replace(/,?\s*private = no coin/g, '').replace(/\s*\(private agents[^)]*\)/g, '');
    else o[k] = stripPrivateMode(x);
  }
  return o;
}

export function registerOpenApiFilter(app: FastifyInstance, db: DB) {
  app.addHook('onSend', async (req, reply, payload) => {
    const url = req.url.split('?')[0];
    if (url !== '/docs/json' && url !== '/openapi.json') return payload;
    if (url === '/docs/json' || url === '/openapi.json') {
      try {
        const doc = JSON.parse(typeof payload === 'string' ? payload : Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload));
        reply.header('cache-control', 'no-store');
        return JSON.stringify(filterOpenApi(doc, visibleFor(db, req)));
      } catch { return payload; }
    }
    return payload;
  });
  // the YAML variant is not filtered: hide it (the UI uses JSON)
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.split('?')[0] === '/docs/yaml') return reply.status(404).send({ error: 'not found' });
  });
}
