#!/usr/bin/env bash
# Ежедневный бэкап РейсКонтроль: дамп PostgreSQL (custom format) + архив S3-хранилища (локальный драйвер)
# + контрольные суммы. Ротация: старше BACKUP_KEEP_DAYS (по умолчанию 14) удаляются.
# Cron (03:15 по Екатеринбургу):  15 3 * * *  cd /opt/reisk && ./scripts/backup.sh >> /var/log/reisk-backup.log 2>&1
# Секреты — только из окружения/.env (DATABASE_URL), в скрипте их нет. В бою копию отправлять в S3 в РФ
# (BACKUP_S3_URI, например s3://reisk-backups через `aws --endpoint-url https://storage.yandexcloud.net s3 cp`).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$ROOT/.env" ] && set -a && . "$ROOT/.env" && set +a
: "${DATABASE_URL:?DATABASE_URL не задан}"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
KEEP="${BACKUP_KEEP_DAYS:-14}"
DATA_DIR="${DATA_DIR:-$ROOT/data}"
PG_DUMP="${PG_BIN:+$PG_BIN/}pg_dump"
if ! command -v "$PG_DUMP" >/dev/null 2>&1 && [ -x "$HOME/.local/pgsql16/usr/lib/postgresql/16/bin/pg_dump" ]; then
  PG_DUMP="$HOME/.local/pgsql16/usr/lib/postgresql/16/bin/pg_dump"
  export LD_LIBRARY_PATH="$HOME/.local/pgsql16/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/$STAMP"
mkdir -p "$OUT"
chmod 700 "$BACKUP_DIR"
"$PG_DUMP" --format=custom --no-owner --file "$OUT/db.dump" "$DATABASE_URL"
if [ -d "$DATA_DIR/s3" ]; then tar -C "$DATA_DIR" -czf "$OUT/storage.tar.gz" s3; fi
if [ -d "$DATA_DIR/ledger" ]; then tar -C "$DATA_DIR" -czf "$OUT/ledger-replica.tar.gz" ledger; fi
( cd "$OUT" && sha256sum * > SHA256SUMS )
echo "$(date -Is) backup ok: $OUT ($(du -sh "$OUT" | cut -f1))"
if [ -n "${BACKUP_S3_URI:-}" ] && command -v aws >/dev/null 2>&1; then
  aws ${S3_ENDPOINT:+--endpoint-url "$S3_ENDPOINT"} s3 cp --recursive "$OUT" "$BACKUP_S3_URI/$STAMP/"
fi
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP" -exec rm -rf {} +
