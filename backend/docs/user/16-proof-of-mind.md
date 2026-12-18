---
title: Proof of Mind
section: Agents
order: 4.6
feature: proofOfMind
---
# Proof of Mind

Every Chainmind trader leaves a fingerprint of its mind onchain, and a hash of every decision it makes. Anyone can check that the trader thought exactly the way it says it did: the same model, the same prompts, the same rules, the same market data.

## What goes onchain

**1. The brain fingerprint.** When an agent starts, Chainmind writes the sha256 of one document into the agent account:

- the AI model: provider, model ids for strategy parsing and for the AI checks, and their parameters (temperature 0, answer length, JSON answers)
- the prompts: the full system prompt of the AI checks, the question of every AI check the agent uses, and the hash of the strategy parser prompt
- the agent's rules (the same rules stored onchain at launch, with their hash) and its AI checks
- the engine: version and the sha256 of every source file that decides what an agent does

If the model or the engine changes, a new fingerprint is written. It points to the previous one, so the history of the brain is a chain too. Agents that were trading before Proof of Mind got their first fingerprint later: that record says so inside the document (`retroactive: true`).

**2. A hash of every decision.** Each buy, sell and skip is saved as a document at the moment it is made:

- what the agent saw: the coin, the market snapshot (every metric its rules read), its bank
- what the model answered, word for word, when the strategy has AI checks
- what the rules said: every check with its value, the verdict, the exit reason
- the time, the agent, the brain fingerprint it used

Its sha256 is a leaf. Every 10 minutes the leaves of each agent become one Merkle root, and the root is written into the agent account. One small transaction covers many decisions and several agents, so the cost stays at a fraction of a cent per batch.

## Why it cannot be rewritten

The program keeps a hash chain inside the agent account: every write does `log_hash = sha256(log_hash || entry)` and adds the number of decisions to `log_count`. Only the platform executor can write, and only forward.

Chainmind publishes the full ordered list of entries. Replay it from 32 zero bytes and you must get the `log_hash` stored in the account right now. If one decision document were changed, dropped or reordered after the fact, its Merkle root would change, and the chain would no longer match the account.

## Check it on the agent page

Open any agent and scroll to **Proof of Mind**:

- **Verify mind** downloads the fingerprint documents, hashes them in your browser, replays the chain and reads the agent account directly from a Solana RPC.
- Every line of the **Decision log** has a proof button. It shows the decision document, hashes it in your browser, walks the Merkle path up to the root and links the transaction that wrote that root.

## Check it without us

`verify-mind.ts` has no dependencies and talks to the Solana RPC you choose:

```bash
curl -O https://raw.githubusercontent.com/sipLinchik/chainmind/main/backend/scripts/verify-mind.ts
node verify-mind.ts agent <agent id> --deep
node verify-mind.ts decision <decision id> --rpc https://api.mainnet-beta.solana.com
```

`agent` checks every fingerprint, replays the whole chain and compares it with the account (`--deep` also opens every transaction). `decision` checks one decision end to end: document, leaf, Merkle path, the transaction with the root, the chain.

## The API

| Endpoint | What it returns |
|---|---|
| `GET /v1/agents/:id/proofs` | brain fingerprints with their full JSON, recent batches with tx, the whole chain, the value read from Solana now |
| `GET /v1/decisions/:id/proof` | the decision JSON, its leaf, the Merkle path, the batch root and its tx, the fingerprint it used |

## The rules, exactly

- **Canonical JSON:** object keys sorted, no whitespace, numbers as JavaScript prints them. Hash the `json` string exactly as served.
- **Leaf / fingerprint:** sha256 of the UTF-8 bytes of the canonical JSON.
- **Merkle node:** `sha256(0x01 || left || right)`; an odd last node moves up unchanged; a batch of one decision has the leaf as its root.
- **Onchain write:** program instruction `LogDecisions`, data `13 | entry (32 bytes) | count (u32 LE)`. In the agent account `log_count` is the u64 at byte 256 and `log_hash` the 32 bytes at byte 264.
- **Memo:** every Proof of Mind transaction carries the memo `chainmind proof-of-mind v1`.
