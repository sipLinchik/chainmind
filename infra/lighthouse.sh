#!/usr/bin/env bash
# Lighthouse on the VPS (Chromium in docker). Prints scores + main metrics per URL and form factor.
#   ssh root@host 'bash -s' < lighthouse.sh [url...]
set -euo pipefail
URLS=${*:-"https://usechainmind.xyz/ https://usechainmind.xyz/docs https://app.usechainmind.xyz/"}
OUT=/opt/chainmind/backups/lighthouse; mkdir -p $OUT; chmod 777 $OUT
for u in $URLS; do
  for ff in mobile desktop; do
    name=$(echo "$u" | sed 's#https://##; s#[/.]#_#g')_$ff
    extra=""; [ $ff = desktop ] && extra="--preset=desktop"
    docker run --rm --cap-add=SYS_ADMIN -v $OUT:/home/chrome/reports justinribeiro/lighthouse \
      lighthouse "$u" $extra --quiet --chrome-flags="--headless=new --no-sandbox" --only-categories=performance,accessibility,best-practices,seo \
      --output=json --output-path=/home/chrome/reports/$name.json >/dev/null 2>&1 || { echo "$u $ff FAILED"; continue; }
    python3 - "$OUT/$name.json" "$u" "$ff" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])); c = r['categories']; a = r['audits']
s = lambda k: round(c[k]['score'] * 100) if c.get(k) and c[k]['score'] is not None else '-'
m = lambda k: a[k]['displayValue'] if k in a else '-'
print(f"{sys.argv[2]} [{sys.argv[3]}] perf {s('performance')} a11y {s('accessibility')} bp {s('best-practices')} seo {s('seo')} | FCP {m('first-contentful-paint')} LCP {m('largest-contentful-paint')} TBT {m('total-blocking-time')} CLS {m('cumulative-layout-shift')} SI {m('speed-index')}")
PY
  done
done
