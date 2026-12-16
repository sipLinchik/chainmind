#!/usr/bin/env bash
# Chainmind DB backup. Installed as /opt/chainmind/bin/backup-db.sh, cron (deploy): 17 3 * * *
# The database is SQLite inside the API container (/opt/chainmind/data/chainmind.db on the host):
# a consistent copy is made with VACUUM INTO by the container itself (scripts/backup-db.ts), then
# gzipped into /opt/chainmind/backups. 14 days are kept. api.env is backed up separately by root.
set -euo pipefail
cd /
DIR=/opt/chainmind/backups
KEEP_DAYS=14
TS=$(date -u +%Y%m%dT%H%M%SZ)
if ! docker ps --format '{{.Names}}' | grep -qx chainmind-api; then echo "$(date -u +%FT%TZ) api container is not running, skip"; exit 0; fi
OUT=$(docker exec chainmind-api node scripts/backup-db.ts | awk '/^backup /{print $2}')
SRC=/opt/chainmind/data/backups/$(basename "$OUT")
gzip -9c "$SRC" > "$DIR/chainmind-$TS.db.gz.tmp" && mv "$DIR/chainmind-$TS.db.gz.tmp" "$DIR/chainmind-$TS.db.gz"
find "$DIR" -maxdepth 1 -type f -name 'chainmind-*.db.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date -u +%FT%TZ) backup ok: $DIR/chainmind-$TS.db.gz ($(du -h "$DIR/chainmind-$TS.db.gz" | cut -f1))"
