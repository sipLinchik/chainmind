// Thin adapter: LiteSVM 1.x (kit types, SBPF v3 support) driven with @solana/web3.js v1 objects.
import { LiteSVM, FailedTransactionMetadata } from 'litesvm';
import type { TransactionMetadata } from 'litesvm';
import { getTransactionDecoder, address, lamports as kitLamports } from '@solana/kit';
import type { PublicKey, Transaction } from '@solana/web3.js';

export { FailedTransactionMetadata };

export class Svm {
  inner: LiteSVM;
  constructor() { this.inner = new LiteSVM(); }
  addProgram(id: PublicKey, elf: Uint8Array) { this.inner.addProgram(address(id.toBase58()), elf); }
  setAccount(pk: PublicKey, a: { lamports: number | bigint; data: Uint8Array; owner: PublicKey; executable: boolean }) {
    this.inner.setAccount({ address: address(pk.toBase58()), data: new Uint8Array(a.data), executable: a.executable,
      lamports: kitLamports(BigInt(a.lamports)), programAddress: address(a.owner.toBase58()), space: BigInt(a.data.length) });
  }
  getAccount(pk: PublicKey): { lamports: bigint; data: Uint8Array; owner: string } | null {
    const a = this.inner.getAccount(address(pk.toBase58()));
    if (!a.exists) return null;
    return { lamports: BigInt(a.lamports), data: a.data, owner: a.programAddress };
  }
  airdrop(pk: PublicKey, l: bigint) { return this.inner.airdrop(address(pk.toBase58()), kitLamports(l)); }
  latestBlockhash(): string { return this.inner.latestBlockhash(); }
  expireBlockhash() { this.inner.expireBlockhash(); }
  sendTransaction(tx: Transaction): TransactionMetadata | FailedTransactionMetadata {
    const kitTx = getTransactionDecoder().decode(tx.serialize());
    return this.inner.sendTransaction(kitTx as never);
  }
}
