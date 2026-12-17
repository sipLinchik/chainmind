#!/usr/bin/env bash
# Install an uploaded Caddyfile safely (run as root on the VPS: ssh root@host 'bash -s' < infra/caddy-apply.sh).
# Expects /opt/chainmind/infra/Caddyfile.new; backs up the live one, validates, reloads, restores on a failed validate.
# The launch state files (seo.caddy, seo-stand.caddy) are created as "prelaunch" if missing (deploy/launch_remote.py).
set -euo pipefail
cd /opt/chainmind/infra
ts=$(date -u +%Y%m%dT%H%M%SZ)
[ -f Caddyfile.new ] || { echo "no Caddyfile.new"; exit 1; }
for t in prod stage; do
  f=$([ $t = prod ] && echo seo.caddy || echo seo-stand.caddy)
  [ -s $f ] || TARGET=$t python3 /opt/chainmind/bin/launch_remote.py seo prelaunch
done
cp -p Caddyfile /opt/chainmind/backups/Caddyfile.$ts
cat Caddyfile.new > Caddyfile
if caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile > /opt/chainmind/backups/caddy-validate.$ts.log 2>&1; then
  systemctl reload caddy
  echo "CADDY_APPLIED (backup Caddyfile.$ts)"
else
  tail -3 /opt/chainmind/backups/caddy-validate.$ts.log
  cat /opt/chainmind/backups/Caddyfile.$ts > Caddyfile
  echo "CADDY_RESTORED: validate failed, previous Caddyfile back"
  exit 1
fi
cat Caddyfile.new > /opt/chainmind/backups/Caddyfile.applied.$ts
: > Caddyfile.new
