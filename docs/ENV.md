# API environment (`/opt/chainmind/api.env`)

Secrets never go to git. Empty optional keys never break anything: affected features show "not available" or fall
back (stub adapters, "cannot run as written" rule blocks).

## Core

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT`, `HOST` | 8787, 127.0.0.1 (0.0.0.0 in Docker) | listen address |
| `PUBLIC_BASE_URL` | | public API URL (coin metadata uri), e.g. https://api.usechainmind.xyz |
| `APP_URL` | derived from PUBLIC_BASE_URL (api. -> app.) | web client URL used in links (X replies) |
| `DB_PATH` | ./data/chainmind.db | SQLite file (/data/chainmind.db in Docker) |
| `UPLOADS_DIR` | next to the DB | coin images |
| `NODE_ENV` | | `production` on the server |
| `RUN_AGENTS` | 1 | `0` = API only (no scheduler, jobs, X poller) |

## Solana

| Variable | Default | Meaning |
| --- | --- | --- |
| `SOLANA_CLUSTER` | devnet | `devnet` or `mainnet-beta` (where the program and agents live) |
| `RPC_URL` | Helius for the cluster | override RPC |
| `CHAINMIND_PROGRAM_ID` | CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk | program id |
| `EXECUTOR_KEYPAIR` | | key file of the executor (creates agents, trades by the rules, cannot withdraw) |
| `PLATFORM_KEYPAIR` | | treasury key file (platform share, copy fees, buybacks, daily prize) |
| `PLATFORM_WALLET` | public key of PLATFORM_KEYPAIR | receiver of the platform share |
| `SPEND_WALLET` | | spending wallet shown in the admin monitor |
| `EXECUTION_MODE` | paper | `paper`: simulated fills from live quotes; `live`: real swaps (mainnet, after approval) |
| `AGENT_TICK_MS` | 15000 | agent loop period |
| `MIN_BANK_LAMPORTS` | 20000000 | below this an agent waits for a top-up |
| `HOUSEKEEPING_MS` | 3600000 | inbox sweep + onchain decision-log hash |
| `PLATFORM_JOBS_MS` | 60000 | platform job loop (economy, snapshots, prize, platform burn, monitor) |

## Data and AI

| Variable | Meaning |
| --- | --- |
| `HELIUS_API_KEY` | RPC, holders, launch-block buyers |
| `JUPITER_API_KEY` | token data, prices, new coins, quotes, swaps |
| `JUPITER_RPS` (1), `JUPITER_BURST` (3) | global priority pacer of Jupiter calls (one key for every agent; measured limit 10 per 10 s) |
| `HELIUS_RPS` (40) | limiter of Helius calls (RPC of the cluster + market data; measured 50 rps without errors) |
| `SOLANA_TRACKER_API_KEY` | optional paid source; not used now: bundle / snipers / insiders come from our own launch analysis (Helius) + RugCheck, see research/data-alternatives.md |
| `TWITTERAPI_IO_KEY` | X calls for strategies: one shared batched poll of all tracked callers, account age, followers, linked wallets (24 h DB cache) |
| `AI_PROVIDER` | `proxy` (default) or `anthropic`; admin > Settings > AI overrides it without a redeploy |
| `AI_PROXY_BASE_URL`, `AI_PROXY_API_KEY` | OpenAI-compatible AI proxy (default provider): strategy parsing gpt-6.2-sol, yes/no checks deepseek-v4.1-flash-1214 |
| `ANTHROPIC_API_KEY` | Anthropic direct (switchable): claude-sonnet-5-5 / claude-haiku-5-5 |
| models | admin > Settings > AI `parseModel` / `sensorModel` (empty = provider default); limits `maxCallsPerHour`, `dailyBudgetUsd`; provider down = built-in parser + AI checks veto, re-check every 5-30 min |
| `AI_MAX_CALLS_PER_HOUR` (600) | hard cap (admin setting `ai.maxCallsPerHour` too) |

## Auth and admin

| Variable | Meaning |
| --- | --- |
| `SESSION_SECRET` | HMAC key of user/admin sessions (set it or sessions die on restart) |
| `ADMIN_PASSWORD_HASH` | scrypt hash of the admin password: `node scripts/hash-password.ts <file>` |
| `ADMIN_API_TOKEN` | bearer token for scripts (people log in with the password) |
| `WALLET_ENC_KEY` | 32-byte hex AES-256-GCM key of portfolio wallet keys. Back it up: losing it = losing user wallets |
| `PRIVY_APP_ID`, `PRIVY_VERIFICATION_KEY` | turn on Privy login (Solana wallets + X link). Empty = Sign-In With Solana |
| `ALLOW_SIWS` | keep Sign-In With Solana available next to Privy |
| `AUTH_DOMAIN` | domain in the sign-in message (usechainmind.xyz) |

## Alerts and links

| Variable | Meaning |
| --- | --- |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ADMIN_CHAT_ID` | admin alerts (failed trades/payouts, low balances, brute force, X errors) |
| `PROJECT_X_URL` | X account of the project: the X button in every header (landing, docs, app) |

