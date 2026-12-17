#!/usr/bin/env bash
# Chainmind: switch the platform from devnet/paper to mainnet/live in minutes (runbook: docs/MAINNET-SWITCH.md).
# Every step is a DRY RUN unless --execute is given. Runs on the agency host (spending wallet key, solana CLI)
# and drives the VPS over SSH.
#
#   bash infra/mainnet-switch.sh preflight                      checks only, never changes anything
#   bash infra/mainnet-switch.sh deploy-program [--execute]     program to mainnet from the verified build (<= 1.2 SOL)
#   bash infra/mainnet-switch.sh init [--execute]               config PDA + executor / treasury top-up from the spending wallet
#   bash infra/mainnet-switch.sh switch-env [--execute]         api.env: cluster, EXECUTION_MODE=live, Privy, fresh mainnet DB; restart
#   bash infra/mainnet-switch.sh verify                         health/deep, auth mode, program, balances
#   bash infra/mainnet-switch.sh rollback [--execute]           back to the env (and DB) from before switch-env
#
# Rehearsal on devnet (does not touch prod): CLUSTER=devnet TARGET=stage bash infra/mainnet-switch.sh <step>
#   TARGET=stage applies switch-env / verify / rollback to the staging container (deploy/stage.sh up first).
set -euo pipefail
cd "$(dirname "$0")/.."
STEP=${1:-preflight}; EXEC=0; [ "${2:-}" = "--execute" ] && EXEC=1
CLUSTER=${CLUSTER:-mainnet-beta}           # mainnet-beta | devnet (rehearsal)
TARGET=${TARGET:-prod}                     # prod | stage
# local settings (never committed): SECRETS=<folder with the service keys>, optional HOST / PRIVY_APP_ID
[ -f infra/.switch.env ] && . infra/.switch.env
HOST=${HOST:-root@187.7.73.80}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts $HOST"
SECRETS=${SECRETS:?set SECRETS (folder with spend-wallet.json, program-keypair.json, admin-api-token) in infra/.switch.env}
SPEND_KEY=${SPEND_KEY:-$SECRETS/spend-wallet.json}
PROGRAM_KEY=${PROGRAM_KEY:-$SECRETS/program-keypair.json}
PROGRAM_ID=${PROGRAM_ID:-CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk}
EXECUTOR=${EXECUTOR:-4fZaXoU8QjDYaGqFkC5Jur42rRAzRQLUu9uCq3WKphAD}
TREASURY=${TREASURY:-AegrgZt4KmUsdj3pNbKT2DtB6pqCJhzBBwEPNjjUSpsa}
FUND_EXECUTOR=${FUND_EXECUTOR:-0.5}        # SOL moved spend -> executor at init (see capacity in the runbook)
FUND_TREASURY=${FUND_TREASURY:-0.01}       # fees for buybacks / prize payouts (alert below 0.005)
MAX_DEPLOY_SOL=${MAX_DEPLOY_SOL:-1.2}
SO=${SO:-$HOME/.cache/chainmind/verified/chainmind.so}
if [ "$TARGET" = stage ]; then ENVF=/opt/chainmind-stage/stage.env; PORT=8788; COMPOSE="cd /opt/chainmind-stage && TAG=\$(cat CURRENT) docker compose -f compose.yml"; DBFILE=chainmind.db
else ENVF=/opt/chainmind/api.env; PORT=8787; COMPOSE="cd /opt/chainmind && TAG=\$(cat releases/CURRENT) docker compose -f infra/api-compose.yml"; DBFILE=chainmind.db; fi
[ "$CLUSTER" = devnet ] && URL_CLUSTER=devnet || URL_CLUSTER=mainnet-beta
. "$HOME/tools/env.sh" >/dev/null 2>&1 || true
HELIUS_API_KEY=${HELIUS_API_KEY:-$(grep -h '^HELIUS_API_KEY=' /home/hermes/.hermes/profiles/coder/.env /home/hermes/.hermes/.env 2>/dev/null | head -1 | cut -d= -f2-)}
RPC="https://$([ "$CLUSTER" = devnet ] && echo devnet || echo mainnet).helius-rpc.com/?api-key=$HELIUS_API_KEY"
say() { local s="$*"; [ -n "$HELIUS_API_KEY" ] && s=${s//$HELIUS_API_KEY/<helius-key>}; s=${s//$SECRETS/<secrets>}; printf '%s\n' "$s"; }   # never print keys or key paths
run() { if [ $EXEC = 1 ]; then say "+ $*"; eval "$@"; else say "DRY: $*"; fi; }

fetch_so() { # the verified build lives on the VPS (solana-verify in docker); same bytes as GitHub
  mkdir -p "$(dirname "$SO")"
  local last; last=$($SSH 'basename "$(cat /opt/chainmind/verify/LAST 2>/dev/null || ls -1t /opt/chainmind/verify | grep -E "^[0-9]+$" | head -1)"')
  $SSH "cat /opt/chainmind/verify/$last/chainmind/target/deploy/chainmind.so" > "$SO"
  say "verified build: verify/$last -> $SO ($(stat -c %s "$SO") bytes, sha256 $(sha256sum "$SO" | cut -c1-16)..)"
}

case "$STEP" in
preflight)
  say "# preflight: cluster=$CLUSTER target=$TARGET"
  fetch_so
  SPEND=$(solana-keygen pubkey "$SPEND_KEY"); say "spending wallet $SPEND: $(solana balance "$SPEND" -u "$RPC" 2>&1)"
  BYTES=$(stat -c %s "$SO"); RENT=$(solana rent $((BYTES + 45)) -u "$RPC" 2>/dev/null | awk '/Rent-exempt minimum/ {print $3}')
  say "program $BYTES bytes: programdata rent $RENT SOL (+ same amount held by the buffer during the deploy, returned at the end), budget $MAX_DEPLOY_SOL SOL"
  say "program on $CLUSTER: $(solana program show "$PROGRAM_ID" -u "$RPC" 2>&1 | tr '\n' ' ' | cut -c1-200)"
  say "PRIVY_APP_ID: $([ -n "${PRIVY_APP_ID:-}" ] && echo set || echo MISSING - Sign-In With Solana stays on)"
  say "target env ($ENVF): $($SSH "grep -E '^(SOLANA_CLUSTER|EXECUTION_MODE|PRIVY_APP_ID|DB_PATH|RPC_URL)=' $ENVF | sed 's/PRIVY_APP_ID=.*/PRIVY_APP_ID=<set>/' | tr '\n' ' '")"
  say "api health: $($SSH "curl -s http://127.0.0.1:$PORT/v1/health")"
  (cd backend && SOLANA_CLUSTER=$CLUSTER HELIUS_API_KEY=$HELIUS_API_KEY node scripts/mainnet-init.ts --payer "$SPEND_KEY" --executor "$EXECUTOR" --treasury "$TREASURY" --so "$SO" --fund-executor "$FUND_EXECUTOR" --fund-treasury "$FUND_TREASURY") || true
  ;;
deploy-program)
  [ -f "$SO" ] || fetch_so
  BYTES=$(stat -c %s "$SO"); SPEND=$(solana-keygen pubkey "$SPEND_KEY")
  RENT=$(solana rent $((BYTES + 45)) -u "$RPC" | awk '/Rent-exempt minimum/ {print $3}')
  NEED=$(python3 -c "print(round(2*$RENT + 0.02, 4))")
  BAL=$(solana balance "$SPEND" -u "$RPC" | awk '{print $1}')
  say "deploy $BYTES bytes: final cost ~$RENT SOL rent + fees; peak need ~$NEED SOL (buffer refunded). Spending wallet: $BAL SOL. Budget $MAX_DEPLOY_SOL"
  python3 -c "import sys; sys.exit(0 if $RENT + 0.02 <= $MAX_DEPLOY_SOL else 1)" || { say "over budget"; exit 1; }
  python3 -c "import sys; sys.exit(0 if $BAL >= $NEED else 1)" || { say "NOT ENOUGH SOL on the spending wallet for the deploy"; [ $EXEC = 1 ] && exit 1; }
  if solana program show "$PROGRAM_ID" -u "$RPC" >/dev/null 2>&1; then say "program already deployed on $CLUSTER: this is an upgrade (same command)"; fi
  # upgrade authority = spending wallet for the beta (owner decision pending: owner wallet / multisig / immutable)
  run solana program deploy "$SO" --program-id "$PROGRAM_KEY" --keypair "$SPEND_KEY" --upgrade-authority "$SPEND_KEY" -u "'$RPC'" --with-compute-unit-price 20000 --max-sign-attempts 50 --use-rpc
  say "after deploy: solana-verify get-program-hash -u $URL_CLUSTER $PROGRAM_ID must equal $(solana-verify get-executable-hash "$SO" 2>/dev/null | tail -1) (executable hash of the verified build), then OtterSec remote verify:"
  say "  solana-verify verify-from-repo --remote -u $URL_CLUSTER --program-id $PROGRAM_ID https://github.com/sipLinchik/chainmind --library-name chainmind --mount-path program --commit-hash <sha>"
  ;;
init)
  [ -f "$SO" ] || fetch_so
  (cd backend && SOLANA_CLUSTER=$CLUSTER HELIUS_API_KEY=$HELIUS_API_KEY node scripts/mainnet-init.ts --payer "$SPEND_KEY" --executor "$EXECUTOR" --treasury "$TREASURY" --so "$SO" \
    --fund-executor "$FUND_EXECUTOR" --fund-treasury "$FUND_TREASURY" $([ $EXEC = 1 ] && echo --execute))
  ;;
switch-env)
  MODE=${EXECUTION_MODE:-live}
  NEWDB="/data/chainmind-${CLUSTER%-beta}.db"   # fresh DB for the new cluster; the devnet DB stays as it was (rollback = old DB_PATH)
  say "# switch-env $TARGET: SOLANA_CLUSTER=$CLUSTER EXECUTION_MODE=$MODE DB_PATH=$NEWDB PRIVY_APP_ID=$([ -n "${PRIVY_APP_ID:-}" ] && echo '<set>' || echo '<unchanged>')"
  if [ $EXEC = 0 ]; then
    $SSH "grep -E '^(SOLANA_CLUSTER|EXECUTION_MODE|DB_PATH|RPC_URL|PRIVY_APP_ID|ALLOW_SIWS)=' $ENVF | sed 's/PRIVY_APP_ID=.*/PRIVY_APP_ID=<set>/'" | sed 's/^/  now: /'
    say "DRY: back up $ENVF, set the values above in place (owner/mode kept), $COMPOSE up -d, wait for /v1/health"
    exit 0
  fi
  $SSH "set -e; TS=\$(date -u +%Y%m%dT%H%M%SZ); mkdir -p /opt/chainmind/backups; cp -p $ENVF /opt/chainmind/backups/\$(basename $ENVF).pre-switch.\$TS; echo \$TS > /opt/chainmind/backups/LAST_SWITCH_$TARGET
    python3 - $ENVF '$CLUSTER' '$MODE' '$NEWDB' '${PRIVY_APP_ID:-}' <<'PY'
import sys
p, cluster, mode, db, privy = sys.argv[1:6]
want = {'SOLANA_CLUSTER': cluster, 'EXECUTION_MODE': mode, 'DB_PATH': db}
if privy: want['PRIVY_APP_ID'] = privy
lines = open(p).read().splitlines()
seen = set(); out = []
for l in lines:
    k = l.split('=', 1)[0]
    if k == 'RPC_URL': continue            # RPC follows the cluster (Helius) unless set again on purpose
    if k in want: out.append(f'{k}={want[k]}'); seen.add(k)
    else: out.append(l)
out += [f'{k}={v}' for k, v in want.items() if k not in seen]
with open(p, 'w') as f: f.write('\n'.join(out) + '\n')   # in place: owner, group and mode stay
PY
    $COMPOSE up -d 2>&1 | tail -1
    for i in \$(seq 1 40); do curl -fsS http://127.0.0.1:$PORT/v1/health && break; sleep 1; done; echo"
  ;;
verify)
  TOKEN=$(cat "$SECRETS/admin-api-token")
  $SSH "curl -s -H 'authorization: Bearer $TOKEN' http://127.0.0.1:$PORT/v1/health/deep" | python3 -c "
import json, sys
h = json.load(sys.stdin)
ok = lambda b: 'OK  ' if b else 'FAIL'
print(ok(h['cluster'] == '$CLUSTER'), 'cluster', h['cluster'], '/', h['execution'])
print(ok(h['loop']['ok']), 'agent loop', h['loop']['ageSec'], 's ago,', h['loop']['agents'], 'agents')
print(ok(h['db']['ok']), 'db')
for w in h['wallets']: print(ok(not w['alert']), w['role'], w['address'], (w['lamports'] or 0) / 1e9, 'SOL, alert below', w['minLamports'] / 1e9, w['cluster'])
print('INFO jupiter', h['limits']['jupiter']['queued'], 'helius', h['limits']['helius']['queued'])"
  $SSH "curl -s http://127.0.0.1:$PORT/v1/auth/config; echo; curl -s http://127.0.0.1:$PORT/v1/meta | python3 -c 'import json,sys; m=json.load(sys.stdin); print(\"meta:\", m[\"cluster\"], m[\"programId\"], m[\"execution\"])'"
  say "program: $(solana program show "$PROGRAM_ID" -u "$RPC" 2>&1 | grep -E 'Authority|Data Length|Balance' | tr '\n' ' ')"
  ;;
rollback)
  TS=$($SSH "cat /opt/chainmind/backups/LAST_SWITCH_$TARGET 2>/dev/null || true")
  [ -n "$TS" ] || { say "no switch-env backup for $TARGET"; exit 1; }
  B=/opt/chainmind/backups/$(basename $ENVF).pre-switch.$TS
  say "# rollback $TARGET to $B (the program stays deployed; the new-cluster DB stays on disk for later)"
  if [ $EXEC = 0 ]; then say "DRY: restore $B into $ENVF in place, $COMPOSE up -d"; exit 0; fi
  $SSH "set -e; cat $B > $ENVF; $COMPOSE up -d 2>&1 | tail -1; for i in \$(seq 1 40); do curl -fsS http://127.0.0.1:$PORT/v1/health && break; sleep 1; done; echo"
  ;;
*) sed -n 2,16p "$0"; exit 1;;
esac
