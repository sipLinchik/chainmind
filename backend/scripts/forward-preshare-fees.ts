// One-off for agents launched before the automatic forward: creator fees the launcher received in the share-update
// tx go to the agent's fixed shareholders (bank inbox / reward pool / platform), same split as the coin.
// Run in the API container: node scripts/forward-preshare-fees.ts <agentId>
import { PublicKey } from '@solana/web3.js';
import { openDb, getAgent } from '../src/db.ts';
import { readSharingConfig, forwardPreShareFees } from '../src/chain/launch.ts';

const id = process.argv[2];
const db = openDb(process.env.DB_PATH ?? '/data/chainmind.db');
const a = getAgent(db, id);
if (!a?.mint) throw new Error('agent with a coin not found');
const launch = JSON.parse(a.launch_json) as Record<string, string>;
if (launch.preShareFeesSig) { console.log('already forwarded', launch.preShareFeesSig); process.exit(0); }
const sc = await readSharingConfig(new PublicKey(a.mint));
if (!sc || !launch.feeSig) throw new Error('no sharing config / fee tx');
const sig = await forwardPreShareFees(launch.feeSig, sc.shareholders.map(s => ({ address: new PublicKey(s.address), shareBps: s.shareBps })));
console.log('forward tx', sig);
if (sig) { launch.preShareFeesSig = sig; db.prepare('UPDATE agents SET launch_json = ? WHERE id = ?').run(JSON.stringify(launch), a.id); }
process.exit(0);
