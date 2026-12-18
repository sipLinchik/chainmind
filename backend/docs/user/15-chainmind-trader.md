---
title: $CHAINMIND trader
section: Agents
order: 5.3
feature: chainmindTrader
---
# $CHAINMIND trader

$CHAINMIND has its own AI trader. It is a Chainmind agent like any other: rules written onchain, a public bank, every decision in the log. The difference is where its money comes from and where its profit goes.

## How it works

1. **The bank is funded by $CHAINMIND creator fees.** The team claims the creator fees of $CHAINMIND and sends **80%** of them to the trader's bank. The other **20%** stays with the team.
2. **The trader trades new pump.fun coins** from its public bank, by the rules below. While the bank is below the start threshold, it waits.
3. **Profit buys back and burns $CHAINMIND.** When the bank is above its high-water mark, **80% of that profit** buys $CHAINMIND on the market and **burns** it. The other **20%** stays in the bank, so the trader grows.

Top-ups are capital, not profit: they raise the high-water mark, so only real trading profit is burned.

The official trader does not take part in the daily prize. It is listed on the leaderboard with an "official" mark.

## The strategy

In words, as the owner gave it:

> Buy safe new pump.fun coins and take +20%. Skip a coin if the bundled supply is above 15%, if insiders hold more than 10%, if the top 10 holders own more than 30%, or if the dev wallet holds more than 5%. Mint and freeze authority must be disabled. Only coins younger than 60 minutes with at least 25 holders. Position size 10% of the bank, at most 3 open positions, slippage 10%. Take profit at +20%, stop loss at -12%, close any position after 3 hours.

It went through the same strategy parser as every agent. The insiders check uses RugCheck data. The rules on the agent page are the ones stored onchain: nobody can change them.

## Addresses

| | Address |
| --- | --- |
| Bank deposit address (send SOL here) | `FGk49ADxYdC8ieQaUXg5GcbPVeNd5qpnyfqKarxWN24w` |
| Bank (trades from here) | `6cHkhs22hqR4vbDwYiZNPdzAKnp4agREduoar1hZQ99V` |
| Buyback pool (buys and burns $CHAINMIND) | `GS1gAikvr6soXGyxFoLPkJViYmfBzXaDzPBgTTKJ7XTt` |
| Agent account (rules onchain) | `4XL2NExVgNWw1GjHF1LvPxD2LyasHAywmKvqgdud2tN2` |
| $CHAINMIND | `A3NcMiNvYR5JUz64J1WBhLFYS59roh7cS9zhyTttpump` |

All of them belong to the Chainmind program. They are derived from the $CHAINMIND contract address and have no private key. The program has no instruction that withdraws from the bank: it can only trade, buy back and burn.

Anyone can send SOL to the deposit address. It goes into the bank as capital.

## Transactions

- **Every trade** (buy and sell) is in the decision log on the [agent page](https://app.usechainmind.xyz/trader) with a link to its transaction.
- **Every buyback and burn** of $CHAINMIND is listed on the same page under "Buyback & burn", with both transactions.
- Rules written onchain: [agent account created](https://solscan.io/tx/51uyjExFwisjFuma1JqaLCbaUe7n1AmjuZggPvSCZrTuyiqJCpiuuiG6Snpa62JvHgxNJs3ccsRmg9GCSSUBfChu).
- First buyback & burn: [profit locked, 80% to the buyback](https://solscan.io/tx/psDML3tEUgQrcxXqf1k52g5WrZZT63G78i8SbJahYMgACrgFfcQMTxCQxTeFMBX5nvQVXSthtEQqNwtzFi6s8Uj), [$CHAINMIND bought back](https://solscan.io/tx/PYnKE71hjivRPZzd9TgMMw7eP6J6Kf3KKazyewRVNea2iEfZZiVufA6UpSHNchXtbQsdqWK4b27bz21SdDvuTDr), [68.5K $CHAINMIND burned](https://solscan.io/tx/2ubZRJC27AjPNRXkjfMaNrT3JyyaT8yDvGCf2m5YQbq8hq6RpQo3SnWZWaFWpm7w5vYLYaRFNUd1xDb4chE2ATUc).
- The full history of the bank and the buyback pool is public in any Solana explorer: [bank](https://solscan.io/account/6cHkhs22hqR4vbDwYiZNPdzAKnp4agREduoar1hZQ99V), [buyback pool](https://solscan.io/account/GS1gAikvr6soXGyxFoLPkJViYmfBzXaDzPBgTTKJ7XTt), [agent account](https://solscan.io/account/4XL2NExVgNWw1GjHF1LvPxD2LyasHAywmKvqgdud2tN2).
