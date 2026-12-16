# Mainnet switch runbook

Goal: move the platform from devnet + paper trading to mainnet + live trading in minutes, with a tested way back.
Script: `infra/mainnet-switch.sh` (runs on the agency host: spending wallet key, Solana CLI, SSH key of the VPS; the
folder of the service keys is set in the local, never committed `infra/.switch.env` as `SECRETS=...`).
Every step is a dry run unless `--execute` is added. Rehearsed end to end on devnet against the staging container
(`CLUSTER=devnet TARGET=stage`), see `docs/acceptance/prelaunch-2026-12-16.md`.

## What must be ready

| Item | Where | Check |
| --- | --- | --- |
| SOL on the spending wallet `2sMkyUA5GZduF4b2ybSdLWAktvWNkJh1G4tabfJSTdCU` | owner top-up (4.5 SOL planned) | `preflight` prints the balance |
| `PRIVY_APP_ID` | Privy dashboard of the owner: login methods = Solana wallets (Phantom, Solflare, Backpack) + X; no email, no embedded wallets; allowed origins `https://app.usechainmind.xyz`, `https://usechainmind.xyz` | `verify` shows `{"mode":"privy"}` |
| OK from pm for the program deploy and small mainnet tests | board | |
| Verified build of the program | `/opt/chainmind/verify/<run>/chainmind/target/deploy/chainmind.so` on the VPS (solana-verify, docker) | `preflight` fetches it and prints sha256 |

Nothing else changes: the same program id (`CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk`, key in the secrets folder), the
same executor and treasury keys on the VPS, the same web build (it reads the cluster and the login mode from the API).

## Steps (about 10 minutes)

```
export PRIVY_APP_ID=...                                      # from the owner, never committed
bash infra/mainnet-switch.sh preflight                       # balances, program size and rent, env now, simulation
bash infra/mainnet-switch.sh deploy-program --execute        # ~0.157 SOL rent + fees, upgrade authority = spending wallet
bash infra/mainnet-switch.sh init --execute                  # config PDA (admin = spending wallet, executor = bot) + top-ups
bash infra/mainnet-switch.sh switch-env --execute            # SOLANA_CLUSTER=mainnet-beta, EXECUTION_MODE=live, Privy, fresh DB
bash infra/mainnet-switch.sh verify                          # cluster/live, loop alive, wallets above thresholds, Privy, program
```

1. **preflight** never changes anything. It fetches the verified `.so` from the VPS, prints the program size and the
   exact rent on the target cluster, the spending wallet balance, the current env of the target and runs
   `scripts/mainnet-init.ts` in dry-run mode (simulates InitConfig and the top-ups).
2. **deploy-program**: `solana program deploy` of the verified build with the program keypair. Refuses if the cost is above
   `MAX_DEPLOY_SOL` (1.2) or the wallet cannot cover the peak (the buffer holds the same rent during the deploy and returns
   it at the end). After the deploy: `solana-verify get-program-hash -u mainnet-beta <id>` must equal the verified build,
   then the OtterSec remote verification (`solana-verify verify-from-repo --remote ...`, the command is printed).
3. **init**: InitConfig (only the upgrade authority can call it) with admin = spending wallet, executor = platform bot
   `4fZaXoU8QjDYaGqFkC5Jur42rRAzRQLUu9uCq3WKphAD`; moves `FUND_EXECUTOR` (1.5 SOL by default) to the executor and
   `FUND_TREASURY` (0.03) to the treasury. Simulated first; nothing is sent when the simulation fails.
4. **switch-env**: backs up `api.env` (`/opt/chainmind/backups/api.env.pre-switch.<UTC>`), edits it in place (owner and mode
   stay): `SOLANA_CLUSTER=mainnet-beta`, `EXECUTION_MODE=live`, `PRIVY_APP_ID`, `DB_PATH=/data/chainmind-mainnet.db`
   (fresh database: devnet agents do not exist on mainnet; the devnet DB stays untouched next to it), removes `RPC_URL`
   (RPC follows the cluster: Helius mainnet). Recreates the API container and waits for `/v1/health`.
5. **verify**: `/v1/health/deep` (cluster, live, agent loop, DB, wallets against the admin thresholds), `/v1/auth/config`,
   `/v1/meta`, program authority and size.

After the switch (admin panel): set the platform token CA when the owner launches it, check the alert thresholds
(Settings > alerts), keep hidden updates off. Then the mainnet acceptance with small amounts (one agent with a minimal
bank, one copy, one withdrawal) as in `docs/user-acceptance.md`.

## Rollback

```
bash infra/mainnet-switch.sh rollback --execute
```

Restores the `api.env` saved by switch-env (devnet, paper, Sign-In With Solana, the devnet DB) and recreates the container.
The mainnet DB stays on disk, the program stays deployed (it cannot be undone; `solana program close` returns the rent to
the upgrade authority if the program is abandoned). Live agents keep their funds in their PDAs: nobody can withdraw them,
trading simply stops while the API runs in devnet mode; switching forward again resumes them.

Partial rollbacks without the script (always back up `api.env` first, edit in place, `docker compose up -d`):
- trading only: `EXECUTION_MODE=paper` (agents keep running on live quotes, no transactions);
- login only: empty `PRIVY_APP_ID` (Sign-In With Solana); `ALLOW_SIWS=1` keeps both;
- one agent: admin > Agents > pause (funds untouched); all swaps at once: `SetPaused` by the config admin.

## Capacity of 4.5 SOL

Measured and computed on 2026-12-16 (rent = 2576 lamports per byte on mainnet now, priority fee 20 000 micro-lamports per
compute unit as in the code).

| Item | Per unit | Source |
| --- | --- | --- |
| Program deploy (60 664 bytes) | 0.1567 SOL rent + ~0.001 fees (the buffer holds another 0.157 during the deploy and returns it) | `solana rent 60709 -um` |
| Config PDA | 0.0005 SOL | 72 bytes, measured by `init` |
| Agent launch, paid by the executor | **0.0093 SOL** (agent account with rules + PDAs + pump.fun coin + fee sharing config + first fee split) | executor balance before/after 3 devnet launches: 0.00909, 0.00909, 0.00928 |
| Agent trade (swap through the program) | 0.000017 SOL (5 000 base + 600 000 CU limit x 20 000 micro-lamports) | `sendIxs` limits |
| Per agent per hour: inbox sweep, decision-log hash, fee split / profit settle / payout | ~0.00003 SOL | 30 000 - 600 000 CU per tx |
| Token accounts of the agent (ATA rent), copied trades | paid by the agent bank / the user's wallet, not by the platform | program `EnsureAta`, copy executor |

Budget of 4.5 SOL:

| Line | SOL |
| --- | --- |
| Program deploy + config | 0.16 |
| Mainnet acceptance with small amounts (reserve, mostly returns) | 0.30 |
| Treasury top-up | 0.03 |
| **Executor (gas), over time** | **~4.0** |

What 4.0 SOL of gas buys (30 agents launched = 0.28 SOL, the rest is trading):

| Trading activity | Gas per agent per day | 30 agents per day | Days for 30 agents |
| --- | --- | --- | --- |
| calm: 10 trades per agent per hour | 0.0048 SOL | 0.14 SOL | ~26 |
| stress test rate: 67 trades per agent per hour (measured with 40 loose strategies) | 0.028 SOL | 0.84 SOL | ~4.4 |

In trades: 3.7 SOL / 0.000017 = about 218 000 agent trades; or about 430 launches if nothing else is spent.
AI calls are paid to OpenRouter (credit card or crypto top-up of the OpenRouter account), not from these 4.5 SOL.
Cheaper trades later: set the compute-unit limit from a simulation instead of the fixed 600 000 (2-3x less priority fee).

Initial split at `init`: 1.5 SOL to the executor (10 days calm, ~2 days at the stress rate), the rest stays on the
spending wallet as the refill reserve.

Alert thresholds (admin > Settings > alerts, applied without a redeploy):
- `executorMinLamports` (gas): default 0.3 SOL = about 2 days of 30 calm agents or ~8 hours at the stress rate, plus
  5 launches: enough time to refill from the spending wallet (`init --execute` with `FUND_EXECUTOR`, or a plain transfer);
- `spendMinLamports`: default 0.5 SOL = less than one more executor refill left: time to ask the owner for a top-up;
- `lowBalanceLamports` (treasury and devnet executor): 0.005 SOL (~300 transactions);
- `loopStaleSeconds`: 180 s without a finished agent loop = alert.

## Watchdog

`infra/watchdog.py`, cron every 5 minutes on the VPS (`/opt/chainmind/bin/watchdog.py`, root): landing, docs, app, public
API, agent loop alive, DB, executor / treasury / spending wallet against the thresholds above, agent error burst,
Jupiter queue, disk. Telegram to the admin chat: first failure at once, a reminder every hour while it fails, "recovered"
when it is back. `watchdog.py --drill` sends a test alert, `--dry` prints without sending. State: `/opt/chainmind/data/watchdog-state.json`.

## External API limits

| Provider | Limit measured | What the platform does |
| --- | --- | --- |
| Jupiter (one key for all agents, shared with other projects) | 10 requests per 10 s window (1 rps sustained), 429 above | one priority pacer `JUPITER_RPS=1` (`JUPITER_BURST=3`): trades > exits > entries > background; low lanes give up after 8-12 s and retry next tick (never logged as "no data"); 429 waits for `x-ratelimit-reset`; price / token lookups cached per mint (10-15 s) and batched across agents (50 / 100 mints per call); quotes cached 3 s |
| Helius | 50 rps without errors in a burst test | limiter `HELIUS_RPS=25` for market data and the cluster connection, retries with exponential backoff on 429 / 5xx / timeouts; pump.fun curve values come from Helius (curve state cached 3 s, global config 5 min) instead of Jupiter quotes |

If more agents are needed than one Jupiter key carries: a paid Jupiter tier (raise `JUPITER_RPS`), nothing else changes.
