#!/usr/bin/env bash
# Выкладка макета дашборда на https://preview.usechainmind.xyz/dashboard/ (статика, noindex).
# Отдельное дерево релизов: выкладки лендинга (preview-deploy.sh) не трогают /dashboard/, и наоборот.
# Запуск с хоста агентства:
#   bash app/infra/preview-dashboard-deploy.sh                       # design/dashboard-v1/preview-dashboard.tar.gz
#   bash app/infra/preview-dashboard-deploy.sh path/to/x.tar.gz [sha256]
#   bash app/infra/preview-dashboard-deploy.sh rollback              # вернуть предыдущий релиз
# Релизы: /opt/chainmind/preview-dashboard/releases/<UTC-метка>, Caddy (handle_path /dashboard/*)
# смотрит на /opt/chainmind/preview-dashboard/current. Переключается симлинк, Caddy не перезагружается.
set -euo pipefail
HOST=${HOST:-deploy@187.7.73.80}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts $HOST"
ROOT=/opt/chainmind/preview-dashboard
BASE=https://preview.usechainmind.xyz/dashboard
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ "${1:-}" = "rollback" ]; then
  $SSH "set -e; cd $ROOT; prev=\$(cat PREVIOUS); ln -sfn releases/\$prev current.new && mv -T current.new current; cp CURRENT PREVIOUS.tmp; echo \$prev > CURRENT; mv PREVIOUS.tmp PREVIOUS; echo rolled back to \$prev"
  exit 0
fi

ARCHIVE=${1:-$HERE/../../design/dashboard-v1/preview-dashboard.tar.gz}
WANT=${2:-}
[ -f "$ARCHIVE" ] || { echo "нет архива: $ARCHIVE" >&2; exit 1; }
SUM=$(sha256sum "$ARCHIVE" | cut -d' ' -f1)
echo "archive $ARCHIVE sha256 $SUM"
if [ -n "$WANT" ] && [ "$WANT" != "$SUM" ]; then echo "sha256 не совпадает (ожидали $WANT)" >&2; exit 1; fi

LIST=$(tar tzf "$ARCHIVE")
echo "$LIST" | grep -qxE '(\./)?index\.html' || { echo "в корне архива нет index.html" >&2; exit 1; }
if echo "$LIST" | grep -qE '(^/|(^|/)\.\.(/|$))'; then echo "в архиве абсолютные пути или .." >&2; exit 1; fi

TS=$(date -u +%Y%m%dT%H%M%SZ)
$SSH "set -e; mkdir -p $ROOT/releases/$TS && tar -xzf - -C $ROOT/releases/$TS --no-same-owner --no-same-permissions && chmod -R a+rX,go-w $ROOT/releases/$TS && echo $SUM > $ROOT/releases/$TS/.sha256" < "$ARCHIVE"
$SSH "set -e; cd $ROOT; [ -f CURRENT ] && cp CURRENT PREVIOUS || true; echo $TS > CURRENT; ln -sfn releases/$TS current.new && mv -T current.new current
  ls -1 releases | sort | head -n -10 | while read -r old; do [ \"\$old\" = \"\$(cat PREVIOUS 2>/dev/null)\" ] || rm -r -- releases/\"\$old\"; done
  echo deployed preview-dashboard $TS"

# смоук: /dashboard/ + каждый файл архива, noindex на каждом ответе
fail=0
FILES=$(echo "$LIST" | grep -v '/$' | sed 's#^\./##' | grep -vE '(^|/)\.' | sed 's#^#/#')
for p in / $FILES; do
  hdr=$(curl -s -o /dev/null -D - "$BASE$p?v=$TS")
  code=$(echo "$hdr" | head -1 | awk '{print $2}')
  robots=$(echo "$hdr" | grep -i '^x-robots-tag' | cut -d' ' -f2- | tr -d '\r')
  echo "$code $p [x-robots-tag: ${robots:-НЕТ}]"
  [ "$code" = 200 ] && [ -n "$robots" ] || fail=1
done
[ $fail = 0 ] && echo PREVIEW_DASHBOARD_OK || { echo "смоук не прошёл, откат: bash $0 rollback" >&2; exit 1; }
