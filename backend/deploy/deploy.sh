#!/usr/bin/env bash
# Deploy the API to the project VPS as a new timestamped release; previous image tag is kept for rollback.
#   bash deploy/deploy.sh            deploy current working tree
#   bash deploy/deploy.sh rollback   switch back to the previous release
set -euo pipefail
HOST=${HOST:-root@187.7.73.80}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts $HOST"
cd "$(dirname "$0")/.."

if [ "${1:-}" = "rollback" ]; then
  $SSH 'set -e; cd /opt/chainmind; prev=$(cat releases/PREVIOUS); echo "rollback to $prev"; echo $prev > releases/CURRENT;
        TAG=$prev docker compose -f infra/api-compose.yml up -d; sleep 3; curl -fsS http://127.0.0.1:8787/v1/health'
  exit 0
fi

TS=$(date -u +%Y%m%dT%H%M%SZ)
tar --exclude=node_modules -czf - package.json package-lock.json Dockerfile src scripts docs deploy \
  | $SSH "mkdir -p /opt/chainmind/releases/$TS && tar -xzf - -C /opt/chainmind/releases/$TS"
$SSH "set -e; cd /opt/chainmind; cp releases/$TS/deploy/api-compose.yml infra/api-compose.yml;
      docker build -q -t chainmind-api:$TS releases/$TS >/dev/null;
      [ -f releases/CURRENT ] && cp releases/CURRENT releases/PREVIOUS || true; echo $TS > releases/CURRENT;
      TAG=$TS docker compose -f infra/api-compose.yml up -d;
      for i in \$(seq 1 20); do curl -fsS http://127.0.0.1:8787/v1/health && break; sleep 1; done; echo; echo deployed $TS"
