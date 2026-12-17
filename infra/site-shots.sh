#!/usr/bin/env bash
# Снимки прода и preview лендинга 1440/390 (Playwright в docker на VPS). С хоста агентства:
#   bash app/infra/site-shots.sh <локальная папка для png>
set -euo pipefail
DEST=${1:?папка для снимков}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts root@187.7.73.80"
HERE="$(cd "$(dirname "$0")" && pwd)"
W=/opt/chainmind/backups/shots
$SSH "mkdir -p $W/out && chmod -R 777 $W"
$SSH "cat > $W/shots.mjs" < "$HERE/site-shots.mjs"
$SSH "docker run --rm --ipc=host -v $W:/w -v $W/out:/out -w /w -e npm_config_cache=/w/npm mcr.microsoft.com/playwright:v1.49.0-noble \
  bash -c 'test -d node_modules/playwright || npm i --silent playwright@1.49.0 >/dev/null 2>&1; node shots.mjs'"
mkdir -p "$DEST"
$SSH "cd $W/out && tar cf - *.png" | tar xf - -C "$DEST"
ls -1 "$DEST"
