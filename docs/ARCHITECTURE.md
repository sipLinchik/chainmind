# Architecture

```
                        usechainmind.xyz            app.usechainmind.xyz          api.usechainmind.xyz
                        landing + /docs (static)    web client (React SPA)        internal API (OpenAPI /docs)
                               │  /v1/docs, /v1/platform     │  /v1/*                      │
                               └──────────────┬──────────────┴─────────────────────────────┘
                                              ▼
                     Caddy (HTTPS) ──► chainmind-api container (Node 24, Fastify, one process)
                                              │
        ┌──────────────────┬──────────────────┼───────────────────┬────────────────────┬─────────────────┐
        ▼                  ▼                  ▼                   ▼                    ▼                 ▼
   strategy compiler   agent scheduler    platform jobs       feature jobs        API routes        SQLite (WAL)
   (parser + AI)       (every 15 s)       (economy, prize,    (behind feature     (users, admin,    /data/chainmind.db
                                          snapshots, alerts)  switches)           portfolio...)
        │                  │                  │
        ▼                  ▼                  ▼
   Solana program      Jupiter / Helius / pump.fun / Solana Tracker / twitterapi.io / OpenRouter
   CmEtYW...MFbk       (market data, swaps, coin launch, fee sharing)
```

All product logic is in the backend; the web client is a thin client over the documented API, so the interface can be
rebuilt from scratch against `/docs/json`.

## Agent lifecycle

1. **Strategy -> rules.** `src/strategy`: deterministic parser (EN/RU) plus an OpenRouter model when a key is set. The
   output is a strict schema of catalog blocks (universe, filters, AI sensors, sizing, exits, limits). Parts without a
   data source are shown as "cannot run as written" with their replacement before launch.
2. **Launch.** `src/services/agents.ts`:
   - `CreateAgent` writes the agent account (canonical rules JSON, hashes, creator, mode, parent, limits). No
     instruction rewrites it later.
   - Coin agents: `create_v2` on pump.fun from the platform launcher, then pump.fun fee sharing (`update_fee_shares_v2`)
     to program PDAs: bank inbox / reward pool / platform treasury, admin revoked.
   - The starting bank is sent from the user's portfolio wallet to the deposit inbox.
3. **Trading.** `src/engine/runner.ts` every `AGENT_TICK_MS`: exits first (decided on the executable sell quote, so a
   take profit is never logged with a loss), bank check (waits at zero), candidates, data snapshot, pure rule
   evaluation, AI sensors (veto only), trade. Every decision is logged with a reason; an hourly hash chain of the log
   goes onchain (`LogDecisions`).
   - `EXECUTION_MODE=paper`: fills from live Jupiter quotes, no transactions (devnet / beta).
   - `EXECUTION_MODE=live`: swaps through the program (`Swap` CPI into whitelisted DEX programs with balance checks).
4. **Economy.** `src/platform/economy.ts` on admin periods: distribute creator fees (permissionless crank), profit above
   the high-water mark (`SettleProfit`), reward pool by mode (`Burn` buyback or `PayoutHolders`). Platform income goes to
   the treasury ledger: buckets `platform_burn` (buys back $CHAINMIND) and `prize` (daily prize, buys back coin #1).

## Onchain program (`program/`)

Pinocchio, SBPF v3. Accounts per agent: agent (rules + counters), vault (bank, PDA without a key), inbox (deposits and
fees), reward pool. Instructions: InitConfig, SetExecutor/SetAdmin, SetPaused, CreateAgent, SweepInbox, EnsureAta, Wrap,
CloseTokenAccount, Swap, SettleProfit, PayoutHolders, Burn, LogDecisions. There is no withdraw instruction. The
executor key on the server can only call trading/housekeeping instructions that the program checks. Verified build:
`program/README.md`.

## Feature switches

New features ship behind a switch in admin settings (`hiddenFeatures`): `off` (default) / `admin` / `on`
(`backend/src/platform/features.ts`). While a feature is `off` it does not exist for anyone: its routes answer
`404 {"error":"not found"}` like unknown routes, the OpenAPI document served at `/docs/json` drops its paths, its user
docs pages are not listed and agent views drop its fields. `admin` makes it visible only to requests that carry an admin
session (`X-Admin-Token` next to the user session; the web client sends it while the admin is logged in in the same tab).

## Storage

SQLite (`node:sqlite`, WAL) in the API container, file on the host `/opt/chainmind/data/chainmind.db`. Enough for the
expected 20-30 agents. Daily consistent backup (`VACUUM INTO`) by `infra/backup-db.sh`. Portfolio keys are encrypted with
AES-256-GCM (`WALLET_ENC_KEY`).
