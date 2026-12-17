#!/usr/bin/env bash
# Lighthouse 12 (свежий Chromium из образа playwright) на VPS. Нужен для лендинга v3b:
# старый justinribeiro/lighthouse виснет (PROTOCOL_TIMEOUT) на бесконечных анимациях.
#   ssh root@host 'bash -s' < lighthouse2.sh [url...]
set -euo pipefail
URLS=${*:-"https://usechainmind.xyz/ https://usechainmind.xyz/docs"}
OUT=/opt/chainmind/backups/lighthouse2; mkdir -p $OUT/npm; chmod -R 777 $OUT
IMG=mcr.microsoft.com/playwright:v1.49.0-noble
for u in $URLS; do
  for ff in mobile desktop; do
    name=$(echo "$u" | sed 's#https://##; s#[/.]#_#g')_$ff
    extra=""; [ $ff = desktop ] && extra="--preset=desktop"
    docker run --rm --ipc=host -v $OUT:/out -e npm_config_cache=/out/npm $IMG bash -c "
      export CHROME_PATH=\$(ls -d /ms-playwright/chromium-*/chrome-linux/chrome | head -1)
      npx -y lighthouse@12 '$u' $extra --quiet --chrome-flags='--headless=new --no-sandbox' \
        --only-categories=performance,accessibility,best-practices,seo --output=json --output-path=/out/$name.json" >/dev/null 2>&1 \
      || { echo "$u $ff FAILED"; continue; }
    python3 - "$OUT/$name.json" "$u" "$ff" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])); c = r['categories']; a = r['audits']
s = lambda k: round(c[k]['score'] * 100) if c.get(k) and c[k]['score'] is not None else '-'
m = lambda k: a[k]['displayValue'] if k in a else '-'
print(f"{sys.argv[2]} [{sys.argv[3]}] perf {s('performance')} a11y {s('accessibility')} bp {s('best-practices')} seo {s('seo')} | FCP {m('first-contentful-paint')} LCP {m('largest-contentful-paint')} TBT {m('total-blocking-time')} CLS {m('cumulative-layout-shift')} SI {m('speed-index')}")
PY
  done
done
