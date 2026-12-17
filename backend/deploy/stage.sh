#!/usr/bin/env bash
# Temporary staging API next to prod (same VPS, own DB, devnet, no Telegram) for load tests and
# env-switch rehearsals. Served at https://preview.usechainmind.xyz while it is up.
#   bash deploy/stage.sh up [env overrides file]   build the working tree, start chainmind-stage on 127.0.0.1:8788
#   bash deploy/stage.sh seed 40                    40 live paper agents (staging only)
#   bash deploy/stage.sh park                       agent loop off, preview goes back to the placeholder
#   (removing the container: docker compose -f /opt/chainmind-stage/compose.yml down, by hand on the VPS)
set -euo pipefail
HOST=${HOST:-root@187.7.73.80}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts $HOST"
cd "$(dirname "$0")/.."
cmd=${1:-up}

caddy_preview() { # $1 = proxy | static
  $SSH "set -e; f=/opt/chainmind/infra/Caddyfile; cp -p \$f /opt/chainmind/backups/Caddyfile.\$(date -u +%Y%m%dT%H%M%SZ);
    python3 - \$f $1 <<'PY'
import re, sys
p, mode = sys.argv[1], sys.argv[2]
s = open(p).read()
body = '\timport common\n\treverse_proxy 127.0.0.1:8788\n' if mode == 'proxy' else '\timport common\n\troot * /opt/chainmind/site\n\tfile_server\n'
s = re.sub(r'(preview\.usechainmind\.xyz \{\n)(.*?)(\n\})', lambda m: m.group(1) + body.rstrip('\n') + m.group(3), s, flags=re.S)
open(p, 'w').write(s)
PY
    caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 && systemctl reload caddy && echo caddy preview=$1"
}

case "$cmd" in
  up)
    TS=stage-$(date -u +%Y%m%dT%H%M%SZ)
    tar --exclude=node_modules -czf - package.json package-lock.json Dockerfile src scripts docs deploy \
      | $SSH "mkdir -p /opt/chainmind-stage/src/$TS /opt/chainmind-stage/data && chown --reference=/opt/chainmind/data /opt/chainmind-stage/data && tar -xzf - -C /opt/chainmind-stage/src/$TS"
    over=""
    [ -n "${2:-}" ] && over=$(cat "$2")
    $SSH "set -e; cd /opt/chainmind-stage
      docker build -q -t chainmind-api:$TS src/$TS >/dev/null
      # staging env = prod env minus alerts, own DB, own public URL (+ overrides)
      grep -v -E '^(TELEGRAM_|PUBLIC_BASE_URL=|DB_PATH=)' /opt/chainmind/api.env > stage.env
      printf 'DB_PATH=/data/chainmind.db\nPUBLIC_BASE_URL=https://preview.usechainmind.xyz\n%s\n' \"$over\" >> stage.env
      chmod 600 stage.env
      cp src/$TS/deploy/stage-compose.yml compose.yml
      echo $TS > CURRENT
      TAG=$TS docker compose -f compose.yml up -d
      for i in \$(seq 1 30); do curl -fsS http://127.0.0.1:8788/v1/health && break; sleep 1; done; echo; echo stage $TS up"
    # NO_PREVIEW=1: keep preview.usechainmind.xyz on the design previews (launch stand is served on localhost :8790/:8791)
    [ "${NO_PREVIEW:-0}" = 1 ] || caddy_preview proxy
    ;;
  seed)
    $SSH "docker exec -e STAGE=1 chainmind-stage node scripts/seed-load-agents.ts ${2:-40} ${3:-1}"
    ;;
  park)
    # preview back to the placeholder; the container stays up as API only (no agent loop, no external calls)
    caddy_preview static
    $SSH "set -e; cd /opt/chainmind-stage; grep -v '^RUN_AGENTS=' stage.env > stage.env.new; echo RUN_AGENTS=0 >> stage.env.new; cat stage.env.new > stage.env; rm stage.env.new
      TAG=\$(cat CURRENT) docker compose -f compose.yml up -d 2>&1 | tail -1; echo stage parked"
    ;;
  *) echo "usage: stage.sh up|seed N|park"; exit 1;;
esac
