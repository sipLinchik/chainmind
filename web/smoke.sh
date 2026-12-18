#!/usr/bin/env bash
# Смоук app.usechainmind.xyz после bash deploy.sh: src/href из index.html и чанков, статика public/,
# внешние ссылки шапки/футера/страницы агента, SPA-маршруты, API, noindex.
#   bash smoke.sh [base]
set -uo pipefail
B=${1:-https://app.usechainmind.xyz}
cd "$(dirname "$0")"
fail=0
chk() { code=$(curl -s -o /dev/null -w '%{http_code}' "$1"); echo "$code $1"; [ "$code" = "$2" ] || { echo "  FAIL ожидали $2"; fail=1; }; }
HTML=$(curl -s "$B/")
for l in $(echo "$HTML" | grep -oE '(src|href)="[^"]*"' | sed -E 's/^[a-z]+="//; s/"$//' | sort -u); do
  case "$l" in http*) chk "$l" 200 ;; /*) chk "$B$l" 200 ;; esac
done
# every file of public/ (brand, token icons) and every built asset
for f in $(cd public && find . -type f | sed 's#^\.##'); do chk "$B$f" 200; done
for f in $(cd dist && find assets -type f | head -400); do code=$(curl -s -o /dev/null -w '%{http_code}' "$B/$f"); [ "$code" = 200 ] || { echo "$code $B/$f FAIL"; fail=1; }; done
echo "assets checked: $(cd dist && find assets -type f | wc -l)"
for p in / /create /portfolio /copy /admin /agent/unknown /nope; do chk "$B$p" 200; done
for p in /v1/health /v1/platform /v1/stats /v1/prize "/v1/leaderboard?tab=day" "/v1/feed/trades?skips=1&limit=3" /v1/agents /v1/meta; do chk "$B$p" 200; done
# external links used in the UI (footer, menu, agent page)
for u in https://github.com/sipLinchik/chainmind https://verify.osec.io/status/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk https://usechainmind.xyz/docs https://usechainmind.xyz/docs/verification https://usechainmind.xyz/docs/coin-economics https://api.usechainmind.xyz/docs https://x.com/usechainmindxyz; do
  code=$(curl -s -o /dev/null -L -w '%{http_code}' "$u"); echo "$code $u"; [ "$code" = 200 ] || { echo "  FAIL"; fail=1; }; done
code=$(curl -s -o /dev/null -L -w '%{http_code}' https://solscan.io/account/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk); echo "$code solscan program (bot wall 403 ok)"
curl -s "$B/v1/platform" | grep -o '"verification":{[^}]*}' || fail=1
# SEO follows launch state (deploy/launch.sh): CA empty = prelaunch, noindex header expected; CA set = live, no noindex
CA=$(curl -s "$B/v1/platform" | grep -o '"token":{"ca":"[^"]*"' | sed 's/.*"ca":"//; s/"$//')
ROBOTS=$(curl -sI "$B/" | grep -i '^x-robots-tag:' | tr -d '\r')
if [ -n "$CA" ]; then
  echo "live (CA set): x-robots-tag='${ROBOTS:-none}'"
  echo "$ROBOTS" | grep -qi noindex && { echo "  FAIL noindex after go"; fail=1; }
  echo "$HTML" | grep -qi '<meta name="robots"[^>]*noindex' && { echo "  FAIL meta noindex after go"; fail=1; }
else
  echo "prelaunch (no CA): x-robots-tag='$ROBOTS'"
  echo "$ROBOTS" | grep -qi noindex || { echo "  FAIL no noindex before go"; fail=1; }
fi
[ $fail = 0 ] && echo SMOKE_OK || { echo "SMOKE_FAIL, откат: bash deploy.sh rollback"; exit 1; }
