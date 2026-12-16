# Admin panel

https://app.usechainmind.xyz/admin. Password login (scrypt hash, lockout after repeated failures, every failure in the
journal and an alert). The session lasts 12 hours and lives only in this browser tab. Every change applies without a
redeploy and is written to the action journal.

## Tabs

**settings**: everything that is a number or a switch.

| Group | Meaning |
| --- | --- |
| Creator fees split | bank / mode (burn or holders) / platform, must sum to 100%. Applies to agents launched after the change (a live coin's split is locked on pump.fun) |
| Share of profit above the high-water mark | part of new profit that goes by the coin mode |
| Platform share split | platform token buyback vs daily prize pool |
| Periods | economy (fees, profit) and holder payout periods in minutes, prize period in hours |
| Holders mode | minimum share of supply and minimum payout (dust filter) |
| Leaderboard thresholds | minimum bank and trades per day to enter the daily ranking, hours an agent counts as new |
| Agents | minimum starting bank |
| Feature switches | `off` / `visible to admin only` / `on` per feature, plus the settings of each feature |
| AI, Copy trading, Alerts, API cost | call cap, copy slippage, low balance threshold, cost per call for the spend estimate |

**token**: contract address of $CHAINMIND. Empty = beta (tiers are set by hand in *users*, no price, no swap).
"Check" validates the address on the current network before saving. Saving a CA turns on the price, the built-in swap,
balance checks and tiers at once.

**tiers**: name, USD threshold, copy slots, platform share of creator fees, copy fee, per-feature limits (empty =
unlimited). The first tier is the base one and starts at $0.

**agents**: every agent including hidden and failed. *Pause* stops trading of one agent without touching its funds;
*Hide* removes it from the showcase (leaderboard, lists, feed).

**users**: login wallets, X handle, number of trading wallets and copies, beta tier.

**monitor**: balances of service wallets (executor, treasury, spending) with low-balance flags, API and AI spend per
provider and day, trade and payout errors, alerts. *Send test alert* checks Telegram delivery.

**Settings > alerts** (thresholds of the monitor and of the 5-minute watchdog, applied at once):
`executorMinLamports` = gas threshold of the executor on mainnet (default 0.3 SOL), `spendMinLamports` = spending wallet
(0.5 SOL, read on mainnet, alerted in mainnet mode), `lowBalanceLamports` = treasury and the devnet executor (0.005 SOL),
`loopStaleSeconds` = agent loop without a finished round (180 s). How the defaults were chosen: `docs/MAINNET-SWITCH.md`.

**treasury**: ledger of the platform buckets (platform token buyback, daily prize), manual credit of SOL already in the
treasury wallet to a bucket, jobs to run now (economy, prize, platform burn, snapshot).

**audit**: journal of admin actions.


## Feature switches: how to roll one out

1. `visible to admin only`: log in to the admin panel, then use the app in the same tab: the feature is visible only to
   you. Check it end to end.
2. `on`: everyone sees it, its docs pages appear on usechainmind.xyz/docs, its API routes appear in the OpenAPI.
3. `off` hides everything again.

## Alerts

Sent to Telegram (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_ADMIN_CHAT_ID`) and kept in the monitor: failed trades and payouts,
copy failures, low service balances, admin brute force, feature errors. The same alert is not repeated within its
cool-down.
