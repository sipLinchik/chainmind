// Sign a base64 legacy transaction (e.g. `solana-verify export-pda-tx --encoding base64`) with a local keypair
// and send it. Refreshes the blockhash. Usage: node scripts/sign-send-b64.ts <tx-file> <keypair.json> <rpc-url>
import { readFileSync } from 'node:fs';
import { Connection, Keypair, Transaction } from '@solana/web3.js';

const [file, keyPath, rpc] = process.argv.slice(2);
if (!file || !keyPath || !rpc) { console.error('usage: sign-send-b64.ts <tx-file> <keypair.json> <rpc>'); process.exit(1); }
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keyPath, 'utf8'))));
const tx = Transaction.from(Buffer.from(readFileSync(file, 'utf8').trim(), 'base64'));
const conn = new Connection(rpc, 'confirmed');
const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
tx.recentBlockhash = blockhash;
tx.feePayer = kp.publicKey;
tx.signatures = [];
tx.sign(kp);
const sim = await conn.simulateTransaction(tx);
if (sim.value.err) { console.error('simulation failed', JSON.stringify(sim.value.err), sim.value.logs?.slice(-5)); process.exit(1); }
const sig = await conn.sendRawTransaction(tx.serialize());
await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
console.log('sent', sig);
