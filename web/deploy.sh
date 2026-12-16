#!/usr/bin/env bash
# Build and deploy the web client to the VPS as a timestamped release (symlink switch).
#   bash deploy.sh            build + deploy
#   bash deploy.sh rollback   switch back to the previous release
set -euo pipefail
HOST=${HOST:-root@187.7.73.80}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts $HOST"
cd "$(dirname "$0")"
if [ "${1:-}" = "rollback" ]; then
  $SSH 'set -e; cd /opt/chainmind/web; prev=$(cat PREVIOUS); ln -sfn releases/$prev current.new && mv -T current.new current; echo $prev > CURRENT; echo "rolled back to $prev"'
  exit 0
fi
npm run build >/dev/null
TS=$(date -u +%Y%m%dT%H%M%SZ)
tar -C dist -czf - . | $SSH "mkdir -p /opt/chainmind/web/releases/$TS && tar -xzf - -C /opt/chainmind/web/releases/$TS && chmod -R a+rX /opt/chainmind/web/releases/$TS"
# keep the previous build's hashed chunks: tabs opened before the release still load their pages
$SSH "set -e; cd /opt/chainmind/web; [ -f CURRENT ] && cp -rn releases/\$(cat CURRENT)/assets/. releases/$TS/assets/ 2>/dev/null || true"
$SSH "set -e; cd /opt/chainmind/web; [ -f CURRENT ] && cp CURRENT PREVIOUS || true; echo $TS > CURRENT; ln -sfn releases/$TS current.new && mv -T current.new current; chown -R deploy:deploy /opt/chainmind/web; echo deployed web $TS"
