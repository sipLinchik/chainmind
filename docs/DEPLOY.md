# Deploy

## Server

One VPS (Ubuntu 24.04, 2 CPU / 8 GB). Provisioning: `infra/bootstrap.sh` (idempotent): updates, unattended upgrades,
fail2ban, ufw 22/80/443, SSH keys only, Docker, Caddy, user `deploy`. Details: `infra/README.md`.

```
/opt/chainmind/
  api.env                  API environment (root, 600). Back it up before every edit, edit in place
  data/chainmind.db        SQLite database (+ data/uploads coin images, data/backups)
  keys/                    executor / treasury key files mounted read-only into the container
  releases/<UTC>/          API releases (source + Dockerfile), CURRENT / PREVIOUS
  web/releases/<UTC>/      web client builds, symlink web/current
  landing/releases/<UTC>/  landing + docs site, symlink landing/current
  infra/Caddyfile          imported by /etc/caddy/Caddyfile
  bin/backup-db.sh         daily DB backup (cron, user deploy, 03:17 UTC)
  backups/                 DB backups (14 days), env copies, Lighthouse reports
```

DNS (A records to the VPS): `@`, `www` (301 to root), `app`, `api`, `preview`.

| Host | Serves |
| --- | --- |
| usechainmind.xyz | landing + user docs (`/docs`), `/v1/*` proxied to the API |
| app.usechainmind.xyz | web client (SPA), `/v1/*` and `/docs*` proxied to the API |
| api.usechainmind.xyz | API, OpenAPI UI at `/docs` |

## Deploy (from the repo, needs the SSH key)

```
cd backend && npm test && bash deploy/deploy.sh        # API: builds an image tagged by UTC time, restarts the container
cd web && bash deploy.sh                               # web client: vite build, upload, switch symlink
cd site && bash deploy.sh                              # landing + docs site: upload, switch symlink
```

Rollback (previous release stays on the server):

```
bash backend/deploy/deploy.sh rollback
bash web/deploy.sh rollback
bash site/deploy.sh rollback
```

Caddy: upload `infra/Caddyfile` to `/opt/chainmind/infra/Caddyfile`, then `caddy validate --config /etc/caddy/Caddyfile`
and `systemctl reload caddy`. Container ports are published on 127.0.0.1 only (Docker bypasses ufw).

## Changing the environment

1. `cp -p /opt/chainmind/api.env /opt/chainmind/backups/api.env.$(date -u +%Y%m%dT%H%M%SZ)`
2. Edit in place (keep owner and mode), never replace the file with `mv`.
3. `TAG=$(cat /opt/chainmind/releases/CURRENT) docker compose -f /opt/chainmind/infra/api-compose.yml up -d`
4. `curl -s http://127.0.0.1:8787/v1/health`

Most product settings do not need the environment at all: they live in the admin panel and apply without a redeploy.

## Backups

`/opt/chainmind/bin/backup-db.sh` (cron, daily): the API container writes a consistent copy (`VACUUM INTO`), the host
gzips it into `/opt/chainmind/backups/chainmind-<UTC>.db.gz` and keeps 14 days. Restore: stop the container, gunzip the
copy over `data/chainmind.db`, start the container. Keep `WALLET_ENC_KEY` safe: without it portfolio keys cannot be
decrypted.

## Program (Solana)

Build, verified build and deploy steps: `program/README.md`. Mainnet deploy of the program and any spend happen only
with the owner's approval. Upgrade authority: owner wallet (then multisig).

## Watchdog and health

- `GET /v1/health` public liveness; `GET /v1/health/deep` (admin token): agent loop freshness, DB, service wallets
  against the admin thresholds, Jupiter / Helius limiter queues.
- `/opt/chainmind/bin/watchdog.py` (`infra/watchdog.py`), root cron every 5 minutes, log `/opt/chainmind/backups/watchdog.log`:
  landing, docs, app, API, loop, DB, wallets, error burst, Jupiter queue, disk; Telegram on failure, hourly reminder,
  "recovered". Drill: `python3 /opt/chainmind/bin/watchdog.py --drill`.

## Staging and load tests

- `bash backend/deploy/stage.sh up` builds the working tree into a second container `chainmind-stage` (own DB, devnet,
  no Telegram) on 127.0.0.1:8788, served at https://preview.usechainmind.xyz; `seed 40` adds 40 live paper agents;
  `park` turns its agent loop off and puts the placeholder back on preview.
- `node backend/scripts/load-test.ts` (sign-in, wallets, drafts, mixed reads, copies, optional devnet launches) with
  `infra/sample-stats.sh` (CPU / RAM every 5 s) and `infra/stats-summary.py`; engine numbers: `scripts/load-metrics.ts`.

## Mainnet switch

`docs/MAINNET-SWITCH.md` + `infra/mainnet-switch.sh` (dry run by default, rehearsed on devnet against staging).

## Performance check

`ssh root@host 'bash -s' < infra/lighthouse.sh [url ...]` runs Lighthouse (Chromium in Docker) on the server for mobile
and desktop and prints the scores. Reports: `/opt/chainmind/backups/lighthouse/*.json`.
