# Chainmind backend

Node.js 24 + TypeScript (run directly, no build step), Fastify, SQLite (`node:sqlite`). All product logic lives here;
the frontend is a thin client over the documented internal API.

## Run

```
npm ci
npm test                         # 54 tests: program (LiteSVM), strategy, engine, API, economics, platform, feature switches
node src/main.ts                 # API + agent scheduler
node scripts/dump-openapi.ts     # docs/openapi.json
node scripts/devnet-e2e.ts       # full devnet proof (needs ADMIN_KEYPAIR + EXECUTOR_KEYPAIR)
```

API docs: `GET /docs` (Swagger UI), `GET /docs/json` (OpenAPI 3). A snapshot is in `docs/openapi.json`.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | 8787, 127.0.0.1 | listen address |
| `PUBLIC_BASE_URL` | | public URL (coin metadata uri) |
| `DB_PATH` | ./data/chainmind.db | SQLite file |
| `SOLANA_CLUSTER` | devnet | devnet or mainnet-beta (where the program and agents live) |
| `RPC_URL` | Helius for the cluster | override RPC |
| `HELIUS_API_KEY` | | RPC + holders, launch-block buyers, wallet funding |
| `JUPITER_API_KEY` | | token data, prices, new coins feed, swaps |
| `SOLANA_TRACKER_API_KEY` | | optional; own launch analysis (Helius) + RugCheck are used instead |
| `TWITTERAPI_IO_KEY` | | X calls, account age, followers (optional) |
| `AI_PROVIDER` | proxy | `proxy` (AI_PROXY_BASE_URL + AI_PROXY_API_KEY) or `anthropic` (ANTHROPIC_API_KEY) |
| models | gpt-6.2-sol, deepseek-v4.1-flash-1214 | admin > Settings > AI (no redeploy) |
| `AI_MAX_CALLS_PER_HOUR` | 600 | hard cap on AI calls |
| `CHAINMIND_PROGRAM_ID` | CmEt…MFbk | program id |
| `EXECUTOR_KEYPAIR` | | path to the executor key file (creates agents, trades by the rules; cannot withdraw) |
| `PLATFORM_WALLET` | | receives the platform share of creator fees |
| `EXECUTION_MODE` | paper | `paper`: fills from live Jupiter quotes, bank = on-chain deposits + paper PnL; `live`: real swaps through the program |
| `AGENT_TICK_MS` | 15000 | agent loop period |
| `HOUSEKEEPING_MS` | 3600000 | fee distribution, inbox sweep, decision-log hash on-chain, profit settlement |
| `MIN_BANK_LAMPORTS` | 20000000 | below this the agent waits for a top-up |
| `ADMIN_API_TOKEN` | | bearer token for `/v1/admin/*` (scripts; people use the password login) |
| `ADMIN_PASSWORD_HASH` | | admin password hash: `node scripts/hash-password.ts <file-with-password>` |
| `SESSION_SECRET` | random per start | HMAC key for user/admin sessions (set it, or sessions die on restart) |
| `WALLET_ENC_KEY` | | 32-byte hex AES-256-GCM master key for portfolio wallet keys. Losing it = losing user wallets: back it up |
| `PLATFORM_KEYPAIR` | | treasury key file: receives the platform share + copy fees, runs buybacks and the daily prize |
| `SPEND_WALLET` | | owner top-up wallet (shown in the admin monitor) |
| `PRIVY_APP_ID`, `PRIVY_VERIFICATION_KEY` | | turn on Privy login (Solana wallets + X). Empty = Sign-In With Solana |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ADMIN_CHAT_ID` | | admin alerts (failures, low balances, brute force) |
| `PROJECT_X_URL` | | X link for the header button |
| `JUPITER_RPS` | 1 | global Jupiter request pace (one key for all agents) |
| `PLATFORM_JOBS_MS` | 60000 | platform job loop (economy on admin periods, snapshots, prize, platform burn) |
| `UPLOADS_DIR` | next to the DB | coin images |

Missing data keys never break anything: affected rule blocks are shown as "not executable now" with their
replacement before launch, and the runtime reports "no data" instead of guessing.

## Architecture

```
strategy text ──> compile (AI if configured, deterministic parser otherwise)
              ──> normalise against available data (replacements shown to the creator)
              ──> strict schema ──> canonical JSON ──> on-chain agent account (immutable)

scheduler (every AGENT_TICK_MS, per live agent)
  exits (TP / SL / trailing / max hold) ──> bank check (wait for top-up) ──> candidates (pump.fun feed / trending SPL / X calls)
  ──> snapshot (Jupiter, Helius, Solana Tracker, X) ──> pure rule evaluation ──> AI sensors (veto only) ──> trade
  every decision -> decisions table (buy / sell / skip / wait / error + reason); hourly hash chain on-chain

trading (live): swaps go through the program (pump.fun curve directly, otherwise Jupiter), the program signs for the
bank PDA and checks balances before/after.
```

Untrusted data (strategy text, token names/descriptions, tweets): the strategy can only select catalog blocks; token and
tweet texts never reach rule evaluation; AI sensors get them only inside a JSON data field and may only answer
`{"answer":"yes"|"no"}` (anything else is a veto). Size, stops and limits come only from the frozen rules.

## Platform (src/platform)

All percentages / periods / thresholds live in admin settings (`/v1/admin/settings`, kv `settings`), validated and
audited, applied without a redeploy. Fee shares of a live coin are locked on pump.fun at launch, so fee settings apply to
agents launched after the change; the creator tier at launch sets the platform share (rest goes to the bank).

```
economics.ts   pure math (unit-tested): fee split, HWM settle, holder payouts, platform split, rankings, daily prize, tiers
economy.ts     per agent on admin periods: distribute creator fees (platform share -> treasury ledger), profit above HWM
               (on-chain SettleProfit live / same math on paper), reward pool by mode: burn = buy back + Burn, holders = PayoutHolders
treasury.ts    ledger buckets (platform_burn / prize), platform token buyback+burn, daily prize (whole pool buys back #1 coin, burned)
leaderboard.ts equity snapshots every 5 min; day / all time / new tabs
portfolio.ts   wallets: generate / import / export (address typed back) / withdraw / history; keys AES-256-GCM (keystore.ts)
token.ts       platform token: CA empty = beta (admin sets tier), CA set = price (pump curve or Jupiter) + swap + tiers by USD
copytrade.ts   copies with per-trade size, total limit, tier fee to the buyback bucket, reconcile of missed exits
auth.ts        SIWS / Privy JWT verification, signed sessions, admin scrypt password + lockout
monitor.ts     service wallets, API/AI spend, errors, alerts (Telegram), platform job loop
```

Web client: `../web` (Vite + React, thin client over this API), deployed by `web/deploy.sh` to app.usechainmind.xyz
(Caddy serves the SPA and proxies `/v1` and `/docs` to the API).

## Layout

```
src/strategy   catalog of blocks, rules schema, parser, compiler
src/data       Jupiter, Helius, Solana Tracker, twitterapi.io adapters, market facade
src/engine     rule evaluation, AI sensors, trader (paper/live), runner, housekeeping
src/chain      program client (layouts mirror the Rust code), launch (pump.fun + fee sharing), swaps
src/api        Fastify server + OpenAPI
test           node:test suites; program tests load ../program/target/deploy/*.so
proofs         devnet end-to-end logs
```
