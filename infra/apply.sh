#!/usr/bin/env bash
# Apply infra files uploaded to /opt/chainmind/infra (run as root via: ssh root@host 'bash -s' < apply.sh)
set -euo pipefail
chmod 644 /opt/chainmind/infra/Caddyfile
find /opt/chainmind/site -type f -exec chmod 644 {} +
chmod 700 /opt/chainmind/backups
echo 'import /opt/chainmind/infra/Caddyfile' > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -1
systemctl reload caddy
install -m 755 -o deploy -g deploy /opt/chainmind/infra/backup-db.sh /opt/chainmind/bin/backup-db.sh
( crontab -u deploy -l 2>/dev/null | grep -v backup-db || true
  echo "17 3 * * * /opt/chainmind/bin/backup-db.sh >> /opt/chainmind/backups/backup.log 2>&1" ) | crontab -u deploy -
crontab -u deploy -l
sudo -u deploy /opt/chainmind/bin/backup-db.sh
ufw status | head -12
docker --version; docker compose version; caddy version; id deploy
[ -f /var/run/reboot-required ] && echo REBOOT_REQUIRED || true
echo APPLY_OK
