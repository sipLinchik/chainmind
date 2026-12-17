#!/usr/bin/env bash
# Выкладка дизайн-превью на https://preview.usechainmind.xyz (статика, noindex).
# Запуск с хоста агентства:
#   bash app/infra/preview-deploy.sh                 # раскатать design/landing-v1/preview.tar.gz
#   bash app/infra/preview-deploy.sh path/to/x.tar.gz [sha256]   # другой архив, опц. проверка sha256
#   bash app/infra/preview-deploy.sh rollback        # вернуть предыдущий релиз
# Релизы: /opt/chainmind/preview/releases/<UTC-метка>, Caddy смотрит на /opt/chainmind/preview/current.
# Caddy перезагружать не нужно: переключается симлинк. Хранятся последние 10 релизов.
set -euo pipefail
HOST=${HOST:-deploy@187.7.73.80}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts $HOST"
ROOT=/opt/chainmind/preview
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ "${1:-}" = "rollback" ]; then
  $SSH "set -e; cd $ROOT; prev=\$(cat PREVIOUS); ln -sfn releases/\$prev current.new && mv -T current.new current; cp CURRENT PREVIOUS.tmp; echo \$prev > CURRENT; mv PREVIOUS.tmp PREVIOUS; echo rolled back to \$prev"
  exit 0
fi

ARCHIVE=${1:-$HERE/../../design/landing-v1/preview.tar.gz}
WANT=${2:-}
[ -f "$ARCHIVE" ] || { echo "нет архива: $ARCHIVE" >&2; exit 1; }
SUM=$(sha256sum "$ARCHIVE" | cut -d' ' -f1)
echo "archive $ARCHIVE sha256 $SUM"
if [ -n "$WANT" ] && [ "$WANT" != "$SUM" ]; then echo "sha256 не совпадает (ожидали $WANT)" >&2; exit 1; fi

# проверки содержимого: index.html в корне, без абсолютных путей и ..
LIST=$(tar tzf "$ARCHIVE")
echo "$LIST" | grep -qxE '(\./)?index\.html' || { echo "в корне архива нет index.html" >&2; exit 1; }
if echo "$LIST" | grep -qE '(^/|(^|/)\.\.(/|$))'; then echo "в архиве абсолютные пути или .." >&2; exit 1; fi

TS=$(date -u +%Y%m%dT%H%M%SZ)
$SSH "set -e; mkdir -p $ROOT/releases/$TS && tar -xzf - -C $ROOT/releases/$TS --no-same-owner --no-same-permissions && chmod -R a+rX,go-w $ROOT/releases/$TS && echo $SUM > $ROOT/releases/$TS/.sha256" < "$ARCHIVE"
$SSH "set -e; cd $ROOT; [ -f CURRENT ] && cp CURRENT PREVIOUS || true; echo $TS > CURRENT; ln -sfn releases/$TS current.new && mv -T current.new current
  ls -1 releases | sort | head -n -10 | while read -r old; do [ \"\$old\" = \"\$(cat PREVIOUS 2>/dev/null)\" ] || rm -r -- releases/\"\$old\"; done
  echo deployed preview $TS"

# смоук: корень + каждый файл из архива (список не захардкожен, состав ассетов меняется от раунда к раунду)
fail=0
FILES=$(echo "$LIST" | grep -v '/$' | sed 's#^\./##' | grep -vE '(^|/)\.' | sed 's#^#/#')
for p in / $FILES; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "https://preview.usechainmind.xyz$p?v=$TS")
  echo "$code $p"; [ "$code" = 200 ] || fail=1
done
curl -sI https://preview.usechainmind.xyz/ | grep -i '^x-robots-tag' || fail=1
[ $fail = 0 ] && echo PREVIEW_OK || { echo "смоук не прошёл, откат: bash $0 rollback" >&2; exit 1; }
