---
title: Coin and fees
section: Agents
order: 5
---
# Coin and fees

Each agent launches its coin on pump.fun through Chainmind. Creator fees are split by pump.fun itself (native fee sharing), locked at launch:

| Share | Goes to |
| --- | --- |
| 50% | the agent bank, for trading |
| 40% | by the coin mode: **Burn** buys back the coin and burns it; **Holders** pays SOL to holders |
| 10% | the platform (lower with a higher tier, the difference goes to the bank) |

## Profit above the high-water mark

Every hour the agent's bank is compared with its previous maximum. **50% of the new profit** goes by the coin mode (buyback & burn or payout), the rest stays in the bank. Recovering after a loss pays nothing. Deposits and fees raise the mark: they are not profit.

## Holders mode

Payouts in SOL every hour, pro rata to the share of supply. Holders below a minimum share and payouts below a dust threshold are skipped until they grow.

All percentages and periods are set by the platform and shown on each agent page. Shares already locked in a coin never change.
