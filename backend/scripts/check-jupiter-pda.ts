// Read-only check (mainnet API, no tx): Jupiter returns swap instructions for a PDA user without
// wrap/unwrap, and the result can be wrapped into the Chainmind Swap instruction within tx limits.
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import * as jup from '../src/data/jupiter.ts';
import * as cm from '../src/chain/program.ts';
import { Connection } from '@solana/web3.js';
import { mainnetRpcUrl } from '../src/config.ts';

const pid = new PublicKey('CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk');
const id = Keypair.generate().publicKey;
const p = cm.agentPdas(pid, id);
const mint = new PublicKey(process.argv[2] ?? 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
const q = await jup.quote(jup.SOL_MINT, mint.toBase58(), 10_000_000n, 300);
console.log('quote route', q.routePlan.map(r => r.swapInfo.label).join('>'), 'out', q.outAmount);
const tok = cm.ata(p.vault, mint);
const si = await jup.swapInstructions(q, p.vault.toBase58(), tok.toBase58());
console.log('setup ixs', si.setupInstructions.length, 'cleanup', !!si.cleanupInstruction, 'swap accounts', si.swapInstruction.accounts.length, 'ALTs', si.addressLookupTableAddresses.length);
const signerKeys = si.swapInstruction.accounts.filter(a => a.isSigner).map(a => a.pubkey);
console.log('signers inside swap ix', signerKeys, 'vault is the only signer:', signerKeys.length === 1 && signerKeys[0] === p.vault.toBase58());
const conn = new Connection(mainnetRpcUrl());
const alts = (await Promise.all(si.addressLookupTableAddresses.map(a => conn.getAddressLookupTable(new PublicKey(a))))).map(r => r.value!).filter(Boolean);
const ex = Keypair.generate();
const dexIx = { programId: new PublicKey(si.swapInstruction.programId), data: Buffer.from(si.swapInstruction.data, 'base64'),
  keys: si.swapInstruction.accounts.map(a => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })) };
const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
  cm.ixEnsureAta(pid, ex.publicKey, id, 'vault', cm.WSOL_MINT), cm.ixEnsureAta(pid, ex.publicKey, id, 'vault', mint), cm.ixWrap(pid, ex.publicKey, id, 'vault', 10_000_000n),
  cm.ixSwap({ programId: pid, executor: ex.publicKey, id, side: 'buy', source: 'vault', amountIn: 10_000_000n, minOut: BigInt(q.otherAmountThreshold), tokenAccount: tok, dexIx: dexIx as never })];
const { blockhash } = await conn.getLatestBlockhash();
const msg = new TransactionMessage({ payerKey: ex.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(alts);
const tx = new VersionedTransaction(msg); tx.sign([ex]);
console.log('full agent swap tx size', tx.serialize().length, 'bytes (limit 1232)');
