#!/usr/bin/env bash
# Смоук основного домена после bash deploy.sh: каждый src/href из index.html и docs, сохранённые маршруты, заголовки.
#   bash smoke.sh [base]
set -uo pipefail
B=${1:-https://usechainmind.xyz}
cd "$(dirname "$0")"
fail=0
chk() { # url ожидаемый_код
  code=$(curl -s -o /dev/null -w '%{http_code}' "$1"); echo "$code $1"; [ "$code" = "$2" ] || { echo "  FAIL ожидали $2"; fail=1; }
}
LINKS=$(cat index.html docs/index.html | grep -oE '(src|href|srcset)="[^"]*"' | sed -E 's/^[a-z]+="//; s/"$//' | grep -vE '^data:' | tr ',' '\n' | sed -E 's/^ +//; s/ [0-9.]+[wx]$//' \
  | grep -vE '^(#|data:|mailto:)' | sort -u)
for l in $LINKS; do
  case "$l" in
    http*) u=$l ;;
    /*) u=$B$l ;;
    *) u=$B/$l ;;
  esac
  case "$u" in https://x.com/*|https://github.com/*) code=$(curl -s -o /dev/null -L -w '%{http_code}' "$u"); echo "$code $u"; [ "$code" = 200 ] || fail=1 ;;
    # solscan / explorer.solana.com: Cloudflare/Vercel bot wall answers 403 to curl, opens in a browser
    https://pump.fun|https://pump.fun/*|https://solscan.io/*|https://explorer.solana.com/*) code=$(curl -s -o /dev/null -L -w '%{http_code}' "$u"); echo "$code $u (bot wall ok)"; case "$code" in 200|403|429) ;; *) fail=1 ;; esac ;;
    *) chk "$u" 200 ;; esac
done
# links inside the docs pages (Markdown served by /v1/docs)
for l in $(cat docs/content/*.md | grep -oE '\]\((https?://[^) ]+|/[^) ]*)\)' | sed -E 's/^\]\(//; s/\)$//' | sort -u); do
  case "$l" in /*) u=$B$l ;; *) u=$l ;; esac
  case "$u" in
    https://pump.fun|https://pump.fun/*|https://solscan.io/*|https://explorer.solana.com/*) code=$(curl -s -o /dev/null -L -w '%{http_code}' "$u"); echo "$code $u (bot wall ok)"; case "$code" in 200|403|429) ;; *) fail=1 ;; esac ;;
    *) code=$(curl -s -o /dev/null -L -w '%{http_code}' "$u"); echo "$code $u (docs)"; [ "$code" = 200 ] || { echo "  FAIL ожидали 200"; fail=1; } ;;
  esac
done
for s in $(grep -oE '"slug": "[^"]+"' docs/content/pages.json | cut -d'"' -f4); do chk "$B/v1/docs/$s" 200; chk "$B/docs/$s" 200; done
for p in /styles.css /main.js /site.css /site.js /docs /docs/ /robots.txt /v1/health /v1/platform; do chk "$B$p" 200; done
chk "$B/x-callback?state=smoke&code=smoke" 200
code=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "https://www.usechainmind.xyz/docs?a=1"); echo "www: $code"; [ "$code" = "301 https://usechainmind.xyz/docs?a=1" ] || fail=1
curl -s "$B/v1/platform" | grep -o '"xUrl":"[^"]*"' || fail=1
# noindex lives only in the Caddy header now (deploy/launch.sh go removes it); state from /v1/platform token.ca
if curl -s "$B/v1/platform" | grep -q '"token":{"ca":null'; then
  curl -sI "$B/" | grep -i '^x-robots-tag: noindex' || { echo "  FAIL prelaunch: noindex header missing"; fail=1; }
  chk "$B/sitemap.xml" 404
else
  curl -sI "$B/" | grep -qi '^x-robots-tag' && { echo "  FAIL live: noindex header still on"; fail=1; }
  chk "$B/sitemap.xml" 200
fi
HTML=$(curl -s "$B/")
echo "$HTML" | grep -q '<meta name="robots"' && { echo "  FAIL meta robots in HTML"; fail=1; }
echo "$HTML" | grep -o 'data-buy hidden' | head -1 || fail=1
echo "$HTML" | grep -o 'Launchpads launch memes' || fail=1
[ $fail = 0 ] && echo SMOKE_OK || { echo "SMOKE_FAIL, откат: bash deploy.sh rollback"; exit 1; }
