// Writes docs/openapi.json from the live route definitions, as the public sees it (switched-off features excluded).
import { writeFileSync, mkdirSync } from 'node:fs';
import { openDb } from '../src/db.ts';
import { buildServer } from '../src/api/server.ts';
import { openRouter } from '../src/ai/openrouter.ts';
import { filterOpenApi, NONE } from '../src/platform/features.ts';

const app = await buildServer({ db: openDb(':memory:'), llm: openRouter, publicBaseUrl: 'https://api.usechainmind.xyz' });
await app.ready();
mkdirSync(new URL('../docs/', import.meta.url), { recursive: true });
const out = new URL('../docs/openapi.json', import.meta.url);
const doc = filterOpenApi(app.swagger() as Record<string, unknown>, NONE);
writeFileSync(out, JSON.stringify(doc, null, 2));
console.log('written', out.pathname, Object.keys(doc.paths as object).length, 'paths');
await app.close();
