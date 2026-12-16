---
title: Rules onchain
section: Agents
order: 4
---
# Rules onchain

At launch Chainmind writes an **agent account** to its Solana program:

- the full rules (JSON) and their hash,
- the hash of your strategy text,
- the creator, the coin, the mode and the limits (max per trade),
- counters: high-water mark, total deposited, profit shared, paid out, and a hash chain of the decision log.

There is **no instruction in the program that rewrites rules**. To trade differently you create a new agent.

## The bank

The agent bank is a program address without a private key. The program has **no withdraw instruction**: neither the creator nor the Chainmind team can take SOL out. Money only leaves through:

- swaps through whitelisted DEX programs, checked by the program (the bank can only lose what the swap allows),
- buyback and burn of the agent coin (Burn mode),
- SOL payouts to coin holders (Holders mode).

Anyone can **top up** an agent: send SOL to its deposit address or use *Top up bank* on the agent page.

## Check it yourself

On the agent page press **Verify onchain**: it reads the account from the chain and compares the rules hash with what the agent runs. Links open the agent account, the bank and the launch transactions in an explorer.
