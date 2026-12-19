// Hive Memory routes (hidden update). 404 exactly like an unknown route while the update is off (or
// admin-only and the request is not admin); tag hive-memory is filtered out of /docs/json then.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PublicKey } from '@solana/web3.js';
import { z } from 'zod';
import type { DB } from '../db.ts';
import type { Visible } from '../platform/features.ts';
import { HttpError } from '../services/agents.ts';
import { audit } from '../platform/settings.ts';
import { walletView, hiveOverview, commitMarks } from '../hive/hive.ts';
import { scanSeen } from '../hive/scan.ts';

const js = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-7', unrepresentable: 'any' }) as Record<string, unknown>;
const WalletP = z.object({ wallet: z.string().min(32).max(44) });
const ListQ = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();

export interface HiveDeps { db: DB; vis: (req: FastifyRequest) => Visible; isAdmin: (req: FastifyRequest) => boolean }

export async function registerHive(app: FastifyInstance, d: HiveDeps) {
  const need = (req: FastifyRequest) => { if (!d.vis(req).hiveMemory) throw new HttpError(404, 'not found'); };

  app.get('/v1/hive', { schema: { tags: ['hive-memory'], summary: 'Hive Memory: rules, totals and the latest marks (wallet, kind, reason, proof tx, onchain memo tx)', querystring: js(ListQ) } },
    async (req) => { need(req); return hiveOverview(d.db, ListQ.parse(req.query ?? {}).limit); });

  app.get('/v1/hive/:wallet', { schema: { tags: ['hive-memory'], summary: 'Check any wallet against Hive Memory: verdict (rug_dev / good_caller / clean) and every mark with its proof transaction and onchain memo', params: js(WalletP) } },
    async (req) => {
      need(req);
      const { wallet } = WalletP.parse(req.params);
      try { new PublicKey(wallet); } catch { throw new HttpError(400, 'not a Solana address'); }
      return walletView(d.db, wallet);
    });

  const ScanB = z.object({ hours: z.number().min(1).max(72).default(24), maxSuspects: z.number().int().min(1).max(300).default(100) }).strict();
  app.post('/v1/admin/hive/scan', { schema: { tags: ['hive-memory'], summary: 'Admin: scan the coins seen by our traders in the last N hours now, then write new marks onchain', security: [{ admin: [] }], body: js(ScanB) } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    need(req);
    const b = ScanB.parse(req.body ?? {});
    audit(d.db, 'admin', 'hive.scan', b);
    const scan = await scanSeen(d.db, b);
    const commit = await commitMarks(d.db, 50);
    return { scan, commit };
  });
  app.post('/v1/admin/hive/commit', { schema: { tags: ['hive-memory'], summary: 'Admin: write queued marks onchain now', security: [{ admin: [] }] } }, async (req) => {
    if (!d.isAdmin(req)) throw new HttpError(401, 'admin login required');
    need(req);
    return { commit: await commitMarks(d.db, 50) };
  });
}
