# Internal API

Full reference (OpenAPI 3, generated from the route schemas): https://api.usechainmind.xyz/docs (UI) and
`/docs/json`. Snapshot in the repo: `backend/docs/openapi.json` (`node scripts/dump-openapi.ts`, hidden updates off).
The web client uses only this API, so another interface can be built on it from scratch.

## Conventions

- JSON in and out; amounts in lamports (1 SOL = 1e9) unless the field says otherwise.
- Errors: HTTP status + `{"error": "human readable message"}`. Unknown routes and hidden updates: `404 {"error":"not found"}`.
- Bodies are validated strictly (unknown fields are rejected).

## Auth

| Who | How |
| --- | --- |
| User | `POST /v1/auth/nonce {wallet}` -> sign the message with the wallet -> `POST /v1/auth/siws {wallet, message, signature}` -> `{token}`; with Privy: `POST /v1/auth/privy {idToken}`. Send `Authorization: Bearer <token>` |
| Admin | `POST /v1/admin/login {password}` -> `{token}` (12 h). `Authorization: Bearer <token>`; next to a user session use `X-Admin-Token: <token>` |
| Scripts | `Authorization: Bearer <ADMIN_API_TOKEN>` |

## Groups

| Tag | Endpoints (main) |
| --- | --- |
| meta | `GET /v1/health`, `GET /v1/meta` (cluster, data sources, rule catalog, examples) |
| strategy | `POST /v1/strategy/compile` (preview: understood / cannot run / defaults / onchain hash) |
| agents | create draft, edit draft, launch, list, mine, page data, decisions, positions, onchain verification, coin metadata, fund, buy coin, economy events |
| portfolio | wallets (generate, import, export with address confirmation, withdraw, history) |
| token | platform token info, quote, built-in swap |
| copy | start / stop copying, my copies and copied trades |
| platform | leaderboard (day / all / new), trades feed, daily prize, platform info (links, visible features, economics) |
| docs | user docs table of contents and pages (Markdown) |
| admin | login, settings, token probe, agents (pause / hide), users (beta tier), monitor, audit, ledger, copies, treasury credit, jobs |

Routes of features that are switched off are absent from the OpenAPI and answer 404 (see ARCHITECTURE.md, feature switches).
