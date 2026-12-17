#!/usr/bin/env bash
# Выкладка макета доков на https://preview.usechainmind.xyz/docs/ (статика, noindex, SPA-fallback на index.html).
# Отдельное дерево релизов: выкладки лендинга (preview-deploy.sh) и дашборда не трогают /docs/, и наоборот.
# Запуск с хоста агентства:
#   bash app/infra/preview-docs-deploy.sh                       # design/docs-v1/preview-docs.tar.gz
#   bash app/infra/preview-docs-deploy.sh path/to/x.tar.gz [sha256]
#   bash app/infra/preview-docs-deploy.sh rollback              # вернуть предыдущий релиз
# Релизы: /opt/chainmind/preview-docs/releases/<UTC-метка>, Caddy (handle_path /docs/* + try_files {path} /index.html)
# смотрит на /opt/chainmind/preview-docs/current. Переключается симлинк, Caddy не перезагружается.
set -euo pipefail
HOST=${HOST:-deploy@187.7.73.80}
SSH="ssh -i $HOME/keys/chainmind_ed25519 -o UserKnownHostsFile=$HOME/keys/known_hosts $HOST"
ROOT=/opt/chainmind/preview-docs
BASE=https://preview.usechainmind.xyz/docs
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ "${1:-}" = "rollback" ]; then
  $SSH "set -e; cd $ROOT; prev=\$(cat PREVIOUS); ln -sfn releases/\$prev current.new && mv -T current.new current; cp CURRENT PREVIOUS.tmp; echo \$prev > CURRENT; mv PREVIOUS.tmp PREVIOUS; echo rolled back to \$prev"
  exit 0
fi

ARCHIVE=${1:-$HERE/../../design/docs-v1/preview-docs.tar.gz}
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
  echo deployed preview-docs $TS"

# смоук: /docs/, страницы-слаги (SPA-fallback), каждый файл архива; 200 + noindex на каждом ответе
fail=0
IDX=$(echo "$LIST" | grep -xE '(\./)?index\.html' | head -1)
INDEX_SUM=$(tar xzf "$ARCHIVE" -O "$IDX" | sha256sum | cut -d' ' -f1)
FILES=$(echo "$LIST" | grep -v '/$' | sed 's#^\./##' | grep -vE '(^|/)\.' | sed 's#^#/#')
for p in / /introduction /coin-economics $FILES; do
  hdr=$(curl -s -o /dev/null -D - "$BASE$p?v=$TS")
  code=$(echo "$hdr" | head -1 | awk '{print $2}')
  robots=$(echo "$hdr" | grep -i '^x-robots-tag' | cut -d' ' -f2- | tr -d '\r')
  echo "$code $p [x-robots-tag: ${robots:-НЕТ}]"
  [ "$code" = 200 ] && [ -n "$robots" ] || fail=1
done
# несуществующая страница: должен прийти index.html (страница сама покажет not found)
for p in /fork-and-royalties /introduction; do
  got=$(curl -s "$BASE$p?v=$TS" | sha256sum | cut -d' ' -f1)
  if [ "$got" = "$INDEX_SUM" ]; then echo "fallback $p = index.html"; else echo "fallback $p НЕ index.html" ; fail=1; fi
done
# /docs без слэша: 308 на /docs/
r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$BASE")
echo "redirect /docs: $r"; [ "${r%% *}" = 308 ] || fail=1
[ $fail = 0 ] && echo PREVIEW_DOCS_OK || { echo "смоук не прошёл, откат: bash $0 rollback" >&2; exit 1; }
