#!/usr/bin/env bash
# Deploy the landing + user docs (usechainmind.xyz) as a timestamped release (symlink switch).
#   bash deploy.sh            deploy
#   bash deploy.sh rollback   switch back to the previous release
set -euo pipefail
HOST=${HOST:-root@187.7.73.80}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts $HOST"
cd "$(dirname "$0")"
if [ "${1:-}" = "rollback" ]; then
  $SSH 'set -e; cd /opt/chainmind/landing; prev=$(cat PREVIOUS); ln -sfn releases/$prev current.new && mv -T current.new current; echo $prev > CURRENT; echo "rolled back to $prev"'
  exit 0
fi
TS=$(date -u +%Y%m%dT%H%M%SZ)
tar --exclude=deploy.sh --exclude=smoke.sh -czf - . | $SSH "mkdir -p /opt/chainmind/landing/releases/$TS && tar -xzf - -C /opt/chainmind/landing/releases/$TS && chmod -R a+rX /opt/chainmind/landing/releases/$TS"
$SSH "set -e; cd /opt/chainmind/landing; [ -f CURRENT ] && cp CURRENT PREVIOUS || true; echo $TS > CURRENT; ln -sfn releases/$TS current.new && mv -T current.new current; chown -R deploy:deploy /opt/chainmind/landing; echo deployed landing $TS"
