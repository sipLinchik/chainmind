# Chainmind infra

VPS: 187.7.73.80 (Hostinger VM 2282630, Ubuntu 24.04, srv2282630.hstgr.cloud).
SSH (coder): `ssh -i ~/keys/chainmind_ed25519 -o UserKnownHostsFile=~/keys/known_hosts root@187.7.73.80` (или `deploy@`).
Ключ привязан через Hostinger API `POST /api/vps/v1/virtual-machines/2282630/ssh-keys` (маршрут public-keys/attach даёт 404).

## Что стоит
- apt upgrade, unattended-upgrades, fail2ban
- ufw: 22/tcp, 80/tcp, 443/tcp, 443/udp (ВНИМАНИЕ: docker обходит ufw для опубликованных портов; контейнеры публиковать только на 127.0.0.1)
- sshd: только ключи (`/etc/ssh/sshd_config.d/10-chainmind.conf`)
- Docker + compose plugin; пользователь `deploy` в группе docker, тот же ключ, sudo только на `systemctl reload|restart caddy`
- Caddy (systemd, apt). `/etc/caddy/Caddyfile` = `import /opt/chainmind/infra/Caddyfile`
- `/opt/chainmind/{site,releases,infra,bin,backups}` владелец deploy
- cron deploy `17 3 * * *` `/opt/chainmind/bin/backup-db.sh` (заготовка: без `/opt/chainmind/backup.env` тихо выходит)

## DNS (Hostinger API, зона usechainmind.xyz)
A 300: @, www, app, api, preview = 187.7.73.80. www редиректит на корень.

## Применить изменения
```
scp Caddyfile backup-db.sh deploy@187.7.73.80:/opt/chainmind/infra/
scp site/index.html deploy@187.7.73.80:/opt/chainmind/site/
ssh root@187.7.73.80 'bash -s' < apply.sh
```
Первичная подготовка: `ssh root@187.7.73.80 'bash -s' < bootstrap.sh` (идемпотентно).

## БД бэкап, когда появится Postgres
`/opt/chainmind/backup.env` (600, deploy): `DB_CONTAINER=... DB_NAME=... DB_USER=...`. Дампы gzip в `/opt/chainmind/backups`, 14 дней.
